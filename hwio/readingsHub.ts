import * as R from 'remeda'
import { RETRY_MAX_MS, RETRY_MS } from './caps'
import { pause } from './driver'
import { formatRates, passMsOf, type Rates, type Reading, thinner, uniteRates } from './signals'

type Reader = {
	who: string
	since: string
	rates: Rates
	thin: ReturnType<typeof thinner>
	/** The first run it hears: the one under way when it joined, if that reads all it asks, else the one begun for it. */
	from: number
	group?: Group
	hear: (pass: readonly Reading[]) => void
	fail: (error: unknown) => void
}
/** `settled`: a pass brought no new name, so `latest` holds every reading it asks. */
type Run = { id: number; rates: Rates; key: string; stop: AbortController; settled: boolean }
/**
 * Readers of one device that one run reads for.
 * - `apart`: made by a failed read. Until it has a `run`, no other ask joins it: one that fails and rejoins faster than a first pass would restart it for ever.
 */
type Group = {
	device: string
	apart: boolean
	readers: Set<Reader>
	latest: Map<string, Reading>
	run?: Run
	next?: Run
}

const enter = (group: Group, reader: Reader) => {
	group.readers.add(reader)
	reader.group = group
}
/** What tells two asks apart, a name asked for from one `filled` in too, which `formatRates` doesn't say. */
const keyOf = (rates: Rates) => JSON.stringify(rates)
const unitedOf = (readers: Iterable<Reader>) => uniteRates(Array.from(readers, (reader) => reader.rates))
/** Whether `run` reads all that `rates` asks, at least as often. */
const covers = (run: Run, rates: Rates) => keyOf(uniteRates([run.rates, rates])) === run.key
/** What a run reads for a reader by itself, to tell two asks apart. */
const alone = (reader: Reader) => keyOf(unitedOf([reader]))

const readingBy = (groups: ReadonlySet<Group>) =>
	Array.from(
		Map.groupBy(groups, (group) => group.device),
		([device, same]) => {
			const readers = same.flatMap((group) => [...group.readers])
			return {
				device,
				readers: readers.map(({ who, since, rates }) => ({ who, every: formatRates(rates), since })),
				every: formatRates(unitedOf(readers)),
			}
		},
	)

/** Keeps `work` in `running` until it ends: every run not yet ended, its readers gone or not. */
const hold = (running: Set<Promise<void>>, work: Promise<void>) => {
	const ended: Promise<void> = work.finally(() => running.delete(ended))
	running.add(ended)
}

/**
 * Each device read once, however many read it: `open` runs at what its readers ask between them (`uniteRates`), and each hears what is due by its own rates.
 * - A reader that joins or leaves changes what is asked: the new run's first pass lands before the old one stops, so no other reader waits on it.
 * - One that asks nothing new hears the last reading of each name at once, none older than its own rate allows.
 * - A read of several asks that fails tells no one: each ask it left unread is read by itself from then on, and only a read of one ask fails its readers.
 * - One pass (`once`) is those last readings when they hold all it asks, else a read of its own that ends: no reader's run changes for it.
 * - A reader that falls behind keeps the newest reading of each name, so what it holds is bounded by the names.
 * - A device no one reads is not read.
 * - `close` resolves once every run has ended: what a run does of its own (adb, the resolve command) is then over.
 */
export const readingsHub = (
	open: (
		device: string,
		asked: { rates: Rates; once: boolean },
		signal: AbortSignal,
	) => AsyncIterable<readonly Reading[]>,
) => {
	const groups = new Set<Group>()
	const running = new Set<Promise<void>>()
	let runs = 0
	const groupsOf = (device: string) => [...groups].filter((group) => group.device === device)
	const add = (device: string, apart = false) => {
		const group: Group = { device, apart, readers: new Set(), latest: new Map() }
		groups.add(group)
		return group
	}
	const drop = (group: Group, error?: unknown) => {
		groups.delete(group)
		for (const run of [group.run, group.next]) run?.stop.abort()
		if (error !== undefined) for (const reader of group.readers) reader.fail(error)
	}
	/** The run that reads what `group`'s readers ask now: the one under way when it does, else a new one. */
	const follow = (group: Group) => {
		const rates = unitedOf(group.readers)
		const key = keyOf(rates)
		if (group.run?.key === key || group.next?.key !== key) {
			group.next?.stop.abort()
			group.next = undefined
		}
		const under = [group.run, group.next].find((run) => run?.key === key)
		if (under) return under
		const run: Run = { id: ++runs, rates, key, stop: new AbortController(), settled: false }
		group.next = run
		const read = async () => {
			for await (const pass of open(group.device, { rates, once: false }, run.stop.signal)) {
				if (run.stop.signal.aborted) return
				if (group.next === run) {
					group.run?.stop.abort()
					group.run = run
					group.next = undefined
					group.latest.clear()
				}
				run.settled ||= pass.length > 0 && pass.every(({ name }) => group.latest.has(name))
				for (const reading of pass) group.latest.set(reading.name, reading)
				for (const reader of group.readers) if (reader.from <= run.id) reader.hear(reader.thin(pass))
			}
			if (!run.stop.signal.aborted) throw new Error(`${group.device}'s readings ended`)
		}
		hold(
			running,
			read().catch((error: unknown) => failed(group, run, error)),
		)
		return run
	}
	/** `run` of `group` failed: the readers it leaves unread fail if it read their one ask, else each of their asks is read by itself. */
	const failed = (group: Group, run: Run, error: unknown) => {
		if (run.stop.signal.aborted) return
		if (group.run === run) group.run = undefined
		// The run due to take over says whether what is asked now can be read.
		if (group.next && group.next !== run) return
		group.next = undefined
		const under = group.run
		const behind = [...group.readers].filter((reader) => !under || reader.from > under.id)
		// None behind: `run` was to read less than `under`, which would read on for a reader that left.
		const unread = behind.length > 0 ? behind : [...group.readers]
		if ([...group.readers].every((reader) => alone(reader) === run.key)) return void drop(group, error)
		for (const reader of unread) group.readers.delete(reader)
		if (group.readers.size === 0) drop(group)
		else follow(group)
		for (const same of Map.groupBy(unread, alone).values()) {
			const own = add(group.device, true)
			for (const reader of same) enter(own, reader)
			const { id } = follow(own)
			for (const reader of same) reader.from = id
		}
	}
	return {
		/** `device`'s readings at `rates`, pass after pass until `signal` aborts, for a reader that calls itself `who`; `once`, all it asked, one time. Throws what the device's read does. */
		read: async function* read(
			device: string,
			rates: Rates,
			{ once, signal, who = 'unnamed' }: { once: boolean; signal: AbortSignal; who?: string },
		) {
			passMsOf(rates)
			if (once) {
				const covering = groupsOf(device).find(({ run, readers }) => {
					const asked = [...[...readers].map((reader) => reader.rates), rates]
					return run?.settled && run.key === keyOf(uniteRates(asked))
				})
				if (covering) return void (yield thinner(rates)(covering.latest.values().toArray()))
				return void (yield thinner(rates)((await Array.fromAsync(open(device, { rates, once }, signal))).flat()))
			}
			const held = new Map<string, Reading>()
			const state: { wake: () => void; failed?: { error: unknown } } = { wake: R.doNothing() }
			const reader: Reader = {
				who,
				since: new Date().toISOString(),
				rates,
				thin: thinner(rates),
				from: Infinity,
				hear: (pass) => {
					for (const reading of pass) held.set(reading.name, reading)
					if (pass.length > 0) state.wake()
				},
				fail: (error) => {
					state.failed = { error }
					state.wake()
				},
			}
			const among = groupsOf(device)
			const ask = alone(reader)
			const joined =
				among.find(({ readers }) => [...readers].some((other) => alone(other) === ask)) ??
				among.find(({ apart, run }) => !apart || run) ??
				add(device)
			enter(joined, reader)
			const run = follow(joined)
			const under = joined.run
			const now = under && (under === run || covers(under, rates)) ? under : undefined
			reader.from = (now ?? run).id
			if (now) reader.hear(reader.thin(joined.latest.values().toArray()))
			signal.addEventListener('abort', () => state.wake(), { once: true })
			try {
				while (!signal.aborted) {
					if (state.failed) throw state.failed.error
					if (held.size > 0) {
						const pass = held.values().toArray()
						held.clear()
						yield pass
					} else
						await new Promise<void>((resolve) => {
							state.wake = resolve
						})
				}
			} finally {
				const { group } = reader
				group?.readers.delete(reader)
				if (group && groups.has(group))
					if (group.readers.size === 0) drop(group)
					else follow(group)
			}
		},
		/** Each device being read: what is asked of it between its readers, as `--every` says it, and each reader as it named itself, with what it asks and since when. */
		reading: () => readingBy(groups),
		close: async () => {
			for (const group of groups) drop(group, new Error('hwio is stopping'))
			await Promise.all(running)
		},
	}
}
export type ReadingsHub = ReturnType<typeof readingsHub>

/** `device`'s readings through `readings` for the reader `who`, each pass to `heard`, until `signal` aborts; a read that fails tells `failed` with the wait before the next try, each twice the last, from `first` to `max`. */
export const keepReading = async (
	read: ReadingsHub['read'],
	{
		device,
		rates,
		who,
		signal,
		retryMs: { first, max } = { first: RETRY_MS, max: RETRY_MAX_MS },
	}: { device: string; rates: Rates; who: string; signal: AbortSignal; retryMs?: { first: number; max: number } },
	{ heard, failed }: { heard: (pass: Reading[]) => void; failed: (error: unknown, waitMs: number) => void },
) => {
	let wait = first / 2
	const stopped = () => signal.aborted
	while (!signal.aborted)
		try {
			for await (const pass of read(device, rates, { once: false, signal, who })) {
				wait = first / 2
				heard(pass)
			}
		} catch (error) {
			if (stopped()) return
			wait = Math.min(wait * 2, max)
			failed(error, wait)
			await pause(wait, signal)
		}
}
