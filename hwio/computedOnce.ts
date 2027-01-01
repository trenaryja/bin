import * as R from 'remeda'
import type { ReadingsHub } from './readingsHub'
import { asksAny, rateOf, type Rates, type Reading, type ReadingsArgs, thinner, uniteRates } from './signals'

type Plan = {
	signals: readonly string[]
	/** Those whose missing readings are worth telling. */
	named: ReadonlySet<string>
	own: Rates
	cross: ReadonlyMap<string, Rates>
}

export const newestOf = (readings: readonly Reading[]) => R.firstBy(readings, [({ at }) => at, 'desc'])

/** One device's signals in a `once` read, worked out one at a time. */
type Work = {
	store: (from: string, pass: readonly Reading[]) => void
	/** What is stored of its own device. */
	held: () => readonly Reading[]
	/** The signals `name` is worked out after, each with its device: its own, and of those `signalsOf` each other. */
	after: (name: string, signalsOf: (from: string) => readonly string[]) => readonly (readonly [string, string])[]
	settle: (name: string, dated: Reading) => Reading | undefined
}

type Once<P extends Plan> = {
	device: string
	rates: Rates
	planOf: (device: string, rates: Rates) => P
	computing: (device: string, plan: P) => Work
	/** A device's own read, its signals not worked out. */
	open: (
		device: string,
		asked: Pick<ReadingsArgs, 'rates' | 'once'>,
		signal: AbortSignal,
	) => AsyncIterable<readonly Reading[]>
	/** What a run under way holds of all `rates` asks (`ReadingsHub.latest`). */
	latest: ReadingsHub['latest']
	physical: (pass: readonly Reading[]) => Reading[]
	unread: (asker: string, from: string, error: unknown) => void
	signal: AbortSignal
}

/** What `asker` takes of `from`: `served` where a run under way already holds it. */
type Edge = { asker: string; from: string; asked: Rates; served?: readonly Reading[] }

const keyOf = (asker: string, from: string) => JSON.stringify([asker, from])

/** Every device the read takes, each with all that is asked of it between its askers, replanned until no ask adds to another. */
const spread = <P extends Plan>({ device, rates, planOf, latest, unread }: Once<P>) => {
	const need = new Map([[device, rates]])
	const plans = new Map<string, P>()
	const edges = new Map<string, Edge>()
	const refused = new Map<string, Parameters<Once<P>['unread']>>()
	const queue = [device]
	const take = (asker: string, from: string, asked: Rates) => {
		const served = latest(from, asked)
		edges.set(keyOf(asker, from), { asker, from, asked, served })
		if (served) return
		const had = need.get(from)
		const all = had ? uniteRates([had, asked]) : asked
		if (had && R.isDeepEqual(uniteRates([had]), all)) return
		need.set(from, all)
		queue.push(from)
	}
	for (const at of queue) {
		const plan = planOf(at, need.get(at) ?? rates)
		// What others ask back of the read device names nothing its reader did.
		const named = at === device ? plans.get(at)?.named : undefined
		plans.set(at, named ? { ...plan, named } : plan)
		for (const [from, asked] of plan.cross)
			try {
				take(at, from, asked)
			} catch (error) {
				refused.set(keyOf(at, from), [at, from, error])
			}
	}
	for (const failure of refused.values()) unread(...failure)
	return { need, plans, edges }
}

/** Each device of `need` read once; one but the first that fails is told to each that asks it, and left out. */
const readAll = async <P extends Plan>(
	{ device, open, physical, unread, signal }: Once<P>,
	{ need, plans, edges }: ReturnType<typeof spread<P>>,
) => {
	const read = new Map<string, Reading[]>()
	await Promise.all(
		Array.from(need, async ([at, asked]) => {
			const plan = plans.get(at)
			const works = plan !== undefined && plan.signals.length > 0
			const wanted = works ? plan.own : asked
			if (!asksAny(wanted)) return void read.set(at, [])
			try {
				const pass = (await Array.fromAsync(open(at, { rates: wanted, once: true }, signal))).flat()
				read.set(at, works ? physical(pass) : pass)
			} catch (error) {
				if (at === device) throw error
				for (const { asker, from, served } of edges.values()) if (from === at && !served) unread(asker, at, error)
			}
		}),
	)
	return read
}

/**
 * One pass of `device` with its signals, each device they reach opened once however they chain: what each asks of another is read together, then every signal is worked out after those it reads, whichever device's.
 * - What a run under way holds is taken from it, its signals as that run worked them out.
 */
export const readOnce = async <P extends Plan>(once: Once<P>) => {
	const { device, computing } = once
	const spreading = spread(once)
	const { plans, edges } = spreading
	const read = await readAll(once, spreading)
	const works = new Map<string, Work>()
	for (const [at, plan] of plans)
		if (read.has(at)) {
			const work = computing(at, plan)
			work.store(at, read.get(at) ?? [])
			works.set(at, work)
		}
	const give = ({ asker, from, asked, served }: Edge) => {
		const pass = served ?? works.get(from)?.held()
		if (pass) works.get(asker)?.store(from, served ?? thinner(asked)(pass))
	}
	const inbound = Map.groupBy(edges.values(), ({ asker }) => asker)
	for (const edge of edges.values()) give(edge)
	const settled = new Map<string, Reading | undefined>()
	// Every signal is dated alike, from all that was read: its own device can hold nothing yet when it is worked out.
	const newest = newestOf([...read.values(), ...Array.from(edges.values(), ({ served }) => served ?? [])].flat())
	const settle = (at: string, name: string) => {
		const key = keyOf(at, name)
		const work = works.get(at)
		if (!work || !newest || settled.has(key)) return
		// Held before what it reads is: two devices' whole readings can ask for each other.
		settled.set(key, undefined)
		const signalsOf = (from: string) => {
			const edge = edges.get(keyOf(at, from))
			if (!edge || edge.served) return []
			const rate = rateOf(edge.asked)
			return plans.get(from)?.signals.filter((signal) => rate(signal) !== undefined) ?? []
		}
		const before = work.after(name, signalsOf)
		for (const [from, next] of before) settle(from, next)
		// Only another device's signals are new since every edge was first given.
		for (const edge of inbound.get(at) ?? []) if (before.some(([from]) => from === edge.from)) give(edge)
		settled.set(key, work.settle(name, newest))
	}
	for (const [at, plan] of plans) for (const name of plan.signals) settle(at, name)
	const own = plans.get(device)?.signals.flatMap((name) => settled.get(keyOf(device, name)) ?? []) ?? []
	return [...(read.get(device) ?? []), ...own]
}
