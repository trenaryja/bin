import * as R from 'remeda'
import { z } from 'zod'
import { EVERY_OPTION, THERMAL_STATES } from './signals'
import { THERMAL } from './status'

const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'] as const
/** Words that have an order, so `<`, `>` and ranges can compare them; two words compare when one scale holds both. */
const SCALES: readonly (readonly string[])[] = [THERMAL_STATES, THERMAL, WEEKDAYS]
const CLOCK = /^(\d{1,2}):(\d{2})$/

/** What a reading holds; undefined where there is none. */
export type Value = number | boolean | string | undefined
/** Whether something holds; undefined is unknown: a reading is missing, or can't be compared. */
export type Verdict = boolean | undefined

/**
 * One test of a reading, as a rule's condition writes it beside the reading's name.
 * - `true`, `20`, `"fair"`: equal to it. `"<20"`, `"<=20"`, `">25"`, `">=serious"`: beside it.
 * - `"20..25"`, `"20.."`, `"..25"`: within it, ends included, as `--fps` writes a range; a floor past its ceiling wraps (`"22:00..06:00"`, `"fri..mon"`).
 * - `"!"` in front: not. Numbers, clock times (`HH:MM`) and words with an order (`thermal`'s words and a phone's own at `thermal.native`, weekdays) compare.
 */
export const Test = z.union([
	z.boolean(),
	z.number(),
	z.string().refine((text) => parseTest(text) !== undefined, {
		error:
			'a value (20, true, "fair"), a comparison ("<20", ">=serious"), a range ("20..25", "22:00..06:00"), or any of those after "!"',
	}),
])
export type Test = z.infer<typeof Test>

const COMPARE = {
	'<=': (at: number, limit: number) => at <= limit,
	'>=': (at: number, limit: number) => at >= limit,
	'<': (at: number, limit: number) => at < limit,
	'>': (at: number, limit: number) => at > limit,
}
const OPERAND = /^[^\s<>=!]+$/
const isEnd = (end: string) => end === '' || (OPERAND.test(end) && !end.includes('..'))

/** `text` as the test it writes; undefined when it writes none. */
const parseTest = (text: string) => {
	const not = text.startsWith('!')
	const rest = not ? text.slice(1) : text
	const operator = R.keys(COMPARE).find((known) => rest.startsWith(known))
	if (operator)
		return OPERAND.test(rest.slice(operator.length)) ? { not, operator, limit: rest.slice(operator.length) } : undefined
	const at = rest.indexOf('..')
	if (at === -1) return /^[^\s<>=!](?:.*\S)?$/.test(rest) ? { not, equals: rest } : undefined
	const [floor, ceiling] = [rest.slice(0, at), rest.slice(at + 2)]
	return (floor || ceiling) && isEnd(floor) && isEnd(ceiling) ? { not, floor, ceiling } : undefined
}

/** Where `value` sits: a number as itself, a clock time as its minutes; a word only beside another (`placed`). */
const placeOf = (value: string | number) => {
	if (typeof value === 'number') return value
	const clock = CLOCK.exec(value)
	if (clock) return Number(clock[1]) * 60 + Number(clock[2])
	return value === '' || Number.isNaN(Number(value)) ? undefined : Number(value)
}
/** `values` on one scale, in the order given: numbers and times by `placeOf`, words by the scale that holds them all; undefined when they share none. */
const placed = (values: readonly (string | number)[]) => {
	const places = values.map(placeOf)
	if (places.every(R.isDefined)) return places
	const scale = SCALES.find((words) => values.every((value) => words.includes(String(value))))
	return scale && values.map((value) => scale.indexOf(String(value)))
}

/** Whether `at` is within `floor` and `ceiling`, ends included, each open when empty; a floor past its ceiling wraps. */
const within = (value: string | number, floor: string, ceiling: string) => {
	const [at, ...ends] = placed([value, ...[floor, ceiling].filter(Boolean)]) ?? []
	if (at === undefined) return
	const [low, high] = [floor ? ends[0] : undefined, ceiling ? ends.at(-1) : undefined]
	const [above, below] = [low === undefined || at >= low, high === undefined || at <= high]
	return low !== undefined && high !== undefined && low > high ? above || below : above && below
}

const meets = (parsed: NonNullable<ReturnType<typeof parseTest>>, value: string | number | boolean): Verdict => {
	if (parsed.equals !== undefined) {
		const place = typeof value === 'boolean' ? undefined : placeOf(value)
		return String(value) === parsed.equals || (place !== undefined && place === placeOf(parsed.equals))
	}
	if (typeof value === 'boolean') return undefined
	if (parsed.operator === undefined) return within(value, parsed.floor, parsed.ceiling)
	const [at, limit] = placed([value, parsed.limit]) ?? []
	return at === undefined || limit === undefined ? undefined : COMPARE[parsed.operator](at, limit)
}

/** Whether `value` passes `test`; unknown with no value, or where the two can't be compared (`"<20"` of a word). */
export const passes = (test: Test, value: Value): Verdict => {
	if (value === undefined) return undefined
	if (typeof test !== 'string') return value === test
	const parsed = parseTest(test)
	const verdict = parsed && meets(parsed, value)
	return verdict === undefined ? undefined : verdict !== parsed?.not
}

/** Tests that must all pass, each by the name of what it reads: a reading of the rule's device (`battery`), or of another (`porch:light`). */
const Condition = z.record(z.string().regex(/^\S+$/), Test)
/** One condition, or several of which any will do. */
export const Conditions = z.union([Condition, z.array(Condition).min(1, { error: 'a list of at least one condition' })])
export type Conditions = z.infer<typeof Conditions>

/** When a rule's options hold: from `when` being true for `for` seconds, until `until` is true; with no `until`, until `when` is false. */
export const RuleTiming = {
	when: Conditions.meta({
		description:
			'what must be true, as { reading: test }: all of one object, any object of a list. A reading is the device\'s own by name (battery, light, thermal), another device\'s as "device:name", or time (HH:MM), weekday (sun…sat), device. A test is a value (false, 20, "fair"), a comparison ("<20", ">=serious"), a range with its ends ("20..25", "22:00..06:00"), or any after "!" for not. A reading that is missing is unknown: it never starts a rule and never ends one',
	}),
	for: z.number().nonnegative().optional().meta({ description: 'seconds `when` must stay true before the rule holds' }),
	until: Conditions.optional().meta({
		description: 'what ends the rule once it holds, written as `when`; without it the rule ends when `when` is false',
	}),
	every: z
		.string()
		.regex(EVERY_OPTION.pattern, { error: EVERY_OPTION.expected })
		.optional()
		.meta({
			description: `seconds between two readings of what the rule reads, as --every writes it: "5", or "5,light=0.5" for one apart (${EVERY_OPTION.default} when left out). A running \`hwio up\` reads only what its rules name`,
		}),
}
export type RuleTiming = { when: Conditions; for?: number; until?: Conditions; every?: string }

/** What a condition reads: `key` as the device it names (the rule's own when none) and the reading's name. Device names hold colons (ip:port), names of readings none. */
export const readOf = (key: string, device: string) => {
	const at = key.lastIndexOf(':')
	return at === -1 ? { device, name: key } : { device: key.slice(0, at), name: key.slice(at + 1) }
}

/** The readings that come from no device: the local time and weekday at `now`, and the rule's device itself. */
export const GIVEN = ['time', 'weekday', 'device'] as const
const given = (device: string, now: Date): Record<string, Value> => ({
	time: `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`,
	weekday: WEEKDAYS[now.getDay()],
	device,
})

/** The three-valued and: false if any is, else unknown if any is. `any` is its mirror. */
const all = (verdicts: readonly Verdict[]) =>
	verdicts.includes(false) ? false : verdicts.includes(undefined) ? undefined : true
const any = (verdicts: readonly Verdict[]) =>
	verdicts.includes(true) ? true : verdicts.includes(undefined) ? undefined : false

export type Judged = { verdict: Verdict; tests: { key: string; test: Test; value: Value; verdict: Verdict }[][] }
/** `conditions` judged for `device` at `now`, each reading from `read`: the verdict, and every test with the value it met, a list per condition. */
export const judge = (
	conditions: Conditions,
	{ device, now, read }: { device: string; now: Date; read: (device: string, name: string) => Value },
): Judged => {
	const own = given(device, now)
	const tests = (Array.isArray(conditions) ? conditions : [conditions]).map((condition) =>
		R.entries(condition).map(([key, test]) => {
			const from = readOf(key, device)
			const value = from.device === device && Object.hasOwn(own, key) ? own[key] : read(from.device, from.name)
			return { key, test, value, verdict: passes(test, value) }
		}),
	)
	return { verdict: any(tests.map((condition) => all(condition.map(({ verdict }) => verdict)))), tests }
}

/** Where a rule stands for one device: `pending` since `when` turned true (ms), or holding `since`. */
export type Standing = { pending?: number; since?: number }
/** `standing` one look later, at `nowMs`, by what `when` and `until` say now. Unknown neither starts a rule nor ends one. */
export const stand = (
	rule: Pick<RuleTiming, 'for' | 'until'>,
	standing: Standing,
	{ when, until, nowMs }: { when: Verdict; until: Verdict; nowMs: number },
): Standing => {
	if (standing.since !== undefined) return (rule.until ? until === true : when === false) ? {} : standing
	if (when !== true) return {}
	const pending = standing.pending ?? nowMs
	return nowMs - pending >= (rule.for ?? 0) * 1000 ? { since: nowMs } : { pending }
}

/** Each device `rules` read for `device`, with the names they read of it: what to ask of its sensors, and nothing more. */
export const readsOf = (rules: readonly RuleTiming[], device: string) => {
	const keys = rules.flatMap(({ when, until = [] }) => [when, until].flat().flatMap((condition) => R.keys(condition)))
	const reads = keys
		.map((key) => readOf(key, device))
		.filter((read) => read.device !== device || !R.isIncludedIn(read.name, GIVEN))
	return R.mapValues(
		R.groupBy(reads, (read) => read.device),
		(named) => R.unique(named.map(({ name }) => name)),
	)
}

const showValue = (value: Value) => (value === undefined ? 'no reading' : String(value))
const WORDS = new Map<Verdict, string>([
	[true, 'yes'],
	[false, 'no'],
	[undefined, 'unknown'],
])
/** Each test with the value it met; conditions of a list apart by `|`. */
export const formatTests = ({ tests }: Pick<Judged, 'tests'>) =>
	tests
		.map((condition) =>
			condition
				.map(
					({ key, test, value, verdict }) =>
						`${key} ${showValue(value)} ${verdict === true ? 'is' : verdict === false ? 'is not' : 'vs'} ${String(test)}`,
				)
				.join(', '),
		)
		.join(' | ')
/** `judged` as a line: the verdict, then its tests (`formatTests`). */
export const formatJudged = (judged: Judged) => `${WORDS.get(judged.verdict) ?? ''}: ${formatTests(judged)}`

/** The reading `name` asks for among a device's `readings` by name: the one of that name, else the only one it heads (`light`: `light.als`); where it heads several, `named` lists them and there is no value. */
export const readingOf = (readings: ReadonlyMap<string, Value>, name: string): { value?: Value; named?: string[] } => {
	if (readings.has(name)) return { value: readings.get(name) }
	const headed = readings
		.keys()
		.filter((known) => known.startsWith(`${name}.`))
		.toArray()
	return headed.length === 1 ? { value: readings.get(headed[0] ?? '') } : headed.length > 1 ? { named: headed } : {}
}
