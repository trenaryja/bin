import { statfsSync } from 'node:fs'
import { cpus, freemem, loadavg, totalmem } from 'node:os'
import * as R from 'remeda'
import { z } from 'zod'
import { pause } from './driver'
import { heads } from './shaped'
import type { OptionShape } from './steer'
import { systemMs, TIME_OPTION, type TrueClock } from './time'

/** The feed every device has: what it reports of itself, as readings (`Reading`), not frames. */
export const SENSORS = 'sensors'

/** `--every`: how often a device's signals are read, and which. */
export const EVERY_OPTION = {
	default: '1',
	pattern: /^(?:\d+(?:\.\d+)?|off)(?:,[a-z0-9.-]+\$?=(?:\d+(?:\.\d+)?|off))*$/,
	expected: 'seconds (0 or more) or off, then any name=seconds or name=off',
	help: "seconds between two readings of a device's sensors feed; 0 = as fast as the device answers. Readings that should differ follow by name, with their own seconds or off: 1,accelerometer=0,light=5,gyroscope=off. A name covers what it heads (temperature: every temperature.…) and its numbered ones (cell.signal: cell.signal-2), a name ending in $ only itself (battery$: the device's own, not those paired with it), the longest that fits wins, and off first leaves only the named. A device reads only what is asked for, each kind at its own rate. A phone's location keeps its rate only when it, or a signal that reads it, is named (off,location=1) and --location-lift is on. At 1 a MacBook's 120 readings cost 1 to 2% of one core, its light alone (off,light=1) under 0.5% (measured, M4)",
} as const satisfies OptionShape

/** A name and its rate; `filled` where nobody asked for that name: hwio wrote it in, at the rate its asker gives the unnamed. */
type NamedRate = readonly [name: string, everyMs: number | undefined, filled?: 'filled']

/** `--every` as asked: the rate of what isn't named, and of each name; no rate is off. */
export type Rates = { everyMs?: number; named: readonly NamedRate[] }

/** `name` at `everyMs`, `filled` unless it was `asked` for. */
export const namedRate = (name: string, everyMs: number | undefined, asked: boolean): NamedRate =>
	asked || everyMs === undefined ? [name, everyMs] : [name, everyMs, 'filled']

/** `--readings`: which of its device's readings a feed's stream carries beside its picture. */
export const READINGS_OPTION = {
	default: 'off',
	pattern: EVERY_OPTION.pattern,
	expected: EVERY_OPTION.expected,
	help: "its device's readings that a feed read by `hwio cat` or `hwio url` carries in step with its picture, as --every writes them (off,location=1: where it is, each second): the lines of its sensors feed, in a data track players skip, each stamped as a frame of its moment. off = no track, nothing read",
} as const satisfies OptionShape

/** Refuses a typed `--readings` where no stream would carry it, naming where its rates go; a config file's is its default for `cat` and `url`, so never refused. */
export const checkReadings = (
	{ readings = READINGS_OPTION.default, clock }: { readings?: string; clock: boolean },
	command: string,
	words: readonly string[],
) => {
	// A misspelled value is `checkFlags`'s to refuse.
	if (!READINGS_OPTION.pattern.test(readings) || !asksAny(parseRates(readings))) return
	if (command === 'up' || (command === 'obs' && words.length === 0))
		throw new Error(
			`\`hwio ${command}\` carries no --readings, as each reader asks for its own: \`hwio cat <device>:<stream> --readings <rates>\`, or the same on \`hwio url\``,
		)
	if (command !== 'cat' && command !== 'url' && command !== 'snap') return
	const sensors = words.find((word) => word.endsWith(`:${SENSORS}`))
	if (sensors)
		throw new Error(
			`${sensors} is the readings themselves, with no video to carry them: drop --readings, \`hwio ${command === 'snap' ? 'snap' : 'cat'} ${sensors} --every ${readings}\` reads them at those rates`,
		)
	if (command === 'cat' && clock)
		throw new Error('`hwio cat --clock` carries no --readings, as the hwio reading it adds its own: drop --readings')
}

// eslint-disable-next-line unicorn/prefer-https -- an XML namespace, a name compared as text
const GPX = 'http://www.topografix.com/GPX/1/1'
/** The help's word on `--readings`: recording with it, and what becomes of the track. */
export const CARRIED_HELP = String.raw`        --readings puts its device's readings in that stream, in step with its picture. A walk recorded, then its route:
          hwio cat my-phone --readings off,location=1 > walk.ts
          ffmpeg -v error -i walk.ts -map 0:d -c copy -f data - | jq -rs '"<gpx version=\"1.1\" creator=\"hwio\"
            xmlns=\"${GPX}\"><trk><trkseg>", (group_by(.at)[] | .[0].at as $at |
            map({(.name): .value}) | add | select(has("location.latitude") and has("location.longitude")) |
            "<trkpt lat=\"\(.["location.latitude"])\" lon=\"\(.["location.longitude"])\"><time>\($at)</time></trkpt>"),
            "</trkseg></trk></gpx>"' > walk.gpx
        Converting keeps the track only with ffmpeg's -map 0, and whole only to .ts: MP4 drops its last readings, MKV refuses it.
        Played live, it starts once ffmpeg has read 5 MB, looking for what the track is; -probesize 32 starts it at once.`

const msOf = (word = '') => (word === 'off' ? undefined : Number(word) * 1000)
const wordOf = (ms?: number) => (ms === undefined ? 'off' : String(ms / 1000))

export const parseRates = (every: string): Rates => {
	const [first, ...rules] = every.split(',')
	return {
		everyMs: msOf(first),
		named: rules.map((rule) => [rule.split('=', 1)[0] ?? '', msOf(rule.split('=', 2)[1])] as const),
	}
}

/** `--every` as typed, for another hwio to read. */
export const formatRates = ({ everyMs, named }: Rates) =>
	[wordOf(everyMs), ...named.map(([name, ms]) => `${name}=${wordOf(ms)}`)].join(',')

/** The number `numbered` ends a second name with, and any after it, as a pattern to build on. */
export const NUMBERED = String.raw`-(?:[2-9]|[1-9]\d+)`
const NUMBER = new RegExp(`${NUMBERED}$`)

/** Ends a name asked for alone, not what it heads: `battery$` is a device's own, `battery` those paired with it too. */
const ALONE = '$'

/** `name` without the `ALONE` it may end in: the reading it is of. */
export const bare = (name: string) => name.replace(ALONE, '')

/** What `rates` say of a reading by name: the longest name that is it, is it `ALONE`, heads it (`accelerometer` heads `accelerometer.x`) or is what it was numbered from (`cell.signal` of `cell.signal-2`). */
const ruleOf =
	({ named }: Rates) =>
	(asked: string) => {
		const name = bare(asked)
		return R.firstBy(
			named.filter(([head]) =>
				head.endsWith(ALONE) ? head === `${name}${ALONE}` : heads(head, name) || name.replace(NUMBER, '') === head,
			),
			[([head]) => head.length, 'desc'],
		)
	}

/** The rate asked of a reading by name (`ruleOf`), else the rate of the unnamed. */
export const rateOf = (rates: Rates) => {
	const ruled = ruleOf(rates)
	return (name: string) => {
		const rule = ruled(name)
		return rule ? rule[1] : rates.everyMs
	}
}

/** Whether a reading was asked for by name (`ruleOf`), not read at the rate of the unnamed. */
export const asksFor = (rates: Rates) => {
	const ruled = ruleOf(rates)
	return (name: string) => {
		const rule = ruled(name)
		return rule?.[1] !== undefined && !rule[2]
	}
}

/** Whether anything is asked at all. */
export const asksAny = ({ everyMs, named }: Rates) => [everyMs, ...named.map(([, ms]) => ms)].some(R.isDefined)

/** The fastest rate asked: how far apart a device's passes are. */
export const passMsOf = ({ everyMs, named }: Rates) => {
	const asked = [everyMs, ...named.map(([, ms]) => ms)].filter(R.isDefined)
	if (asked.length === 0)
		throw new Error('--every off names nothing to read: name a reading with its seconds (off,battery=5)')
	return Math.min(...asked)
}

/** What several readers ask of one device, as one: each name any of them names, at the fastest rate any of them asks of it. */
export const uniteRates = (all: readonly Rates[]): Rates => {
	const fastest = (asked: readonly (number | undefined)[]) => R.firstBy(asked.filter(R.isDefined), R.identity())
	const names = R.unique(all.flatMap(({ named }) => named.map(([name]) => name))).toSorted()
	// A name asked for alone says nothing of what that name heads, which the united name without `ALONE` asks.
	const heading = ({ everyMs, named }: Rates, name: string): Rates => ({
		everyMs,
		named: name.endsWith(ALONE) ? named : named.filter(([head]) => !head.endsWith(ALONE)),
	})
	return {
		everyMs: fastest(all.map(({ everyMs }) => everyMs)),
		named: names.map((name) => {
			const each = all.map((rates) => heading(rates, name))
			const everyMs = fastest(each.map((rates) => rateOf(rates)(name)))
			return namedRate(
				name,
				everyMs,
				each.some((rates) => asksFor(rates)(name)),
			)
		}),
	}
}

/**
 * For a reader that can spare its computer work: whether the readings under `heads` (as `rateOf` heads them) are `wanted` at all, and at each pass whether they are `due`, by the fastest rate asked of any (half a pass early, as `thinner`).
 * - `only` is a part of those names alone, not of what they head.
 * - `wants` says whether a reading of one name is asked at all: a reader that knows a name before it reads skips what isn't.
 */
export const asker = (rates: Rates) => {
	const rate = rateOf(rates)
	const slackMs = passMsOf(rates) / 2
	const paced = (asked: readonly (number | undefined)[]) => {
		const everyMs = Math.min(...asked.filter(R.isDefined))
		const next = { dueMs: 0 }
		const due = () => {
			const nowMs = performance.now()
			if (nowMs < next.dueMs) return false
			next.dueMs = nowMs + everyMs - slackMs
			return everyMs !== Infinity
		}
		return { wanted: everyMs !== Infinity, due }
	}
	const part = (...prefixes: string[]) =>
		paced(
			prefixes.flatMap((head) => [
				rate(head),
				...rates.named.filter(([name]) => name.startsWith(`${head}.`)).map(([name]) => rate(name)),
			]),
		)
	return Object.assign(part, {
		only: (...names: string[]) => paced(names.map(rate)),
		wants: (name: string) => rate(name) !== undefined,
	})
}
export type Asker = ReturnType<typeof asker>

/** `--location-lift`: whether a run may change the phone's setting that holds location back (`Sensors.Throttle`). */
const LOCATION_LIFT_OPTION = {
	default: 'on',
	help: "whether a phone gives its location as often as asked. Android gives a background app, as hwio is to it, a fix each 10 min (measured, Pixel 10 Pro XL). on: while a feed names location (off,location=1) or a signal that reads it, or a rule reads it, adb's shell is added to the phone's setting location_background_throttle_package_whitelist, and the setting is put back when the last such feed ends; what a killed run left there, the next run that starts hwio's program on that phone puts back, on or off, as off,location=1 does and readings of only what the phone's services tell (off,charging=1) don't. off: the setting is left alone and location comes at Android's background rate. Feeds read through a running `hwio up` go by the one it was started with",
	choices: ['on', 'off'],
} as const satisfies OptionShape

/** The options a sensors feed is read with. */
export const READ_OPTIONS = { every: EVERY_OPTION, time: TIME_OPTION, 'location-lift': LOCATION_LIFT_OPTION } as const

/**
 * One thing a device reports of itself, read once.
 * - `name` says what, then which: `battery`, `temperature.cpu`, `fan.1`; the which is the device's own word for it.
 * - `unit` is UCUM's code (`Cel`, `%`, `W`, `dB[mW]`, `By`…), none for a count, a word or a yes/no.
 * - `atMs` is when, on this computer's clock (`systemMs`), give or take `withinMs`.
 */
export type Signal = {
	name: string
	value: number | boolean | string
	unit?: string
	atMs: number
	withinMs: number
}
/** A signal as its reader finds it, before `timed` says when. */
export type Found = Omit<Signal, 'atMs' | 'withinMs'>

const stamper = () => {
	const startMs = systemMs()
	return (found: readonly Found[]): Signal[] => {
		const withinMs = (systemMs() - startMs) / 2
		return found.map((signal) => ({ ...signal, atMs: startMs + withinMs, withinMs }))
	}
}
/** What `read` found, dated to the middle of the time it took, give or take half of it. */
export const timed = (read: () => readonly Found[]) => stamper()(read())
/** `timed`, of a read that waits. */
export const timedLater = async (read: () => Promise<readonly Found[]>) => {
	const stamp = stamper()
	return stamp(await read())
}

/** A sensor's own label as the last part of a signal's name: `PMU tdie2` -> `pmu-tdie2`. */
export const slug = (label: string) =>
	label
		.toLowerCase()
		.replaceAll(/[^a-z0-9]+/g, '-')
		.replaceAll(/^-|-$/g, '')

/** `signals` with each name borne once: a second of the same name is numbered (`-2`), in the order given. */
export const numbered = <T extends { name: string }>(signals: readonly T[]) => {
	const taken = new Map<string, number>()
	return signals.map((signal) => {
		const count = (taken.get(signal.name) ?? 0) + 1
		taken.set(signal.name, count)
		return count === 1 ? signal : { ...signal, name: `${signal.name}-${count}` }
	})
}

/** The bytes something has moved each way since its computer started, as two signals under `name`; none where it has moved none. */
export const moved = (
	name: string,
	[into, out]: readonly [string, string],
	[cameIn = 0, wentOut = 0]: readonly number[],
): Found[] =>
	cameIn || wentOut
		? [
				{ name: `${name}.${into}`, value: cameIn, unit: 'By' },
				{ name: `${name}.${out}`, value: wentOut, unit: 'By' },
			]
		: []

const spent = () =>
	cpus().map(({ times }) => ({ busy: times.user + times.nice + times.sys + times.irq, all: R.sum(R.values(times)) }))
const share = (busy: number, all: number) => Math.round((busy / all) * 1000) / 10

/**
 * What every system tells of the computer it runs, pass after pass.
 * - Its load (the runnable processes, a minute's mean; none on Windows), its memory, and its system disk's room.
 * - From the second pass, how busy its processor was since the last: `cpu` the whole, `cpu.<n>` each core. One pass has no span to measure over.
 */
export const systemSignals = (ask: Asker) => {
	const last = { cores: spent(), first: true }
	const [load, cpu, memory, room] = (['load', 'cpu', 'memory', 'disk'] as const).map((head) => ask(head).due)
	const busy = (): Found[] => {
		const cores = spent()
		const used = cores.map(
			(core, i) => [core.busy - (last.cores[i]?.busy ?? 0), core.all - (last.cores[i]?.all ?? 0)] as const,
		)
		const measured = !last.first && used.every(([, all]) => all > 0)
		Object.assign(last, { cores, first: false })
		const whole = share(
			R.sumBy(used, ([some]) => some),
			R.sumBy(used, ([, all]) => all),
		)
		return measured
			? [
					{ name: 'cpu', value: whole, unit: '%' },
					...used.map(([some, all], i) => ({ name: `cpu.${i + 1}`, value: share(some, all), unit: '%' })),
				]
			: []
	}
	return () =>
		timed(() => [
			...(process.platform !== 'win32' && load?.() ? [{ name: 'load', value: loadavg()[0] ?? 0 }] : []),
			...(cpu?.() ? busy() : []),
			...(memory?.()
				? [
						{ name: 'memory.free', value: freemem(), unit: 'By' },
						{ name: 'memory.total', value: totalmem(), unit: 'By' },
					]
				: []),
			...(room?.()
				? R.pipe(
						statfsSync(process.env.SystemDrive ? `${process.env.SystemDrive}\\` : '/'),
						({ bavail, blocks, bsize }) => [
							{ name: 'disk.free', value: bavail * bsize, unit: 'By' },
							{ name: 'disk.total', value: blocks * bsize, unit: 'By' },
						],
					)
				: []),
		])
}

/** A signal as `hwio cat <device>:sensors` prints it, one a line: dated in true time (UTC), `errorMs` how far off that can be, absent while no time server answered. */
export const Reading = z.object({
	at: z.iso.datetime(),
	errorMs: z.number().optional(),
	device: z.string(),
	name: z.string(),
	value: z.union([z.number(), z.boolean(), z.string()]),
	unit: z.string().optional(),
})
export type Reading = z.infer<typeof Reading>

/** One source of a device's read, as it stands: a phone has two, its services, asked at their own rates, and its sensors, heard as they speak. */
export type ReadSource = {
	/** It has answered. */
	up: boolean
	/** Each reading asked of it has had the chance to come that `once` gives it. */
	reported: boolean
	/** Only of one whose passes keep a pace, beside one whose don't: whether it tells `name`, as of the latest pass `name` was due in; until it is `up`, whether it may. */
	paces?: (name: string) => boolean
	/** It is another device, read for the signals: a `once` waits for it, a run due to replace another doesn't. */
	other?: true
}

/** How a device's readings are asked for, until `signal` aborts or, with `once`, in one pass: `rates` of each name, the fastest `everyMs`. A source that is asked gives a pass each `everyMs` of its own names; one that speaks by itself (a phone's sensors) gives one as it is heard. Dated by `clock` once it has `asked`, told to `warn`. Readers that can spare the device work by `rates` do; `thinner` holds the rest to them. */
export type ReadingsArgs = {
	device: string
	everyMs: number
	rates: Rates
	once: boolean
	clock: TrueClock
	signal: AbortSignal
	/** Hears of every source of the read each time what is known of one changes; a read that can't say when it has told all never calls it. */
	sources?: (sources: readonly ReadSource[]) => void
	/** Hears what the device's read complains of while it goes on. */
	warn?: (line: string) => void
}

/** `signals` as readings of `device`, dated by `clock`. */
export const readingsOf = (device: string, signals: readonly Signal[], clock: TrueClock): Reading[] =>
	signals.map(({ name, value, unit, atMs, withinMs }) => ({
		...clock.at(atMs, withinMs),
		device,
		name,
		value,
		...(unit && { unit }),
	}))

/** The longest a timer waits: one asked for longer fires at once (its ms are a 32-bit integer). */
const TIMER_MAX_MS = 2 ** 31 - 1

/** Waits until `dueMs` on `performance.now()`'s clock, a turn of the event loop at least, or until `signal` aborts. */
const pauseUntil = async (dueMs: number, signal: AbortSignal) => {
	do await pause(R.clamp(dueMs - performance.now(), { min: 0, max: TIMER_MAX_MS }), signal)
	while (!signal.aborted && performance.now() < dueMs)
}

/** Each pass of `read` as readings, read while `clock` is still asking and dated once it has; the passes `everyMs` apart from start to start, back to back when one takes longer. */
export async function* poll(
	read: () => Signal[] | Promise<Signal[]>,
	{ device, everyMs, once, clock, signal }: ReadingsArgs,
) {
	while (!signal.aborted) {
		const dueMs = performance.now() + everyMs
		const [signals] = await Promise.all([read(), clock.asked])
		yield readingsOf(device, signals, clock)
		if (once) return
		await pauseUntil(dueMs, signal)
	}
}

/** What is known of each of a read's `count` sources, all of it told to `heard` now and at each change: how each source tells its own. */
export const sourcesOf = (count: number, heard: ReadingsArgs['sources']) => {
	let known = R.times(count, (): ReadSource => ({ up: false, reported: false }))
	heard?.(known)
	return R.times(count, (own) => (now: Partial<ReadSource>) => {
		known = known.map((source, i) => (i === own ? { ...source, ...now } : source))
		heard?.(known)
	})
}
export type TellSource = ReturnType<typeof sourcesOf>[number]

/** `poll` as one source of a read, all it asks told by its first pass. `may`, for one that `paces`: whether a name can be its own. */
export async function* polled(
	read: () => Signal[] | Promise<Signal[]>,
	args: ReadingsArgs,
	tell: TellSource,
	may?: (name: string) => boolean,
) {
	const rate = rateOf(args.rates)
	const slackMs = args.everyMs / 2
	/** Each name it tells, and when the pass that last told it started. */
	const names = new Map<string, number>()
	const pass = { startMs: 0, first: true }
	if (may) tell({ paces: may })
	const start = () => {
		pass.startMs = performance.now()
		return read()
	}
	for await (const readings of poll(start, args)) {
		if (may) {
			// Gone once a pass it was due in (`asker`) lacks it: one asked less often is in few of them.
			for (const [name, atMs] of names) if (pass.startMs - atMs >= (rate(name) ?? 0) - slackMs) names.delete(name)
			for (const { name } of readings) names.set(name, pass.startMs)
		}
		if (pass.first) tell({ up: true, ...(may && { paces: (name: string) => names.has(name) }) })
		yield readings
		if (pass.first) tell({ reported: true })
		pass.first = false
	}
}

/** Each pass of each of `sources` as it comes, none waiting on another; ends once all have, throws as soon as one does. */
export async function* merged<T>(sources: readonly AsyncIterator<T>[]) {
	const came: { source: AsyncIterator<T>; step: Promise<IteratorResult<T>> }[] = []
	const idle: { wake: () => void } = { wake: R.doNothing() }
	// Not `Promise.race`: each race adds a handler to a slow source's step, kept until that settles.
	const ask = (source: AsyncIterator<T>) => {
		const step = source.next()
		const arrive = () => {
			came.push({ source, step })
			idle.wake()
		}
		void step.then(arrive).catch(arrive)
	}
	for (const source of sources) ask(source)
	for (let open = sources.length; open > 0;) {
		const first = came.shift()
		if (first) {
			const result = await first.step
			if (result.done) open--
			else {
				yield result.value
				ask(first.source)
			}
		} else
			await new Promise<void>((resolve) => {
				idle.wake = resolve
			})
	}
}

/**
 * A pass's readings that are due by their own rate (`rateOf`), by their own times; the ones off dropped. Due comes half a pass early, passes never being exactly apart.
 * - Each is due a rate after the last was, not after the last came: a device whose own beat isn't the rate asked still gives as many as asked (an accelerometer asked each 100 ms that came each 80 gave one each 160, measured).
 * - One that comes a whole rate late starts the count again.
 */
export const thinner = (rates: Rates) => {
	const rate = rateOf(rates)
	const slackMs = passMsOf(rates) / 2
	const due = new Map<string, number>()
	return (pass: readonly Reading[]) =>
		pass.filter(({ name, at }) => {
			const everyMs = rate(name)
			const atMs = Date.parse(at)
			const dueMs = due.get(name) ?? atMs
			if (everyMs === undefined || atMs < dueMs - slackMs) return false
			due.set(name, (atMs - dueMs > everyMs ? atMs : dueMs) + everyMs)
			return true
		})
}

/** The last line of a readings stream that failed under way, where a reading would be: why. */
export const ReadingsEnd = z.object({ error: z.string() })

/** Every device's `thermal` words, coolest first: the W3C Compute Pressure states, which are macOS's own (`NSProcessInfo.thermalState`). A platform with other words keeps its own at `thermal.native`. */
export const THERMAL_STATES = ['nominal', 'fair', 'serious', 'critical'] as const
