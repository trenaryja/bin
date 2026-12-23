import { homedir } from 'node:os'
import { join } from 'node:path'

import { cosmiconfig } from 'cosmiconfig'
import * as R from 'remeda'

import { z } from 'zod'

import { SayxConfig } from './types.ts'

import defaults from '../config.default.json'

const MODULE_NAME = 'sayx'

const explorer = cosmiconfig(MODULE_NAME, {
	searchPlaces: [
		`${MODULE_NAME}.config.ts`,
		`.config/${MODULE_NAME}rc.ts`,
		`${MODULE_NAME}.config.mjs`,
		`${MODULE_NAME}.config.js`,
		`${MODULE_NAME}.config.cjs`,
		'package.json',
		`.${MODULE_NAME}rc.json`,
		`.config/${MODULE_NAME}rc.json`,
		`.${MODULE_NAME}rc.yaml`,
		`.${MODULE_NAME}rc.yml`,
		`.config/${MODULE_NAME}rc.yaml`,
		`.${MODULE_NAME}rc`,
	],
	searchStrategy: 'global',
})

function getDefaultConfigPath(): string {
	const xdgConfig = process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config')
	return join(xdgConfig, MODULE_NAME, 'config.json')
}

const parse = <Schema extends z.ZodType>(schema: Schema, value: unknown, source: string) => {
	const parsed = schema.safeParse(value)
	if (!parsed.success) throw new Error(`${source}: ${z.prettifyError(parsed.error)}`)
	return parsed.data
}

export const DEFAULT_CONFIG = parse(SayxConfig, defaults, 'config.default.json')

/** What a user file may omit or still carry from older versions; the merge fills the rest from defaults. */
const UserConfig = z.looseObject({
	voices: z.record(z.string(), z.unknown()).optional(),
	keybindings: z.record(z.string(), z.unknown()).optional(),
	deterministicPhrase: z.string().optional(),
	deterministicPhrases: z.unknown().optional(),
})

function mergeWithDefaults(value: unknown, source: string) {
	const { deterministicPhrase, ...user } = parse(UserConfig, value, source)
	return parse(
		SayxConfig,
		{
			...DEFAULT_CONFIG,
			...user,
			voices: { ...DEFAULT_CONFIG.voices, ...user.voices },
			keybindings: { ...DEFAULT_CONFIG.keybindings, ...user.keybindings },
			// Backward compat: old single deterministicPhrase → array
			...(deterministicPhrase &&
				!user.deterministicPhrases && {
					deterministicPhrases: [deterministicPhrase, ...DEFAULT_CONFIG.deterministicPhrases.slice(1)],
				}),
		},
		source,
	)
}

export async function loadConfig() {
	// 1. Try cosmiconfig (rc files, config.js, etc.)
	const result = await explorer.search()

	if (result?.config) return { config: mergeWithDefaults(result.config, result.filepath), configPath: result.filepath }

	// 2. Try XDG config path directly (cosmiconfig doesn't search here)
	const xdgPath = getDefaultConfigPath()
	const file = Bun.file(xdgPath)
	// Unreadable or corrupted JSON falls through to seed
	const userConfig: unknown = (await file.exists()) ? await file.json().catch(R.doNothing()) : undefined
	if (userConfig !== undefined) return { config: mergeWithDefaults(userConfig, xdgPath), configPath: xdgPath }

	// 3. No config found — seed defaults
	await seedConfig(xdgPath)
	return { config: DEFAULT_CONFIG, configPath: xdgPath }
}

async function seedConfig(path: string): Promise<void> {
	await Bun.write(path, `${JSON.stringify(defaults, null, '\t')}\n`)
	console.log(`Created default config at ${path}`)
}

export async function saveConfig(configPath: string, config: SayxConfig): Promise<void> {
	await Bun.write(configPath, `${JSON.stringify(config, null, '\t')}\n`)
}
