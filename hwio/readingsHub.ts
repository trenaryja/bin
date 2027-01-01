import * as R from 'remeda'
import { RETRY_MAX_MS, RETRY_MS } from './caps'
import { formatRates, passMsOf, type Rates, type Reading, thinner, uniteRates } from './signals'

/**
 * Each device read once, however many read it: `open` runs at what its readers ask between them (`uniteRates`), and each hears what is due by its own rates.
 * - A reader that joins or leaves changes what is asked: the new run's first pass lands before the old one stops, so no other reader waits on it.
 * - One that asks nothing new hears the last reading of each name at once, none older than its own rate allows.
 * - One pass (`once`) is those last readings when they hold all it asks, else a read of its own that ends: no reader's run changes for it.
 * - A reader that falls behind keeps the newest reading of each name, so what it holds is bounded by the names.
 * - A device no one reads is not read.
 */
export const readingsHub = (
	open: (
		device: string,
		asked: { rates: Rates; once: boolean },
		signal: AbortSignal,
	) => AsyncIterable<readonly Reading[]>,
) => {
	type Reader = {
		who: string
		since: string
		rates: Rates
		thin: ReturnType<typeof thinner>
		/** The first run it hears: one begun before it joined reads less than it asked. */
		from: number
		hear: (pass: readonly Reading[]) => void
		fail: (error: unknown) => void
	}
	/** `settled`: a pass brought no new name, so `latest` holds every reading it asks. */
	type Run = { id: number; every: string; stop: AbortController; settled: boolean }
	const devices = new Map<string, { readers: Set<Reader>; latest: Map<string, Reading>; run?: Run; next?: Run }>()
	let runs = 0
	const drop = (device: string, error?: unknown) => {
		const entry = devices.get(device)
		devices.delete(device)
		for (const run of [entry?.run, entry?.next]) run?.stop.abort()
		if (error !== undefined) for (const reader of entry?.readers ?? []) reader.fail(error)
	}
	/** The run that reads what `device`'s readers ask now: the one under way when it does, else a new one. */
	const follow = (device: string) => {
		const entry = devices.get(device)
		if (!entry) return
		const rates = uniteRates(Array.from(entry.readers, (reader) => reader.rates))
		const every = formatRates(rates)
		if (entry.run?.every === every || entry.next?.every !== every) {
			entry.next?.stop.abort()
			entry.next = undefined
		}
		const under = [entry.run, entry.next].find((run) => run?.every === every)
		if (under) return under
		const run: Run = { id: ++runs, every, stop: new AbortController(), settled: false }
		entry.next = run
		const read = async () => {
			for await (const pass of open(device, { rates, once: false }, run.stop.signal)) {
				if (run.stop.signal.aborted) return
				if (entry.next === run) {
					entry.run?.stop.abort()
					entry.run = run
					entry.next = undefined
					entry.latest.clear()
				}
				run.settled ||= pass.length > 0 && pass.every(({ name }) => entry.latest.has(name))
				for (const reading of pass) entry.latest.set(reading.name, reading)
				for (const reader of entry.readers) if (reader.from <= run.id) reader.hear(reader.thin(pass))
			}
			if (!run.stop.signal.aborted) throw new Error(`${device}'s readings ended`)
		}
		void read().catch((error: unknown) => {
			if (!run.stop.signal.aborted) drop(device, error)
		})
		return run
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
				const entry = devices.get(device)
				const asked = [...Array.from(entry?.readers ?? [], (reader) => reader.rates), rates]
				if (entry?.run?.settled && entry.run.every === formatRates(uniteRates(asked)))
					return void (yield thinner(rates)(entry.latest.values().toArray()))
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
			const entry = devices.get(device) ?? { readers: new Set<Reader>(), latest: new Map<string, Reading>() }
			devices.set(device, entry)
			entry.readers.add(reader)
			const run = follow(device)
			reader.from = run?.id ?? 0
			if (run === entry.run) reader.hear(reader.thin(entry.latest.values().toArray()))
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
				entry.readers.delete(reader)
				if (devices.get(device) === entry)
					if (entry.readers.size === 0) drop(device)
					else follow(device)
			}
		},
		/** Each device being read: what is asked of it between its readers, as `--every` says it, and each reader as it named itself, with what it asks and since when. */
		reading: () =>
			Array.from(devices, ([device, entry]) => ({
				device,
				readers: Array.from(entry.readers, ({ who, since, rates }) => ({ who, every: formatRates(rates), since })),
				every: (entry.next ?? entry.run)?.every ?? '',
			})),
		close: () => {
			for (const device of devices.keys()) drop(device, new Error('hwio is stopping'))
		},
	}
}
export type ReadingsHub = ReturnType<typeof readingsHub>

/** `ms` from now, or once `signal` aborts. */
const pause = (ms: number, signal: AbortSignal) =>
	new Promise((resolve) => {
		const timer = setTimeout(resolve, ms)
		signal.addEventListener(
			'abort',
			() => {
				clearTimeout(timer)
				resolve(undefined)
			},
			{ once: true },
		)
	})

/** `device`'s readings through `readings` for the reader `who`, each pass to `heard`, until `signal` aborts; a read that fails tells `failed` with the wait before the next try, each twice the last, as a feed's. */
export const keepReading = async (
	read: ReadingsHub['read'],
	{ device, rates, who, signal }: { device: string; rates: Rates; who: string; signal: AbortSignal },
	{ heard, failed }: { heard: (pass: Reading[]) => void; failed: (error: unknown, waitMs: number) => void },
) => {
	let wait = RETRY_MS / 2
	const stopped = () => signal.aborted
	while (!signal.aborted)
		try {
			for await (const pass of read(device, rates, { once: false, signal, who })) {
				wait = RETRY_MS / 2
				heard(pass)
			}
		} catch (error) {
			if (stopped()) return
			wait = Math.min(wait * 2, RETRY_MAX_MS)
			failed(error, wait)
			await pause(wait, signal)
		}
}
