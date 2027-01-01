import { messageOf } from '@trenaryja/config'
import * as R from 'remeda'
import { RETRY_MAX_MS, RETRY_MS } from './caps'
import { optionsOfRule, type Rule } from './config'
import type { Log } from './log'
import { type ReadingsHub, uniteRates } from './readingsHub'
import { formatTests, judge, readingOf, readsOf, stand, type Standing, type Value } from './rules'
import { EVERY_OPTION, formatRates, parseRates, rateOf, type Rates } from './signals'

/** What `rules` ask of each device they read when judged for `devices`: each name at its rule's `every`, the fastest where several read it. */
export const ratesOf = (rules: readonly Rule[], devices: readonly string[]) => {
	const asked = devices.flatMap((device) =>
		rules.flatMap((rule) => {
			const rate = rateOf(parseRates(rule.every ?? EVERY_OPTION.default))
			return R.entries(readsOf([rule], device)).map(([from, names]) => ({
				from,
				rates: { named: names.map((name) => [name, rate(name)] as const) } satisfies Rates,
			}))
		}),
	)
	return new Map(
		R.entries(R.groupBy(asked, ({ from }) => from)).map(([from, all]) => [from, uniteRates(all.map((x) => x.rates))]),
	)
}

/** `ms` from now, or once `signal` aborts. */
const pause = (ms: number, signal: AbortSignal) =>
	new Promise((resolve) => {
		const timer = setTimeout(resolve, ms)
		const stop = () => {
			clearTimeout(timer)
			resolve(undefined)
		}
		signal.addEventListener('abort', stop, { once: true })
	})

const CLOCKED = new Set(['time', 'weekday'])
const optionsText = (rule: Rule) =>
	R.entries(optionsOfRule(rule))
		.map(([key, value]) => `${key}=${value}`)
		.join(' ')

/**
 * The rules a running session holds, per device: each judged at every reading it names, and held from `when` staying true for `for` until `until` (`stand`).
 * - Reads through `readings`, as the reader `rules`: only the names the rules read, of only the devices followed and those they name.
 * - A device that can't be read leaves its readings unknown, which starts and ends nothing; it is tried again, each wait twice the last, as a feed is.
 * - No rules, or no device followed: nothing is read and no timer runs.
 */
export const heldRules = ({
	rules = [],
	readings,
	log,
}: {
	rules?: readonly Rule[]
	readings: Pick<ReadingsHub, 'read'>
	log: Log
}) => {
	const values = new Map<string, Map<string, Value>>()
	const reads = new Map<string, { every: string; stop: AbortController }>()
	const standings = new Map<string, Standing[]>()
	const state: { timer?: ReturnType<typeof setTimeout>; closed?: true; apply: (device: string) => void } = {
		apply: R.doNothing(),
	}
	const clocked = rules.some(({ when, until = [] }) =>
		[when, until].flat().some((condition) => R.keys(condition).some((key) => CLOCKED.has(key))),
	)
	const read = (device: string, name: string) => readingOf(values.get(device) ?? new Map(), name).value

	const look = () => {
		clearTimeout(state.timer)
		const now = new Date()
		const nowMs = now.getTime()
		for (const [device, before] of standings) {
			const after = rules.map((rule, index) => {
				const when = judge(rule.when, { device, now, read })
				const until = rule.until && judge(rule.until, { device, now, read })
				const next = stand(rule, before[index] ?? {}, { when: when.verdict, until: until?.verdict, nowMs })
				if (next.since !== undefined && before[index]?.since === undefined)
					log(`rule ${index + 1} holds, ${optionsText(rule)}: ${formatTests(when)}`, { phone: device })
				if (next.since === undefined && before[index]?.since !== undefined)
					log(`rule ${index + 1} ended: ${formatTests(until ?? when)}`, { phone: device })
				return next
			})
			standings.set(device, after)
			if (after.some((next, index) => (next.since === undefined) !== (before[index]?.since === undefined)))
				state.apply(device)
		}
		const waits = standings
			.values()
			.flatMap((all) =>
				all.map(({ pending }, index) => (pending ?? Infinity) + (rules[index]?.for ?? 0) * 1000 - nowMs),
			)
			.toArray()
		// `time` and `weekday` change on the minute.
		const wait = Math.min(...waits, clocked && standings.size > 0 ? 60_000 - (nowMs % 60_000) : Infinity)
		if (Number.isFinite(wait)) state.timer = setTimeout(look, Math.max(wait, 0))
	}

	const readFrom = async (from: string, rates: Rates, signal: AbortSignal) => {
		let wait = RETRY_MS / 2
		const stopped = () => signal.aborted
		while (!signal.aborted)
			try {
				for await (const pass of readings.read(from, rates, { once: false, signal, who: 'rules' })) {
					wait = RETRY_MS / 2
					const known = values.get(from) ?? new Map<string, Value>()
					values.set(from, known)
					for (const { name, value } of pass) known.set(name, value)
					look()
				}
			} catch (error) {
				if (stopped()) return
				values.delete(from)
				look()
				wait = Math.min(wait * 2, RETRY_MAX_MS)
				log(
					`rules can't read its sensors, so they take its readings as unknown; trying again in ${wait / 1000} s: ${messageOf(error)}`,
					{ level: 'warning', phone: from },
				)
				await pause(wait, signal)
			}
	}

	return {
		/** The options of each rule that holds for `device`, in the file's order: a later one wins (`resolveOptions`). */
		of: (device: string) =>
			rules.filter((_, index) => standings.get(device)?.[index]?.since !== undefined).map(optionsOfRule),
		/** Each rule that holds, numbered as `hwio rules` numbers them, with its device, since when, and what it sets. */
		standing: () =>
			standings
				.entries()
				.flatMap(([device, all]) =>
					rules.map((rule, index) => {
						const since = all[index]?.since
						const held = { rule: index + 1, device, options: optionsOfRule(rule) }
						return since === undefined ? undefined : { ...held, since: new Date(since).toISOString() }
					}),
				)
				.filter(R.isDefined)
				.toArray(),
		/** Judges the rules for `devices` from now on, and no others; `apply` hears each device whose held rules change. */
		follow: (devices: readonly string[], apply: (device: string) => void) => {
			state.apply = apply
			if (rules.length === 0 || state.closed || R.isDeepEqual(standings.keys().toArray(), [...devices])) return
			for (const device of standings.keys()) if (!devices.includes(device)) standings.delete(device)
			for (const device of devices) if (!standings.has(device)) standings.set(device, [])
			const asked = new Map(
				ratesOf(rules, devices)
					.entries()
					.map(([from, rates]) => [from, { rates, every: formatRates(rates) }]),
			)
			for (const [from, { every, stop }] of reads)
				if (asked.get(from)?.every !== every) {
					stop.abort()
					reads.delete(from)
					if (!asked.has(from)) values.delete(from)
				}
			for (const [from, { rates, every }] of asked)
				if (!reads.has(from)) {
					const stop = new AbortController()
					reads.set(from, { every, stop })
					void readFrom(from, rates, stop.signal)
				}
			look()
		},
		close: () => {
			state.closed = true
			clearTimeout(state.timer)
			for (const { stop } of reads.values()) stop.abort()
			reads.clear()
			standings.clear()
		},
	}
}
export type HeldRules = ReturnType<typeof heldRules>
