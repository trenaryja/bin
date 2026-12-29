import { messageOf } from '@trenaryja/config'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import * as R from 'remeda'
import { z } from 'zod'
import {
	deviceOf,
	feedName,
	HEADLESS_CANVAS,
	isAudio,
	parseFeed,
	parseStreamOptions,
	PHONE_OPTIONS,
	PRESET_OPTIONS,
	UP_OPTIONS,
	type Feed,
	type PhoneOptions,
	type UpOption,
	type UpOptions,
} from './core'
import type { OptionShape } from './steer'

/** The options a preset sets: a phone's own bar `preset`, so one preset never names another. */
export type Preset = Partial<Pick<UpOptions, (typeof PRESET_OPTIONS)[number]>>

/** Each built-in preset: only knobs, one line of data, its rationale beside it. A `presets` entry of the same name replaces it whole. */
export const BUILT_IN_PRESETS: Record<string, Preset> = {
	// A viewer sees smoothness first: a 30 fps floor under OBS's rate, and the highest rate that holds when it must lower.
	streamer: { prefer: 'quality', fps: '30..' },
	// Always on, rarely watched: at most 15 fps and 2 Mbit/s keep heat, battery and Wi-Fi low.
	security: { prefer: 'durable', fps: '..15', bitrate: '..2M' },
	// Few frames, each the sharpest: the largest size at up to 15 fps, the lowest rate phones offered (rates=60,30,15).
	timelapse: { prefer: 'quality', size: 'max', fps: '..15' },
	// Lenses side by side stay in step; no rate ceiling, since each phone learns the rate its lenses hold together (the Pixel 5a's pair fell from 60 to ~30, the 4 XL's held two 4K30, measured).
	multicam: { prefer: 'sync' },
}

const DEFAULTS: UpOptions = R.mapValues(UP_OPTIONS, ({ default: value }) => value)

/** One option's value as the file spells it: the string its flag takes, one of its `choices` where closed, else matching its `pattern`; the one check flags and config values both pass. */
const optionValue = (name: UpOption) => {
	const option: OptionShape = UP_OPTIONS[name]
	const meta = { description: option.help, default: option.default }
	if (option.choices) return z.enum(option.choices).meta(meta)
	if (option.pattern) return z.string().regex(option.pattern, { error: option.expected }).meta(meta)
	return z.string().min(1, { error: 'a non-empty value' }).meta(meta)
}

const optional = (_: unknown, name: UpOption) => optionValue(name).optional()

/** Every `hwio up` option, each optional and checked as above: the flags typed, and the config file's top level. */
const Options = z.strictObject(R.mapValues(UP_OPTIONS, optional))

/** What a bad value should have been, for an issue of `optionValue`'s kinds. */
const expects = (issue: z.core.$ZodIssue) =>
	issue.code === 'invalid_value' ? `one of ${issue.values.map(String).join(', ')}` : issue.message

/** The flags typed, checked the way the config file's values are; throws `bad --<flag> "<value>": expected …`, one line per bad flag. */
export const checkFlags = (flags: Partial<UpOptions>): Partial<UpOptions> => {
	const checked = Options.safeParse(flags)
	if (checked.success) return checked.data
	const describe = (issue: z.core.$ZodIssue) => {
		const name = String(issue.path[0])
		const value = Object.entries(flags).find(([key]) => key === name)?.[1] ?? ''
		return `bad --${name} "${value}": expected ${expects(issue)}`
	}
	throw new Error(checked.error.issues.map(describe).join('\n'))
}

/** Why `spec` can't be a failover feed, if it can't: a picture feed as the file spells it, `<phone>:<stream>`; audio has no tile to cover. */
const feedFault = (spec: string) => {
	try {
		return isAudio(parseFeed(spec).stream) ? `"${spec}" is audio: failover covers a picture's tile` : undefined
	} catch (error) {
		return messageOf(error)
	}
}

const nameOf = (spec: string) => feedName(parseFeed(spec))

/** Each tile's backups in order, no tile its own backup: what `hwio up` shows while the tile's feed isn't live. */
const Failover = z
	.record(z.string(), z.array(z.string()).min(1, { error: 'at least one backup feed' }))
	.superRefine((chains, context) => {
		for (const [tile, backups] of Object.entries(chains)) {
			const faults = [tile, ...backups].map(feedFault)
			for (const [index, message] of faults.entries())
				if (message) context.addIssue({ code: 'custom', path: index === 0 ? [tile] : [tile, index - 1], message })
			if (faults.every((fault) => !fault) && backups.some((backup) => nameOf(backup) === nameOf(tile)))
				context.addIssue({ code: 'custom', path: [tile], message: `"${tile}" is its own backup: name another feed` })
		}
		const tiles = new Set(
			Object.keys(chains)
				.filter((tile) => !feedFault(tile))
				.map(nameOf),
		)
		for (const [tile, backups] of Object.entries(chains))
			for (const [index, backup] of backups.entries())
				if (!feedFault(backup) && !feedFault(tile) && nameOf(backup) !== nameOf(tile) && tiles.has(nameOf(backup)))
					context.addIssue({
						code: 'custom',
						path: [tile, index],
						message: `backup "${backup}" has its own failover chain, which is never followed: list its backups under "${tile}" instead, or drop its chain`,
					})
	})
	.meta({
		description:
			'opt-in: `<phone>:<stream>` -> backups, first live one in order. While that feed is not live its tile shows the first live backup, labeled `failover: <backup>`, and the feed returns once live again. A backup off the wall starts only while needed. A backup cannot have a chain of its own: list its backups under the tile instead.',
	})

/**
 * `~/.config/hwio/config.json`: every `hwio up` option at the top level, and the ones the phone server takes per phone.
 * - `phones` keys are the phone as feeds name it (`desk-phone`, a serial, ip:port).
 * - `$schema` points an editor at `hwio config --schema`'s output.
 */
export const ConfigFile = z.strictObject({
	$schema: z.string().optional(),
	...Options.shape,
	failover: Failover.optional(),
	phones: z
		.record(z.string(), z.strictObject(R.mapValues(R.pick(UP_OPTIONS, PHONE_OPTIONS), optional)))
		.optional()
		.meta({ description: `per phone, by the name feeds give it: its own ${PHONE_OPTIONS.join(', ')}` }),
	presets: z
		.record(z.string(), z.strictObject(R.pick(Options.shape, PRESET_OPTIONS)))
		.optional()
		.meta({
			description: `named bundles of ${PRESET_OPTIONS.join(', ')}; \`preset\` takes one by name, over the built-ins ${R.keys(BUILT_IN_PRESETS).join(', ')} (a name here replaces the built-in)`,
		}),
})
export type ConfigFile = z.infer<typeof ConfigFile>

/** Where the config file is: `$HWIO_CONFIG`, else (unset or empty) `~/.config/hwio/config.json`. */
export const configPath = (env: Record<string, string | undefined> = process.env) =>
	env.HWIO_CONFIG || join(homedir(), '.config/hwio/config.json')

const keyPath = (path: readonly PropertyKey[]) => path.map(String).join('.')

/** The keys an object at `path` takes: the top level's, or a phone entry's. */
const keysAt = (path: readonly PropertyKey[]) =>
	path.length === 0 ? R.keys(ConfigFile.shape) : path[0] === 'presets' ? PRESET_OPTIONS : PHONE_OPTIONS

/** What belongs where zod found the wrong type: a cause the user can act on, not zod's type name. */
const expectedAt = (path: readonly PropertyKey[], expected: string) => {
	if (path.length === 0) return 'the file: expected an object of option -> value'
	const at = `"${keyPath(path)}"`
	if (path[0] === 'failover') {
		if (path.length === 1) return `${at}: expected an object of tile feed -> its backup feeds`
		if (path.length === 2) return `${at}: expected a list of backup feeds, each \`<phone>:<stream>\``
		return `${at}: expected a string, a feed as \`<phone>:<stream>\``
	}
	if (path[0] === '$schema') return `${at}: expected a string, the URL or path of the schema`
	if (expected === 'string') return `${at}: expected a string, as the flag takes it (e.g. "30", not 30)`
	if (path.length === 1 && path[0] === 'phones') return `${at}: expected an object of phone name -> options`
	if (path.length === 1 && path[0] === 'presets') return `${at}: expected an object of preset name -> options`
	if (path.length === 2) return `${at}: expected an object of option -> value (${keysAt(path).join(', ')})`
	return `${at}: expected ${/^[aeiou]/.test(expected) ? 'an' : 'a'} ${expected}`
}

/** The value of `json` at `path`, as the file spells it, for a refusal to quote. */
const quotedAt = (json: unknown, path: readonly PropertyKey[]) =>
	JSON.stringify(path.reduce((node: unknown, key) => (R.isObjectType(node) ? Reflect.get(node, key) : undefined), json))

const describeIssue = (json: unknown) => (issue: z.core.$ZodIssue) => {
	const at = keyPath(issue.path)
	if (issue.code === 'unrecognized_keys')
		return issue.keys
			.map((key) => `unknown key "${keyPath([...issue.path, key])}": expected one of ${keysAt(issue.path).join(', ')}`)
			.join('\n')
	if (issue.code === 'invalid_type') return expectedAt(issue.path, issue.expected)
	if (issue.code === 'custom') return `"${at}": ${issue.message}`
	return `"${at}": expected ${expects(issue)} (got ${quotedAt(json, issue.path)})`
}

/** The config file at `path`, checked; a missing file is no settings. Anything else unreadable or off the schema throws, naming the file, each bad key and the repair. */
export const loadConfig = (path: string): ConfigFile => {
	const repair = `fix it in ${path}, or move it aside to run on defaults (\`hwio config --schema\` gives editors its schema)`
	let text: string
	try {
		text = readFileSync(path, 'utf8')
	} catch (error) {
		if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return {}
		throw new Error(`can't read config ${path}: ${messageOf(error)} — ${repair}`, { cause: error })
	}
	let json: unknown
	try {
		json = JSON.parse(text)
	} catch (error) {
		throw new Error(`bad config ${path}: not JSON (${messageOf(error)}) — ${repair}`, { cause: error })
	}
	const checked = ConfigFile.safeParse(json)
	if (!checked.success)
		throw new Error(`bad config ${path}:\n${checked.error.issues.map(describeIssue(json)).join('\n')}\n${repair}`)
	const phones = [undefined, ...R.keys(checked.data.phones ?? {})]
	for (const phone of phones)
		try {
			parseStreamOptions(resolveOptions(checked.data, {}, phone), HEADLESS_CANVAS)
		} catch (error) {
			const where = phone === undefined ? 'the file' : `phone ${phone}`
			throw new Error(`bad config ${path}: ${where}: ${messageOf(error)}\n${repair}`, { cause: error })
		}
	return { ...checked.data, ...(checked.data.phones && { phones: R.mapKeys(checked.data.phones, deviceOf) }) }
}

/** Every preset by name: the built-ins, each replaced whole by the file's of the same name. */
const presetsOf = (config: ConfigFile): Record<string, Preset> => ({ ...BUILT_IN_PRESETS, ...config.presets })

/** `name`'s values; a name nothing defines throws, naming the presets there are. `none` and no name are no preset. */
const presetValues = (config: ConfigFile, name: string | undefined): Preset => {
	if (name === undefined || name === 'none') return {}
	const found = presetsOf(config)[name]
	if (!found)
		throw new Error(
			`unknown preset "${name}": expected one of ${R.keys(presetsOf(config)).join(', ')} (define it under "presets" in the config file)`,
		)
	return found
}

/** The options a session runs with, or `phone` when named, each from the first of these that has it: the flags typed (`flags` holds only those), the preset they name, the phone's entry, the preset it names, the file's top level, the preset it names, `UP_OPTIONS`' default. */
export const resolveOptions = (config: ConfigFile, flags: Partial<UpOptions>, phone?: string): UpOptions => {
	const top = R.omit(config, ['$schema', 'failover', 'phones', 'presets'])
	const own = phone === undefined ? undefined : config.phones?.[phone]
	return {
		...DEFAULTS,
		...presetValues(config, top.preset),
		...top,
		...presetValues(config, own?.preset),
		...own,
		...presetValues(config, flags.preset),
		...flags,
	}
}

/** The file's `failover` as feeds: each tile's feed name -> its backups in order. */
export const failoverChains = (config: ConfigFile): Map<string, Feed[]> =>
	new Map(
		Object.entries(config.failover ?? {}).map(([tile, backups]) => [feedName(parseFeed(tile)), backups.map(parseFeed)]),
	)

/** What `hwio config` prints: the file, the session-wide options, and each phone's server options (`phones`, else every phone the file names). */
export const configReport = ({
	path,
	config,
	flags,
	phones = R.keys(config.phones ?? {}),
}: {
	path: string
	config: ConfigFile
	flags: Partial<UpOptions>
	phones?: readonly string[]
}) => {
	const resolved = (phone?: string) => {
		const options = resolveOptions(config, flags, phone)
		try {
			parseStreamOptions(options, HEADLESS_CANVAS)
		} catch (error) {
			throw new Error(`${phone === undefined ? 'every phone' : `phone ${phone}`}: ${messageOf(error)}`, {
				cause: error,
			})
		}
		return options
	}
	return {
		path,
		options: resolved(),
		phones: Object.fromEntries(
			phones.map((phone): [string, PhoneOptions] => [phone, R.pick(resolved(phone), PHONE_OPTIONS)]),
		),
	}
}
export type ConfigReport = ReturnType<typeof configReport>

const pairs = (values: Record<string, string>) =>
	R.entries(values)
		.map(([key, value]) => `${key}=${value}`)
		.join(' ')

/** `path` with `~` for `home` when it lies inside it; a path that only shares `home`'s text (`/a/bx` for `/a/b`) stays whole. */
const tildePath = (path: string, home: string) => {
	const prefix = home.endsWith(sep) ? home : home + sep
	return path.startsWith(prefix) ? join('~', path.slice(prefix.length)) : path
}

/** `hwio config`'s text: the file (under `home` as `~/…`), then one line of options for every phone and one per phone named. */
export const formatConfig = ({ path, options: all, phones }: ConfigReport, home = homedir()) => {
	const width = Math.max('every phone'.length, ...R.keys(phones).map((phone) => phone.length))
	return [
		tildePath(path, home),
		`${'every phone'.padEnd(width)}  ${pairs(all)}`,
		...R.entries(phones).map(([phone, values]) => `${phone.padEnd(width)}  ${pairs(values)}`),
	].join('\n')
}

/** The config file's JSON Schema, for editor completion: point the file's `$schema` at it. */
export const configSchema = () => z.toJSONSchema(ConfigFile)
