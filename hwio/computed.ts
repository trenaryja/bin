import { messageOf } from '@trenaryja/config'
import * as R from 'remeda'
import { z } from 'zod'
import { channel } from './channel'
import { newestOf, readOnce } from './computedOnce'
import type { Devices } from './devices'
import { formula, type Formula, type Read } from './formula'
import { keepReading, type ReadingsHub, readingsHub } from './readingsHub'
import { heads, shaped } from './shaped'
import {
	asksAny,
	asksFor,
	bare,
	namedRate,
	passMsOf,
	rateOf,
	type Rates,
	type Reading,
	type ReadingsArgs,
	type ReadSource,
	uniteRates,
} from './signals'
import { type TrueClock, trueClock } from './time'

/** The defined signals `read` takes of its own device, for the signal `of`; its own value of the pass before is none. */
const needed = (read: Read, of: string, names: readonly string[]) =>
	names.filter((name) => read.name !== undefined && heads(read.name, name) && (!read.previous || name !== of))

/** `formulas` by name, each after every signal it reads; throws on a signal that reads itself, through others or not. */
const ordered = (formulas: ReadonlyMap<string, Formula>) => {
	const names = formulas.keys().toArray()
	const order: string[] = []
	const visit = (name: string, path: readonly string[]): void => {
		if (path.includes(name))
			throw new Error(
				`reads itself: ${[...path, name].join(' reads ')}; \`previous.${name}\` is its value of the pass before`,
			)
		if (order.includes(name)) return
		for (const read of formulas.get(name)?.reads ?? [])
			for (const next of needed(read, name, names)) visit(next, [...path, name])
		order.push(name)
	}
	for (const name of names) visit(name, [])
	return order
}

/** The config file's `signals`: each a name as readings have them, and the CEL expression that works it out from other readings. */
export const Signals = z
	.record(z.string(), z.string())
	.superRefine((sources, context) => {
		const formulas = new Map<string, Formula>()
		for (const [name, source] of R.entries(sources))
			try {
				if (!/^[a-z][a-z0-9-]*(?:\.[a-z0-9-]+)*$/.test(name))
					throw new Error('a name as readings have them: lowercase letters, digits and -, its parts apart by .')
				const made = formula(source)
				formulas.set(name, made)
				if (made.reads.every((read) => !read.name && !read.all))
					context.addIssue({
						code: 'custom',
						path: [name],
						message: 'reads no reading: name one (battery, temperature.cpu, devices["porch"].light)',
					})
			} catch (error) {
				context.addIssue({ code: 'custom', path: [name], message: messageOf(error) })
			}
		if (formulas.size === R.keys(sources).length)
			try {
				ordered(formulas)
			} catch (error) {
				context.addIssue({ code: 'custom', message: messageOf(error) })
			}
	})
	.meta({
		description:
			'signals worked out from other readings, each `name: CEL expression`, a reading of every device like the rest: in its sensors feed, and for rules to test. A reading is a variable by its name (`temperature.cpu`, `temperature["pmu-tdev4"]`, or `reading["battery.voltage"]` by its whole name); `devices["porch"].light` is another device\'s, `devices` every one the file names; `previous` what it read the pass before and its own value then, `elapsed` the seconds since, `now` the time. `max` and `min` take a list or two values. A signal whose readings are missing has no value. Only the readings a signal names are read, and only while it is asked for',
	})

/** `sources` (the config file's `signals`) ready to work out: each formula by name, and the names in the order that works each after what it reads. */
export const computedSignals = (sources: Readonly<Record<string, string>> = {}) => {
	const formulas = new Map(R.entries(sources).map(([name, source]) => [name, formula(source)]))
	return { formulas, order: ordered(formulas) }
}
export type ComputedSignals = ReturnType<typeof computedSignals>

/**
 * What reading `device` at `rates` takes once its signals are worked out: the `signals` asked, each after what it reads; `own`, what to ask of the device itself; `cross`, of each other device.
 * - A signal is asked at the rate `rates` gives its name, and each reading it names at that rate, so one nobody asks for reads nothing.
 * - What a signal nobody named reads is `filled` in, not asked for.
 * - `known` are the devices `devices` holds beside this one.
 * - `once` has no pass before, so it asks no other device for one: two that read each other's would never end.
 */
const planOf = (
	{ formulas, order }: ComputedSignals,
	{ device, rates, known, once }: { device: string; rates: Rates; known: readonly string[]; once?: boolean },
) => {
	const askedFor = new Map<string, number>()
	const filled = new Map<string, number>()
	const own: Rates[] = [{ everyMs: rates.everyMs, named: rates.named.filter(([name]) => !formulas.has(bare(name))) }]
	const cross = new Map<string, Rates[]>()
	const ask = (name: string, everyMs: number, byName: boolean) => {
		const asked = byName ? askedFor : filled
		if ((asked.get(name) ?? Infinity) <= everyMs) return
		asked.set(name, everyMs)
		for (const read of formulas.get(name)?.reads ?? []) {
			const named = read.name === undefined ? [] : [namedRate(read.name, everyMs, byName)]
			const wanted: Rates = { everyMs: read.all ? everyMs : undefined, named }
			// All of another device's readings are the ones it gives, not its signals, which might read this one back.
			const crossed: Rates = {
				...wanted,
				named: read.all ? order.map((signal) => [signal, undefined] as const) : named,
			}
			for (const from of read.every ? R.unique([device, ...known]) : [read.device ?? device])
				if (from === device) {
					for (const next of needed(read, name, order)) ask(next, everyMs, byName)
					if (read.name === undefined || !formulas.has(read.name)) own.push(wanted)
				} else if (!once || !read.previous) cross.set(from, [...(cross.get(from) ?? []), crossed])
		}
	}
	const rate = rateOf(rates)
	const byName = asksFor(rates)
	for (const name of order) {
		const everyMs = rate(name)
		if (everyMs !== undefined) ask(name, everyMs, byName(name))
	}
	return {
		signals: order.filter((name) => askedFor.has(name) || filled.has(name)),
		/** The signals `rates` names, whose missing readings are worth telling. */
		named: new Set(rates.named.map(([name]) => bare(name))),
		own: uniteRates(own),
		cross: new Map(cross.entries().map(([from, all]) => [from, uniteRates(all)])),
	}
}

/** All that reading `device` at `rates` asks of `of`, itself unless said: its defined signals' reads included, and each other device's signals that read it back. */
export const askedOf = (
	{ signals, known }: Pick<Devices, 'signals' | 'known'>,
	{ device, rates, of = device }: { device: string; rates: Rates; of?: string },
) => {
	const seen = new Set<string>()
	// Two devices' passes before can read each other without end, so each device is planned once at the same rates.
	const walk = (from: string, at: Rates): Rates[] => {
		const key = JSON.stringify([from, at])
		if (seen.has(key)) return []
		seen.add(key)
		const { own, cross } = planOf(signals, { device: from, rates: at, known })
		const crossed = cross
			.entries()
			.flatMap(([to, asked]) => walk(to, asked))
			.toArray()
		return from === of ? [own, ...crossed] : crossed
	}
	return walk(device, rates)
}

const takes = (read: Read, name: string) => read.all ?? (read.name !== undefined && heads(read.name, name))

/** The readings of its own device that `reads` name and `held`, the names it has, lacks. */
const lacking = (reads: readonly Read[], held: readonly string[]) =>
	reads
		.filter((read) => !read.every && !read.device && !read.previous)
		.map((read) => read.name)
		.filter(R.isDefined)
		.filter((head) => held.every((name) => !heads(head, name)))

/**
 * The signals of one read of `device` (`planOf`), worked out as readings arrive: `heard` takes a pass `from` a device and gives the signals it changes, as readings of `device` dated as the newest of the pass.
 * - One that reads the pass before and a name one of the read's sources paces (`ReadSource.paces`) is worked out at that source's passes alone, whatever comes between: each of its readings then moved for as long as `elapsed` says. One whose names are no longer told is worked out at any pass.
 */
const computing = (
	{ formulas }: ComputedSignals,
	{
		device,
		known,
		plan,
		warn,
	}: { device: string; known: readonly string[]; plan: ReturnType<typeof planOf>; warn: (line: string) => void },
) => {
	const latest = new Map<string, Map<string, Reading>>()
	const last = new Map<string, { atMs: number; context: Record<string, unknown> }>()
	const told = new Set<string>()
	const tells: { sources: readonly ReadSource[] } = { sources: [] }
	/** The signals last worked out at a pass no source paced. */
	const unpaced = new Set<string>()
	const paced = (name: string) => !formulas.has(name) && tells.sources.some(({ paces }) => paces?.(name))
	const store = (from: string, pass: readonly Reading[]) => {
		const held = latest.get(from) ?? new Map<string, Reading>()
		latest.set(from, held)
		for (const reading of pass) held.set(reading.name, reading)
	}
	const fromOf = (read: Read) => (read.every ? R.unique([device, ...known]) : [read.device ?? device])
	const contextOf = (reads: readonly Read[], atMs: number) => {
		const shapeOf = (from: string) => {
			const mine = reads.filter((read) => fromOf(read).includes(from))
			const entries = (latest.get(from)?.values().toArray() ?? [])
				.filter(({ name }) => mine.some((read) => takes(read, name)))
				.map(({ name, value }) => [name, value] as const)
			return shaped(entries, mine.map((read) => read.name).filter(R.isDefined))
		}
		const others = R.unique(reads.filter((read) => read.every ?? read.device).flatMap(fromOf))
		return {
			...shapeOf(device),
			device,
			now: new Date(atMs),
			...(others.length > 0 && { devices: Object.fromEntries(others.map((from) => [from, shapeOf(from)])) }),
		}
	}
	/** Whether a source of `device` paces something `wanted` takes, or may once it is up. */
	const steadily = (wanted: Read) => {
		if (tells.sources.some(({ paces, up }) => paces && !up))
			return wanted.name === undefined ? wanted.all === true : paced(wanted.name)
		const held = latest.get(device)?.keys().toArray() ?? []
		return held.some((name) => paced(name) && takes(wanted, name))
	}
	/** Whether signal `name` reads, itself or through others, what a source of `device` paces. */
	const keepsPace = (name: string): boolean =>
		formulas
			.get(name)
			?.reads.some(
				(read) => fromOf(read).includes(device) && (steadily(read) || needed(read, name, plan.signals).some(keepsPace)),
			) ?? false
	/** Whether signal `name` sits this pass out: one that doesn't pace it, or the first that does since it was worked out at one that didn't, when its sensor may not have moved. */
	const waits = (name: string, { reads }: Formula, steady: boolean) =>
		reads.some((read) => read.previous) && keepsPace(name) && (!steady || unpaced.delete(name))
	const tell = (name: string, why: string) => {
		if (told.has(`${name} ${why}`)) return
		told.add(`${name} ${why}`)
		warn(`signal ${name} has no value: ${why}`)
	}
	const work = (name: string, { reads, evaluate }: Formula, { at, errorMs }: Reading): Reading | undefined => {
		const atMs = Date.parse(at)
		const before = last.get(name)
		const context = contextOf(reads, atMs)
		const elapsed = before && { elapsed: (atMs - before.atMs) / 1000 }
		const outcome = evaluate({ ...context, previous: before?.context ?? {}, ...elapsed })
		if (!('value' in outcome)) {
			last.set(name, { atMs, context })
			// A formula that reads the pass before has none at its first.
			const first = !before && reads.some((read) => read.previous)
			const missing = 'unknown' in outcome && lacking(reads, latest.get(device)?.keys().toArray() ?? [])
			if ('fault' in outcome) tell(name, outcome.fault)
			else if (plan.named.has(name) && !first)
				tell(name, missing && missing.length > 0 ? `${device} has no reading ${missing.join(', ')}` : outcome.unknown)
			return
		}
		const { value } = outcome
		const own = { ...(!name.includes('.') && { [name]: value }), reading: { ...context.reading, [name]: value } }
		last.set(name, { atMs, context: { ...context, ...own } })
		return { at, ...(errorMs !== undefined && { errorMs }), device, name, value }
	}
	/** Signal `name` worked out from what is held, dated as `newest`; one with no value drops the one it had. */
	const workOut = (name: string, signal: Formula, newest: Reading) => {
		const reading = work(name, signal, newest)
		if (!reading) latest.get(device)?.delete(name)
		store(device, reading ? [reading] : [])
		return reading
	}
	return {
		store,
		held: () => latest.get(device)?.values().toArray() ?? [],
		/** The signals `name` is worked out after, each with its device: its own, and of those `signalsOf` each other. */
		after: (name: string, signalsOf: (from: string) => readonly string[]) =>
			(formulas.get(name)?.reads ?? []).flatMap((read) =>
				fromOf(read).flatMap((from) => {
					const names =
						from === device ? needed(read, name, plan.signals) : signalsOf(from).filter((next) => takes(read, next))
					return names.map((next) => [from, next] as const)
				}),
			),
		settle: (name: string, dated: Reading) => {
			const signal = formulas.get(name)
			return signal && workOut(name, signal, dated)
		},
		sources: (sources: readonly ReadSource[]) => {
			tells.sources = sources
		},
		/** Whether `from`, another device, has told each reading the signals name of it. */
		toldBy: (from: string) => {
			const held = latest.get(from)?.keys().toArray() ?? []
			const named = plan.signals
				.flatMap((name) => formulas.get(name)?.reads ?? [])
				.filter((wanted) => wanted.device === from && !wanted.previous)
				.flatMap(({ name }) => name ?? [])
			return held.length > 0 && named.every((head) => held.some((name) => heads(head, name)))
		},
		forget: (from: string) => latest.delete(from),
		heard: (from: string, pass: readonly Reading[]) => {
			store(from, pass)
			const arrived = pass.map(({ name }) => name)
			const steady = from === device && arrived.some(paced)
			// At a steady pass, what came since the one before counts too: it can be newer than a slow shell's answer.
			const newest = newestOf(steady ? (latest.get(device)?.values().toArray() ?? []) : pass)
			if (!newest) return []
			const made: Reading[] = []
			for (const name of plan.signals) {
				const signal = formulas.get(name)
				const touched = signal?.reads.some(
					(read) =>
						(fromOf(read).includes(from) && arrived.some((came) => takes(read, came))) ||
						(fromOf(read).includes(device) && made.some((reading) => takes(read, reading.name))),
				)
				if (!signal || !touched || waits(name, signal, steady)) continue
				const reading = workOut(name, signal, newest)
				if (reading && !steady) unpaced.add(name)
				if (reading) made.push(reading)
			}
			return made
		},
	}
}

type Open = (
	device: string,
	asked: Pick<ReadingsArgs, 'rates' | 'once' | 'sources'>,
	signal: AbortSignal,
) => AsyncIterable<readonly Reading[]>

/**
 * `open` with the signals `signals` defines among each device's readings: worked out at each pass that brings a reading they name, from the newest of each.
 * - Asks each device only what was asked and what the signals asked name; with none asked, `open` alone runs.
 * - Another device's readings come through `read` (the hub, so it is still read once), as the reader `<device>'s signals`; one that can't be read leaves them missing, tells `warn`, and is tried again.
 * - A defined signal replaces a reading of its name.
 */
const withSignals = ({
	signals,
	known,
	open,
	read,
	latest,
	warn,
}: {
	signals: ComputedSignals
	known: readonly string[]
	open: Open
	read: ReadingsHub['read']
	latest: ReadingsHub['latest']
	warn: (line: string, device: string) => void
}): Open =>
	async function* opened(device, query, signal) {
		const { rates, once } = query
		const plan = planOf(signals, { device, rates, known, once })
		if (plan.signals.length === 0) return void (yield* open(device, query, signal))
		const computingFor = (at: string, its: typeof plan) =>
			computing(signals, { device: at, known, plan: its, warn: (line) => warn(line, at) })
		const physical = (pass: readonly Reading[]) => pass.filter(({ name }) => !signals.formulas.has(name))
		const warnUnread = (asker: string, from: string, error: unknown, waitMs?: number) =>
			warn(
				`signals can't read ${from}, so they take its readings as missing${waitMs === undefined ? '' : `; trying again in ${waitMs / 1000} s`}: ${messageOf(error)}`,
				asker,
			)
		if (once)
			return void (yield await readOnce({
				device,
				rates,
				planOf: (at, asked) => planOf(signals, { device: at, rates: asked, known, once }),
				computing: computingFor,
				open,
				latest,
				physical,
				unread: warnUnread,
				signal,
			}))
		const work = computingFor(device, plan)
		const who = `${device}'s signals`
		const unread = (from: string) => (error: unknown, waitMs?: number) => {
			work.forget(from)
			warnUnread(device, from, error, waitMs)
		}
		const reads = asksAny(plan.own)
		const passes = channel<Reading[]>()
		const stop = new AbortController()
		signal.addEventListener('abort', passes.end, { once: true })
		/** Its own, none until the device says, and one for each other device the signals read. */
		const state: { own?: readonly ReadSource[] } = reads ? {} : { own: [] }
		const crossed = new Map(plan.cross.keys().map((from) => [from, false]))
		const tell = () => {
			const others = Array.from(crossed.values(), (up): ReadSource => ({ up, reported: up, other: true }))
			if (state.own) query.sources?.([...state.own, ...others])
		}
		const sources = (own: readonly ReadSource[]) => {
			state.own = own
			work.sources(own)
			tell()
		}
		const reported = (from: string) => {
			if (crossed.get(from)) return
			crossed.set(from, true)
			tell()
		}
		const ownPasses = async () => {
			for await (const pass of open(device, { rates: plan.own, once, sources }, stop.signal)) {
				const kept = physical(pass)
				passes.push([...kept, ...work.heard(device, kept)])
			}
		}
		const owned = reads ? ownPasses().then(passes.end).catch(passes.fail) : undefined
		for (const [from, asked] of plan.cross)
			void keepReading(
				read,
				{ device: from, rates: asked, who, signal: stop.signal },
				{
					heard: (pass) => {
						passes.push(work.heard(from, pass))
						if (work.toldBy(from)) reported(from)
					},
					failed: (error, waitMs) => {
						unread(from)(error, waitMs)
						reported(from)
					},
				},
			)
		// After the others are read, so a run this one replaces leaves them read.
		if (!reads) tell()
		try {
			yield* passes.read()
		} finally {
			stop.abort()
			await owned
		}
	}

/** `readingsHub` over `devices` with their defined signals (`withSignals`), dated by one true clock (`--time` as `time`), asked once a device is first read; `warn` hears why a signal has no value, and what a device's read complains of. */
export const deviceReadings = (
	{ driverOf, signals, known }: Pick<Devices, 'driverOf' | 'signals' | 'known'>,
	time: string,
	warn = (line: string, device: string) => console.error(`${device}: ${line}`),
) => {
	let clock: TrueClock | undefined
	const open: Open = async function* opened(device, { rates, once, sources }, signal) {
		clock ??= trueClock(time)
		const passes = driverOf(device).readings({
			device,
			everyMs: passMsOf(rates),
			rates,
			once,
			clock,
			signal,
			sources,
			warn: (line) => warn(line, device),
		})
		// A driver that dates none itself (another computer's hwio does) still gives none before `whenMs` can place it.
		for await (const pass of passes) {
			await clock.asked
			yield pass
		}
	}
	const hub: ReadingsHub = readingsHub(
		withSignals({
			signals,
			known,
			open,
			read: (...args) => hub.read(...args),
			latest: (...args) => hub.latest(...args),
			warn,
		}),
	)
	return {
		...hub,
		/** When `reading`, one of these, was taken, on `performance.now()`'s clock, ms. */
		whenMs: ({ at }: Reading) => clock?.whenMs(at),
		close: async () => {
			await hub.close()
			clock?.close()
		},
	}
}
export type DeviceReadings = ReturnType<typeof deviceReadings>
