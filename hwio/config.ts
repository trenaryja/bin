import { messageOf } from '@trenaryja/config'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, sep } from 'node:path'
import * as R from 'remeda'
import { z } from 'zod'
import { Signals } from './computed'
import { COMPUTER } from './computerName'
import { CONTROLS, parseSettings, type ControlName } from './controls'
import {
	AUTO,
	deviceOf,
	feedName,
	isAudio,
	parseFeed,
	parseStreamOptions,
	PHONE_OPTIONS,
	PRESET_OPTIONS,
	UP_OPTIONS,
	type Feed,
	type IsPhone,
	type PhoneOptions,
	type UpOption,
	type UpOptions,
} from './core'
import { RuleTiming } from './rules'
import type { OptionShape } from './steer'

/** The options a preset sets: a device's own bar `preset`, so one preset never names another. */
export type Preset = Partial<Pick<UpOptions, (typeof PRESET_OPTIONS)[number]>>

/** Each built-in preset: only knobs, one line of data, its rationale beside it. A `presets` entry of the same name replaces it whole. */
export const BUILT_IN_PRESETS: Record<string, Preset> = {
	// A viewer sees smoothness first: a 30 fps floor, and the highest rate that holds when it must lower.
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

/** One camera setting's value as a rule spells it: what `hwio set` takes after `=`, checked by the same parser. */
const controlValue = (name: ControlName) =>
	z
		.string()
		.superRefine((value, context) => {
			try {
				parseSettings([`${name}=${value}`])
			} catch (error) {
				context.addIssue({ code: 'custom', message: messageOf(error) })
			}
		})
		.meta({ description: CONTROLS[name].help })

/** Every camera setting a rule can hold, by name. */
const CONTROL_NAMES = R.keys(CONTROLS)
const ruleControls = R.mapValues(CONTROLS, (_, name) => controlValue(name).optional())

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

/** Each feed's backups in order, none its own: what its readers get while it isn't live. */
const Failover = z.record(z.string(), z.array(z.string()).min(1, { error: 'at least one backup feed' })).meta({
	description:
		'opt-in: `<device>:<stream>` -> backups, first live one in order. While that feed is not live its readers get the first live backup, and the feed returns once live again. A backup nothing else wants streams only while needed. A backup cannot have a chain of its own: list its backups under the feed instead.',
})

/** What is wrong with a failover's feeds, each at its key: a picture feed as the file spells it, `<device>:<stream>`; a sound has no backup. */
const failoverFaults = (chains: z.infer<typeof Failover>, isPhone: IsPhone) => {
	const nameOf = (spec: string) => feedName(parseFeed(spec, isPhone))
	const feedFault = (spec: string) => {
		try {
			return isAudio(parseFeed(spec, isPhone).stream) ? `"${spec}" is audio: failover covers pictures` : undefined
		} catch (error) {
			return messageOf(error)
		}
	}
	const sound = Object.entries(chains).filter(([feed, backups]) => ![feed, ...backups].some(feedFault))
	const chained = new Set(sound.map(([feed]) => nameOf(feed)))
	return [
		...Object.entries(chains).flatMap(([feed, backups]) => [
			{ path: [feed], message: feedFault(feed) },
			...backups.map((backup, index) => ({ path: [feed, index], message: feedFault(backup) })),
		]),
		...sound.flatMap(([feed, backups]) =>
			backups.map((backup, index) =>
				nameOf(backup) === nameOf(feed)
					? { path: [feed], message: `"${feed}" is its own backup: name another feed` }
					: {
							path: [feed, index],
							message: chained.has(nameOf(backup))
								? `backup "${backup}" has its own failover chain, which is never followed: list its backups under "${feed}" instead, or drop its chain`
								: undefined,
						},
			),
		),
	]
}

/** The options a device can have of its own, and `command`, which makes it another computer. */
const DEVICE_KEYS = [...PHONE_OPTIONS, 'command'] as const

/**
 * `~/.config/hwio/config.json`: every `hwio up` option at the top level, and the ones each device can have of its own.
 * - `devices` keys are the device as feeds name it (`desk-phone`, a serial, ip:port).
 * - `$schema` points an editor at `hwio config --schema`'s output.
 */
export const ConfigFile = z
	.strictObject({
		$schema: z.string().optional(),
		...Options.shape,
		failover: Failover.optional(),
		devices: z
			.record(
				z.string(),
				z.strictObject({
					...R.mapValues(R.pick(UP_OPTIONS, PHONE_OPTIONS), optional),
					command: z.string().regex(/\S/, { error: 'a command, e.g. "ssh studio-mac hwio"' }).optional().meta({
						description:
							'what runs hwio on that computer, for its cameras, mics and screens here: its words, no shell between (`ssh studio-mac hwio`). Ignored on the computer of that name, so every computer can share one file',
					}),
				}),
			)
			.optional()
			.meta({ description: `per device, by the name feeds give it: its own ${DEVICE_KEYS.join(', ')}` }),
		presets: z
			.record(z.string(), z.strictObject(R.pick(Options.shape, PRESET_OPTIONS)))
			.optional()
			.meta({
				description: `named bundles of ${PRESET_OPTIONS.join(', ')}; \`preset\` takes one by name, over the built-ins ${R.keys(BUILT_IN_PRESETS).join(', ')} (a name here replaces the built-in)`,
			}),
		signals: Signals.optional(),
		rules: z
			.array(
				z.strictObject({
					...RuleTiming,
					...R.mapValues(R.pick(UP_OPTIONS, PHONE_OPTIONS), optional),
					...ruleControls,
				}),
			)
			.optional()
			.meta({
				description: `options and camera settings that hold while a condition on readings is true, per device: \`when\`, \`for\`, \`until\`, then any of ${PHONE_OPTIONS.join(', ')}, and any camera setting as \`hwio set\` spells it (${CONTROL_NAMES.join(', ')}). Where several hold, a later rule wins, one by one. A held camera setting sets every camera of the device, over \`hwio set\`; when no rule holds it, each goes back to what \`hwio set\` last asked, else its reset. \`hwio rules\` says which are true now, and why`,
			}),
	})
	.superRefine((config, context) => {
		for (const { path, message } of failoverFaults(config.failover ?? {}, isPhoneIn(config)))
			if (message) context.addIssue({ code: 'custom', path: ['failover', ...path], message })
	})
export type ConfigFile = z.infer<typeof ConfigFile>

/** The computers hwio knows by name: this one, and each device the file gives a `command`. */
export const computersIn = ({ devices = {} }: Pick<ConfigFile, 'devices'>) =>
	R.unique([COMPUTER, ...R.keys(devices).filter((name) => devices[name]?.command)])
/** Every other device is a phone. */
export const isPhoneIn = (config: Pick<ConfigFile, 'devices'>): IsPhone => {
	const computers = new Set(computersIn(config))
	return (device) => !computers.has(device)
}

/** Where the config file is: `$HWIO_CONFIG`, else (unset or empty) `~/.config/hwio/config.json`. */
export const configPath = (env: Record<string, string | undefined> = process.env) =>
	env.HWIO_CONFIG || join(homedir(), '.config/hwio/config.json')

const keyPath = (path: readonly PropertyKey[]) => path.map(String).join('.')

/** The keys an object at `path` takes: the top level's, or a device entry's. */
const keysAt = (path: readonly PropertyKey[]) =>
	path.length === 0
		? R.keys(ConfigFile.shape)
		: path[0] === 'presets'
			? PRESET_OPTIONS
			: path[0] === 'rules'
				? [...R.keys(RuleTiming), ...PHONE_OPTIONS, ...CONTROL_NAMES]
				: DEVICE_KEYS

/** What belongs where zod found the wrong type: a cause the user can act on, not zod's type name. */
const expectedAt = (path: readonly PropertyKey[], expected: string) => {
	if (path.length === 0) return 'the file: expected an object of option -> value'
	const at = `"${keyPath(path)}"`
	if (path[0] === 'failover') {
		if (path.length === 1) return `${at}: expected an object of feed -> its backup feeds`
		if (path.length === 2) return `${at}: expected a list of backup feeds, each \`<device>:<stream>\``
		return `${at}: expected a string, a feed as \`<device>:<stream>\``
	}
	if (path[0] === '$schema') return `${at}: expected a string, the URL or path of the schema`
	if (expected === 'string') return `${at}: expected a string, as the flag takes it (e.g. "30", not 30)`
	if (path.length === 1 && path[0] === 'devices') return `${at}: expected an object of device name -> options`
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
	const rules = (checked.data.rules ?? []).map(phoneOptionsOfRule)
	for (const device of [undefined, ...R.keys(checked.data.devices ?? {})])
		try {
			for (const held of [[], ...rules.map((rule) => [rule])])
				parseStreamOptions(resolveOptions(checked.data, {}, device, held), AUTO)
		} catch (error) {
			const where = device === undefined ? 'the file' : `device ${device}`
			throw new Error(`bad config ${path}: ${where}: ${messageOf(error)}\n${repair}`, { cause: error })
		}
	return { ...checked.data, ...(checked.data.devices && { devices: R.mapKeys(checked.data.devices, deviceOf) }) }
}

export type Rule = NonNullable<ConfigFile['rules']>[number]
/** The `hwio up` options a rule sets while it holds. */
export const phoneOptionsOfRule = (rule: Rule) => R.pick(rule, PHONE_OPTIONS)
/** The camera settings a rule holds, as it spells them. */
export const controlsOfRule = (rule: Rule) => R.pick(rule, CONTROL_NAMES)
/** Everything a rule sets while it holds, options and camera settings, without when it holds. */
export const optionsOfRule = (rule: Rule) => ({ ...phoneOptionsOfRule(rule), ...controlsOfRule(rule) })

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

/** The options a session runs with, or `device` when named, each from the first of these that has it: the flags typed (`flags` holds only those), the preset they name, the rules that hold (`held`, the later first, each over the preset it names), the device's entry, the preset it names, the file's top level, the preset it names, `UP_OPTIONS`' default. */
export const resolveOptions = (
	config: ConfigFile,
	flags: Partial<UpOptions>,
	device = '',
	held: readonly Partial<PhoneOptions>[] = [],
): UpOptions => {
	const top = R.omit(config, ['$schema', 'failover', 'devices', 'presets', 'signals', 'rules'])
	const own = R.omit(config.devices?.[device] ?? {}, ['command'])
	return {
		...DEFAULTS,
		...presetValues(config, top.preset),
		...top,
		...presetValues(config, own.preset),
		...own,
		...R.mergeAll(held.flatMap((options) => [presetValues(config, options.preset), options])),
		...presetValues(config, flags.preset),
		...flags,
	}
}

/** The file's `failover` as feeds: each feed's name -> its backups in order. */
export const failoverChains = (config: ConfigFile): Map<string, Feed[]> => {
	const parse = (spec: string) => parseFeed(spec, isPhoneIn(config))
	return new Map(
		Object.entries(config.failover ?? {}).map(([feed, backups]) => [feedName(parse(feed)), backups.map(parse)]),
	)
}

/** What `hwio config` prints: the file, the session-wide options, and each device's own (`devices`, else every one the file names). */
export const configReport = ({
	path,
	config,
	flags,
	devices = R.keys(config.devices ?? {}),
}: {
	path: string
	config: ConfigFile
	flags: Partial<UpOptions>
	devices?: readonly string[]
}) => {
	const resolved = (device?: string) => {
		const options = resolveOptions(config, flags, device)
		try {
			parseStreamOptions(options, AUTO)
		} catch (error) {
			throw new Error(`${device === undefined ? 'every device' : `device ${device}`}: ${messageOf(error)}`, {
				cause: error,
			})
		}
		return options
	}
	return {
		path,
		options: resolved(),
		devices: Object.fromEntries(
			devices.map((device): [string, PhoneOptions & { command?: string }] => [
				device,
				{ ...R.pick(resolved(device), PHONE_OPTIONS), ...R.pick(config.devices?.[device] ?? {}, ['command']) },
			]),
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

/** `hwio config`'s text: the file (under `home` as `~/…`), then one line of options for every device and one per device named. */
export const formatConfig = ({ path, options: all, devices }: ConfigReport, home = homedir()) => {
	const width = Math.max('every device'.length, ...R.keys(devices).map((device) => device.length))
	return [
		tildePath(path, home),
		`${'every device'.padEnd(width)}  ${pairs(all)}`,
		...R.entries(devices).map(([device, values]) => `${device.padEnd(width)}  ${pairs(values)}`),
	].join('\n')
}

/** The config file's JSON Schema, for editor completion: point the file's `$schema` at it. */
export const configSchema = () => z.toJSONSchema(ConfigFile)
