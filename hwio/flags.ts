import * as R from 'remeda'
import { SET_OPTIONS } from './controls'
import { type Command, COMMANDS, SHARED_READS, SNAP_OPTIONS, UP_OPTIONS, type UpOptions } from './core'
import type { Log } from './log'
import { checkReadings } from './signals'

/** Every flag any command takes, as `parseArgs` options. */
export const FLAGS = {
	help: { type: 'boolean', short: 'h' },
	...R.mapToObj(
		R.values(COMMANDS).flatMap(({ switches }) => [...switches]),
		(name) => [name, { type: 'boolean' as const, default: false }],
	),
	// No defaults: an option left out falls to the config file, then to its default (`resolveOptions`).
	...R.mapValues(UP_OPTIONS, () => ({ type: 'string' as const })),
	...SNAP_OPTIONS,
	...R.mapValues(SET_OPTIONS, ({ default: value }) => ({ type: 'string' as const, default: value })),
} as const

/** `tokens` as `parseArgs` gives them: the flags typed, apart from the defaults its values hold. */
type Typed = { tokens: readonly { kind: string; name?: string }[]; readings?: string; clock: boolean }

const readersOf = (flag: string) =>
	R.keys(COMMANDS).filter((command) => {
		const { values, switches } = COMMANDS[command]
		return [...values, ...switches].some((name) => name === flag)
	})

/** Refuses a typed flag that `command`, given `words`, does not read, naming the repair. */
export const checkUnread = (command: Command, words: readonly string[], { tokens, readings, clock }: Typed) => {
	checkReadings({ readings, clock }, command, words)
	// `obs` with a request sends it and reads nothing else.
	const request = command === 'obs' && words.length > 0
	const { values, switches } = COMMANDS[command]
	const read: readonly string[] = request ? [] : [...values, ...switches]
	const typed = tokens.map((token) => (token.kind === 'option' ? token.name : undefined)).filter(R.isDefined)
	const unread = R.unique(typed).filter((flag) => !read.includes(flag))
	if (unread.length === 0) return
	const name = `hwio ${command}${request ? ' <Request>' : ''}`
	const refusal = (flag: string) => {
		const others = readersOf(flag).filter((other) => other !== command)
		const where = others.length > 0 ? ` (read by ${others.map((other) => `\`hwio ${other}\``).join(', ')})` : ''
		return `\`${name}\` does not read --${flag}: drop it${where}`
	}
	throw new Error(unread.map(refusal).join('\n'))
}

/** Warns of the `typed` options that the `hwio up` on `options.port`, serving this `read`, leaves unapplied. */
export const warnUnapplied = (
	read: keyof typeof SHARED_READS,
	{ typed, options, log }: { typed: Partial<UpOptions>; options: Pick<UpOptions, 'port'>; log: Log },
) => {
	const own: readonly string[] = SHARED_READS[read]
	const unapplied = R.keys(typed).filter((name) => !own.includes(name))
	if (unapplied.length === 0) return
	const flags = unapplied.map((name) => `--${name}`).join(', ')
	log(
		`not applied: ${flags}. The \`hwio up\` running on port ${options.port} goes by its own options: restart that one with the same flags to apply them`,
		{ level: 'warning' },
	)
}

/** `synopsis`'s lines for `command`, as a usage block; the whole of it for no command. */
export const usageOf = (synopsis: string, command?: string) => {
	const own = synopsis
		.split('\n')
		.map((line) => line.replace(/^(?:Usage:)?\s+/, ''))
		.filter((line) => line.split(' ', 2)[1] === command)
	return own.length > 0 ? `Usage: ${own.join('\n       ')}` : synopsis
}
