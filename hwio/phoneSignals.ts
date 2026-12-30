import { adb$ } from './adb'
import { type Found, numbered, timedLater } from './signals'
import { THERMAL } from './status'

/** Android's code for a battery taking charge (`BatteryManager.BATTERY_STATUS_CHARGING`). */
const CHARGING = 2
const KB = 1024

/** `dumpsys battery`, `dumpsys thermalservice` and /proc/meminfo's two lines -> the phone's signals: battery, every temperature its thermal HAL names, how hard heat presses (`THERMAL`), memory. */
export const parseSignals = (dump: string): Found[] => {
	const field = (name: string) => Number(new RegExp(String.raw`^\s*${name}:\s+(\S+)`, 'm').exec(dump)?.[1])
	const hal = dump.split('Current temperatures from HAL:', 2)[1]?.split(/^\S/m, 1)[0] ?? ''
	const temperatures = hal
		.matchAll(/mValue=([\d.-]+),.*?mName=([^,}]+)/g)
		.map(([, value, name]) => ({ name: `temperature.${name}`, value: Number(value), unit: 'Cel' }))
		.toArray()
	const thermal = THERMAL[field('Thermal Status')]
	const found: Found[] = [
		{ name: 'battery', value: (field('level') / field('scale')) * 100, unit: '%' },
		{ name: 'charging', value: field('status') === CHARGING },
		{ name: 'plugged', value: /^\s*\w+ powered: true/m.test(dump) },
		{ name: 'battery.voltage', value: field('voltage') / 1000, unit: 'V' },
		...temperatures,
		// The battery service's own, in tenths, where the HAL names none.
		...(temperatures.some(({ name }) => name === 'temperature.battery')
			? []
			: [{ name: 'temperature.battery', value: field('temperature') / 10, unit: 'Cel' }]),
		...(thermal ? [{ name: 'thermal', value: thermal }] : []),
		{ name: 'memory.free', value: field('MemAvailable') * KB, unit: 'By' },
		{ name: 'memory.total', value: field('MemTotal') * KB, unit: 'By' },
	]
	return numbered(found.filter(({ value }) => !Number.isNaN(value)))
}

/** `serial`'s signals in one adb shell: dated to the middle of the trip there and back. */
export const phoneSignals = (serial: string) =>
	timedLater(async () =>
		parseSignals(
			await adb$`adb -s ${serial} shell ${'dumpsys battery; dumpsys thermalservice; grep -E "^(MemAvailable|MemTotal):" /proc/meminfo'}`.text(),
		),
	)
