import * as R from 'remeda'
import { adbText } from './adb'
import { type Asker, bare, type Found, numbered, rateOf, type Rates, slug, timedLater } from './signals'
import { SHARED_THERMAL, THERMAL } from './status'

/** Android's code for a battery taking charge (`BatteryManager.BATTERY_STATUS_CHARGING`). */
const CHARGING = 2
const KB = 1024

/** Android's values for a radio reading it doesn't have: `CellInfo.UNAVAILABLE` and `WifiInfo.INVALID_RSSI`. */
const UNAVAILABLE = 2_147_483_647
const NO_RSSI = -127
/** The kernel's files of the phone's own battery (Documentation/ABI/testing/sysfs-class-power), which `dumpsys battery` tells neither the health nor the cycles of. */
const BATTERY_FILES = '/sys/class/power_supply/battery'
/** Each technology of Android's `SignalStrength` and the fields its `getDbm` answers from (the lower where both have one: CDMA's rule, and WCDMA's RSCP is a part of its RSSI), in the order tried where the `primary` one has none. */
const CELL_POWER: Record<string, readonly string[]> = {
	Lte: ['rsrp'],
	Nr: ['ssRsrp'],
	Tdscdma: ['rscp'],
	Wcdma: ['rscp', 'ss'],
	Gsm: ['rssi'],
	Cdma: ['cdmaDbm', 'evdoDbm'],
}

/** The names, and heads of names, of what the phone tells without the sensors run: `battery` is not one, that run telling the batteries of what is paired over Bluetooth. */
const SERVICE_HEADS: ReadonlySet<string> = new Set([
	'charging',
	'plugged',
	'temperature',
	'thermal',
	'memory',
	'swap',
	'wifi',
	'cell',
	'battery.health',
	'battery.cycles',
	'battery.voltage',
	// The phone's own level alone.
	'battery$',
])

/** `rates` less the names of `SERVICE_HEADS`: what the sensors run is asked by, so none of them sets the rate of a kind there (`battery.cycles`: the Bluetooth batteries'). */
export const sensorRates = ({ everyMs, named }: Rates): Rates => ({
	everyMs,
	named: named.filter(([name]) => !SERVICE_HEADS.has(name) && !SERVICE_HEADS.has(name.split('.', 1)[0] ?? name)),
})

/** Whether the services tell `asked`, a reading or what heads some: `battery` heads the paired devices' too, which they don't tell. */
export const toldByServices = (asked: string) => {
	const head = asked.split('.', 1)[0] ?? asked
	return head === 'battery' ? asked === head || SERVICE_HEADS.has(asked) : SERVICE_HEADS.has(head)
}

/** `rates` less the names the services tell nothing of: what they are asked and paced by, so a sensor asked faster leaves their pace, and the unnamed's rate only where it is some service's. */
export const serviceRates = ({ everyMs, named }: Rates): Rates => {
	const ofServices = named.filter(([name]) => toldByServices(bare(name)))
	// At a rate no name can have, so a service that reads at it is one no name covers.
	const unnamed = rateOf({ everyMs: NaN, named: ofServices })
	const paces = [...SERVICE_HEADS].some((head) => Number.isNaN(unnamed(head)))
	return { everyMs: paces ? everyMs : undefined, named: ofServices }
}

/** Whether `rates` ask anything the sensors run would tell: asked of `SERVICE_HEADS` alone, a phone runs nothing for it (its one reading came in 0.3 s, not 1.0, measured). */
export const sensorsAsked = (rates: Rates) => {
	const { everyMs, named } = sensorRates(rates)
	return everyMs !== undefined || named.some(([, rate]) => rate !== undefined)
}

/** A shell command printing each of `BATTERY_FILES`' `files` that can be read as `path:value`, and nothing of one that can't. */
const batteryFiles = (...files: string[]) =>
	`grep -H . ${files.map((file) => `${BATTERY_FILES}/${file}`).join(' ')} 2>/dev/null || true`

/**
 * A shell command printing `CameraProviders:` and their process ids, then the size of each. `pids`, the ids an earlier pass
 * printed, are searched for again only once one no longer names a provider: `pgrep` costs 174 ms a pass on a phone (measured),
 * `read` and `case` start no process. `[.]` keeps both from matching this shell's own command line.
 */
const cameraMemory = (pids: string) =>
	`p='${pids}'; for i in $p; do c=; read -r c 2>/dev/null </proc/$i/cmdline; case $c in *camera[.]provider*) ;; *) p= ;; esac; done; [ -n "$p" ] || p=$(pgrep -f "camera[.]provider"); echo CameraProviders: $p; for i in $p; do grep -E "^(VmRSS|VmSwap):" /proc/$i/status 2>/dev/null; done || true`

/** What `dumpsys thermalservice` says the phone's thermal HAL reads now. */
const halOf = (dump: string) => dump.split('Current temperatures from HAL:', 2)[1]?.split(/^\S/m, 1)[0] ?? ''

/** `cmd wifi status`'s `WifiInfo` line -> the link's signal and Tx speed, never its names or addresses. */
const wifiOf = (dump: string): Found[] => {
	// `Link speed` between them marks the connection's own: each link of a multi-link (MLO) one follows on the line with its own RSSI and Tx speed. Greedy `.*`: the network's name comes first and may hold anything.
	const line = /^\s*WifiInfo:.*, RSSI: (-?\d+), Link speed: -?\d+Mbps, Tx Link speed: (-?\d+)Mbps/m.exec(dump)
	const [signal, rate] = [Number(line?.[1]), Number(line?.[2])]
	return [
		...(signal > NO_RSSI ? [{ name: 'wifi.signal', value: signal, unit: 'dB[mW]' }] : []),
		...(rate > 0 ? [{ name: 'wifi.rate', value: rate, unit: 'Mbit/s' }] : []),
	]
}

/** One SIM's `mSignalStrength=` line of `dumpsys telephony.registry` -> the reference power and level of the technology serving it; nothing where none has a power. */
const cellOf = (line: string): Found[] => {
	const technologies = new Map(
		line
			.matchAll(/CellSignalStrength(\w+):(.*?)(?=CellSignalStrength|$)/g)
			.map(([, technology = '', fields = '']) => [technology, fields]),
	)
	const primary = /primary=CellSignalStrength(\w+)/.exec(line)?.[1] ?? ''
	for (const technology of [primary, ...Object.keys(CELL_POWER)]) {
		const field = (name: string) =>
			Number(new RegExp(String.raw`\b${name} ?= ?(-?\d+)`).exec(technologies.get(technology) ?? '')?.[1] ?? UNAVAILABLE)
		const power = Math.min(...(CELL_POWER[technology] ?? []).map(field))
		// GSM alone calls its level `mLevel`.
		if (power < UNAVAILABLE)
			return [
				{ name: 'cell.signal', value: power, unit: 'dB[mW]' },
				{ name: 'cell.level', value: field('(?:level|mLevel)') },
			]
	}
	return []
}

/** Any of `dumpsys battery`, `batteryFiles`' lines, `dumpsys thermalservice`, /proc/meminfo's three lines, `cameraMemory`'s, `cmd wifi status` and `dumpsys telephony.registry` -> what they tell of the phone's signals: battery, every temperature its thermal HAL names, how hard heat presses (`THERMAL_STATES`, and in Android's words), memory and swap, what its camera service holds, Wi-Fi and each SIM's cell. */
export const parseSignals = (dump: string): Found[] => {
	const field = (name: string) => Number(new RegExp(String.raw`^\s*${name}:\s+(\S+)`, 'm').exec(dump)?.[1])
	const file = (name: string) => Number(new RegExp(String.raw`^${BATTERY_FILES}/${name}:(\d+)`, 'm').exec(dump)?.[1])
	// Both in uAh: what a full charge holds now, and what it held when made.
	const [full, made] = [file('charge_full'), file('charge_full_design')]
	const temperatures = halOf(dump)
		.matchAll(/mValue=([\d.-]+),.*?mName=([^,}]+)/g)
		.map(([, value, name = '']) => ({ name: `temperature.${slug(name)}`, value: Number(value), unit: 'Cel' }))
		.toArray()
	// Resident plus swapped: a HAL that grows is swapped out as it goes.
	const camera = R.sumBy(dump.matchAll(/^Vm(?:RSS|Swap):\s+(\d+) kB/gm).toArray(), ([, kb]) => Number(kb))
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
		{ name: 'battery.health', value: made > 0 ? (full / made) * 100 : NaN, unit: '%' },
		{ name: 'battery.cycles', value: file('cycle_count') },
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
		{ name: 'memory.camera', value: camera > 0 ? camera * KB : NaN, unit: 'By' },
		{ name: 'swap.free', value: field('SwapFree') * KB, unit: 'By' },
		...wifiOf(dump),
		// A SIM is numbered by its line, not as `numbered` counts those with a value: it keeps its number while another has none.
		...(dump.match(/^\s*mSignalStrength=.*$/gm) ?? []).flatMap((line, sim) =>
			cellOf(line).map((cell) => (sim === 0 ? cell : { ...cell, name: `${cell.name}-${sim + 1}` })),
		),
	]
	return numbered(found.filter(({ value }) => !Number.isNaN(value)))
}

/** `serial`'s signals that are due, in one adb shell of only the commands that tell them, none where none is: dated to the middle of the trip there and back. The shell is killed once `signal` aborts. */
export const phoneSignals = (serial: string, ask: Asker, signal: AbortSignal) => {
	// `only`: `battery` heads names `dumpsys battery` doesn't tell, whose rates are not its.
	const levels = ask.only('battery', 'charging', 'plugged', 'battery.voltage').due
	const spare = ask('temperature').due
	// The battery service has the battery's temperature too: asked for it until the thermal HAL is seen to name it.
	const hal = { named: false }
	// The camera providers' process ids, as the last pass that looked for them printed them.
	const camera = { pids: '' }
	const parts = [
		{ command: 'dumpsys battery', due: () => [levels(), !hal.named && spare()].some(Boolean) },
		{ command: batteryFiles('charge_full', 'charge_full_design'), due: ask('battery.health').due },
		{ command: batteryFiles('cycle_count'), due: ask('battery.cycles').due },
		{ command: 'dumpsys thermalservice', due: ask('temperature', 'thermal').due },
		{ command: 'grep -E "^(MemAvailable|MemTotal|SwapFree):" /proc/meminfo', due: ask('memory', 'swap').due },
		{
			get command() {
				return cameraMemory(camera.pids)
			},
			due: ask('memory.camera').due,
		},
		// `|| true`: a grep that finds nothing (Wi-Fi not connected) would fail the shell when it runs last.
		{ command: 'cmd wifi status | grep -F WifiInfo: || true', due: ask('wifi').due },
		{ command: 'dumpsys telephony.registry | grep -F mSignalStrength= || true', due: ask('cell').due },
	]
	return () =>
		timedLater(async () => {
			const commands = parts.filter(({ due }) => due()).map(({ command }) => command)
			if (commands.length === 0) return []
			const dump = await adbText(['adb', '-s', serial, 'shell', commands.join('; ')], signal)
			hal.named ||= /mName=battery[,}]/.test(halOf(dump))
			camera.pids = /^CameraProviders:((?: \d+)*)$/m.exec(dump)?.[1]?.trim() ?? camera.pids
			return parseSignals(dump)
		})
}
