import { Environment } from '@marcbachmann/cel-js'
import { messageOf } from '@trenaryja/config'
import * as R from 'remeda'

/**
 * What a formula reads, so its device is asked for that and no more: the reading `name` and what it heads, or `all`, of its own device, of `device`, or of `every` device.
 * - Neither `name` nor `all`: only that the device is known. `previous`: read of the pass before.
 */
export type Read = { device?: string; every?: true; name?: string; all?: true; previous?: true }

/** What a formula gives: a `value`; `unknown` why, where a reading it names is missing; `fault` why, where it can't be worked out at all. */
export type Outcome = { value: number | boolean | string } | { unknown: string } | { fault: string }

/** The names a formula is given that are no reading: the time, the seconds since it was last worked out, and its device's name. */
const GIVEN = new Set(['now', 'elapsed', 'device'])
/** CEL's macros whose first argument names each element in turn. */
const MACROS = new Set(['all', 'exists', 'exists_one', 'filter', 'map'])

type Node = { op: string; args: unknown }
const isNode = (value: unknown): value is Node =>
	R.isObjectType(value) && 'op' in value && typeof value.op === 'string' && 'args' in value
const isPair = (args: unknown): args is [unknown, unknown] => Array.isArray(args) && args.length === 2

type Chain = { root: string; path: (string | undefined)[]; keys: Node[] }
/** `node` as the names it selects one under another from a variable (`a.b["c"]`); a key that isn't written out is undefined, and kept in `keys`. */
const chainOf = (node: Node): Chain | undefined => {
	if (node.op === 'id') return typeof node.args === 'string' ? { root: node.args, path: [], keys: [] } : undefined
	if ((node.op !== '.' && node.op !== '[]') || !isPair(node.args)) return
	const [inner, key] = node.args
	const chain = isNode(inner) ? chainOf(inner) : undefined
	if (!chain) return
	const written = isNode(key) && key.op === 'value' ? key.args : key
	const name = typeof written === 'string' ? written : undefined
	return {
		...chain,
		path: [...chain.path, name],
		keys: name === undefined && isNode(key) ? [...chain.keys, key] : chain.keys,
	}
}

/** What selecting `path` under the variable `root` reads; undefined where it reads nothing. */
const readOf = (root: string | undefined, path: readonly (string | undefined)[]): Read | undefined => {
	const [first, ...rest] = path
	if (root === undefined) return { all: true }
	if (GIVEN.has(root)) return
	if (root === 'previous') {
		const read = path.length > 0 && readOf(first, rest)
		return read ? { ...read, previous: true } : undefined
	}
	if (root === 'reading') return first === undefined ? { all: true } : { name: first }
	if (root !== 'devices') return { name: [root, ...R.takeWhile(path, R.isDefined)].join('.') }
	if (path.length === 0) return { every: true }
	const inner = rest.length > 0 ? readOf(rest[0], rest.slice(1)) : { all: true as const }
	return { ...R.pick(inner ?? {}, ['name', 'all']), ...(first === undefined ? { every: true } : { device: first }) }
}

const readsOf = (node: unknown, bound: ReadonlySet<string>): Read[] => {
	if (Array.isArray(node)) return node.flatMap((inner) => readsOf(inner, bound))
	if (!isNode(node)) return []
	if (node.op === 'in' && isPair(node.args)) {
		const [key, held] = node.args
		const within = isNode(held) ? chainOf(held) : undefined
		if (within && isNode(key) && typeof key.args === 'string') return readsOf({ op: '[]', args: [held, key] }, bound)
	}
	const chain = chainOf(node)
	if (chain) {
		const read = bound.has(chain.root) ? undefined : readOf(chain.root, chain.path)
		return [...(read ? [read] : []), ...readsOf(chain.keys, bound)]
	}
	const args: readonly unknown[] = Array.isArray(node.args) ? node.args : []
	const [name, receiver, given] = args
	const each = Array.isArray(given) && isNode(given[0]) && given[0].op === 'id' ? given[0].args : undefined
	if (node.op === 'rcall' && MACROS.has(String(name)) && Array.isArray(given) && typeof each === 'string')
		return [...readsOf(receiver, bound), ...readsOf(given.slice(1), new Set([...bound, each]))]
	return readsOf(node.args, bound)
}

const ARITHMETIC = {
	'+': (a: number, b: number) => a + b,
	'-': (a: number, b: number) => a - b,
	'*': (a: number, b: number) => a * b,
	'/': (a: number, b: number) => a / b,
	'%': (a: number, b: number) => a % b,
}
const most = (better: (a: number, b: number) => boolean) => (values: readonly unknown[]) => {
	if (values.length === 0) throw new Error('the largest or smallest of nothing')
	return values.map(Number).reduce((best, value) => (better(value, best) ? value : best))
}
const [largest, smallest] = [most((a, b) => a > b), most((a, b) => a < b)]

/**
 * CEL as formulas speak it, the language whole, with what readings need beside:
 * - Readings are all fractions, so a fraction and a whole number written in place add, subtract, multiply and divide (`battery + 1`); CEL alone refuses the pair.
 * - `max` and `min`, of a list or of two; a list may mix whole numbers and fractions.
 */
const environment = () => {
	const env = new Environment({ unlistedVariablesAreDyn: true, homogeneousAggregateLiterals: false })
	for (const [sign, work] of R.entries(ARITHMETIC)) {
		env.registerOperator(`double ${sign} int`, (a: number, b: bigint) => work(a, Number(b)))
		env.registerOperator(`int ${sign} double`, (a: bigint, b: number) => work(Number(a), b))
	}
	return env
		.registerFunction('max(list<dyn>): dyn', largest)
		.registerFunction('min(list<dyn>): dyn', smallest)
		.registerFunction('max(dyn, dyn): dyn', (a: unknown, b: unknown) => largest([a, b]))
		.registerFunction('min(dyn, dyn): dyn', (a: unknown, b: unknown) => smallest([a, b]))
}

const MISSING = /^(?:No such key|Unknown variable)/
const firstLine = (error: unknown) => messageOf(error).split('\n', 1)[0] ?? ''

const parseIn = (env: Environment, source: string) => {
	try {
		return env.parse(source)
	} catch (error) {
		throw new Error(`not CEL: ${firstLine(error)}`, { cause: error })
	}
}

/**
 * `source`, a CEL expression over readings, ready to work out: what it `reads`, and its outcome from the readings given.
 * - A reading is a variable by its name, what it heads a map (`temperature.cpu`, `temperature["pmu-tdev4"]`); `reading["battery.voltage"]` takes one by its whole name, for where a name is also a reading (`battery`).
 * - `devices["porch"].light` is another device's; `devices` holds each by name, so CEL's macros count across them.
 * - `previous` holds what the formula was given the pass before, and its own value then; `elapsed` the seconds since; `now` the time.
 * Throws where `source` isn't CEL, saying where.
 */
export const formula = (source: string, env = environment()) => {
	const work = parseIn(env, source)
	return {
		reads: R.uniqueWith(readsOf(work.ast, new Set()), R.isDeepEqual),
		evaluate: (context: Record<string, unknown>): Outcome => {
			try {
				const value: unknown = work(context)
				if (typeof value === 'bigint') return { value: Number(value) }
				if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') return { value }
				return { fault: 'gives a list, a map or a time: a signal is a number, a word, or true or false' }
			} catch (error) {
				const why = firstLine(error)
				return MISSING.test(why) ? { unknown: why } : { fault: why }
			}
		},
	}
}
export type Formula = ReturnType<typeof formula>
