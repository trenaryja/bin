import { adb$ } from './adb'
import { type Asker, type Found, numbered, type Rates, slug, THERMAL_STATES, timedLater } from './signals'
import { THERMAL } from './status'

/** Android's code for a battery taking charge (`BatteryManager.BATTERY_STATUS_CHARGING`). */
const CHARGING = 2
const KB = 1024
/** Each of Android's `THERMAL` words as the `THERMAL_STATES` word every device says, by Chromium's mapping (`MapToDeviceThermalState`). */
const SHARED_THERMAL = [0, 1, 1, 2, 3, 3, 3].map((state) => THERMAL_STATES[state])

/** The heads of what only the phone's own services tell: `battery` is not one, the sensors run telling the batteries of what is paired over Bluetooth. */
const SERVICE_HEADS: ReadonlySet<string> = new Set(['charging', 'plugged', 'temperature', 'thermal', 'memory'])

/** Whether `rates` ask anything the sensors run would tell: asked `SERVICE_HEADS` alone, a phone runs nothing for it (its one reading came in 0.3 s, not 1.0, measured). */
export const sensorsAsked = ({ everyMs, named }: Rates) =>
	everyMs !== undefined ||
	named.some(([name, rate]) => rate !== undefined && !SERVICE_HEADS.has(name.split('.', 1)[0] ?? name))

/** What `dumpsys thermalservice` says the phone's thermal HAL reads now. */
const halOf = (dump: string) => dump.split('Current temperatures from HAL:', 2)[1]?.split(/^\S/m, 1)[0] ?? ''

/** Any of `dumpsys battery`, `dumpsys thermalservice` and /proc/meminfo's two lines -> what they tell of the phone's signals: battery, every temperature its thermal HAL names, how hard heat presses (`THERMAL_STATES`, and in Android's words), memory. */
export const parseSignals = (dump: string): Found[] => {
	const field = (name: string) => Number(new RegExp(String.raw`^\s*${name}:\s+(\S+)`, 'm').exec(dump)?.[1])
	const temperatures = halOf(dump)
		.matchAll(/mValue=([\d.-]+),.*?mName=([^,}]+)/g)
		.map(([, value, name = '']) => ({ name: `temperature.${slug(name)}`, value: Number(value), unit: 'Cel' }))
		.toArray()
	const status = field('Thermal Status')
	const native = THERMAL[status]
	const found: Found[] = [
		{ name: 'battery', value: (field('level') / field('scale')) * 100, unit: '%' },
		...(Number.isNaN(field('status'))
			? []
			: [
					{ name: 'charging', value: field('status') === CHARGING },
					{ name: 'plugged', value: /^\s*\w+ powered: true/m.test(dump) },
				]),
		{ name: 'battery.voltage', value: field('voltage') / 1000, unit: 'V' },
		...temperatures,
		// The battery service's own, in tenths, where the HAL names none.
		...(temperatures.some(({ name }) => name === 'temperature.battery')
			? []
			: [{ name: 'temperature.battery', value: field('temperature') / 10, unit: 'Cel' }]),
		...(native
			? [
					{ name: 'thermal', value: SHARED_THERMAL[status] ?? native },
					{ name: 'thermal.native', value: native },
				]
			: []),
		{ name: 'memory.free', value: field('MemAvailable') * KB, unit: 'By' },
		{ name: 'memory.total', value: field('MemTotal') * KB, unit: 'By' },
	]
	return numbered(found.filter(({ value }) => !Number.isNaN(value)))
}

/** `serial`'s signals that are due, in one adb shell of only the commands that tell them, none where none is: dated to the middle of the trip there and back. */
export const phoneSignals = (serial: string, ask: Asker) => {
	const [levels, spare] = [ask('battery', 'charging', 'plugged').due, ask('temperature').due]
	// The battery service has the battery's temperature too: asked for it until the thermal HAL is seen to name it.
	const hal = { named: false }
	const parts = [
		{ command: 'dumpsys battery', due: () => [levels(), !hal.named && spare()].some(Boolean) },
		{ command: 'dumpsys thermalservice', due: ask('temperature', 'thermal').due },
		{ command: 'grep -E "^(MemAvailable|MemTotal):" /proc/meminfo', due: ask('memory').due },
	]
	return () =>
		timedLater(async () => {
			const commands = parts.filter(({ due }) => due()).map(({ command }) => command)
			if (commands.length === 0) return []
			const dump = await adb$`adb -s ${serial} shell ${commands.join('; ')}`.text()
			hal.named ||= /mName=battery[,}]/.test(halOf(dump))
			return parseSignals(dump)
		})
}
