import * as R from 'remeda'
import { CONTROLS } from './controls'
import {
	COMMANDS,
	COMPUTER_STREAMS,
	FEED_COMMANDS,
	isCommand,
	ORIENT_ALIASES,
	ORIENTS,
	type Stream,
	STREAM_NAMES,
} from './core'
import { SENSORS } from './signals'

export const SHELLS = ['zsh'] as const

const specsOf = (streams: readonly Stream[]) => (device: string) => [
	device,
	...streams.map((stream) => `${device}:${stream}`),
]

/** Completion candidates for the word being typed, the last of `words` (everything after `hwio`, possibly empty); the shell filters them by prefix. `phones` are names the resolve command knows, `computers` this one and those the config file names (`computersIn`); each device offers itself and each `:stream`, minus feeds already on the line. */
export const complete = (
	words: readonly string[],
	{ phones, computers }: { phones: readonly string[]; computers: readonly string[] },
): string[] => {
	const [command, ...rest] = words
	if (rest.length === 0) return R.keys(COMMANDS)
	if (!isCommand(command)) return []
	const { values, switches } = COMMANDS[command]
	const current = rest.at(-1) ?? ''
	const previous = rest.at(-2)
	if (values.some((name) => previous === `--${name}`)) return []
	if (current.startsWith('-')) return [...values, ...switches, 'help'].map((name) => `--${name}`)
	if (command === 'completions') return rest.length === 1 ? [...SHELLS] : []
	if (command === 'orient')
		return rest.length === 1 ? [...phones] : rest.length === 2 ? [...ORIENTS, ...R.keys(ORIENT_ALIASES)] : []
	if (command === 'set' && rest.length > 1) return R.keys(CONTROLS).map((key) => `${key}=`)
	const taken = new Set(rest.slice(0, -1))
	const untaken = (specs: string[]) => specs.filter((spec) => !taken.has(spec))
	if (command === 'status' || command === 'config') return untaken([...computers, ...phones])
	if (!FEED_COMMANDS.has(command)) return []
	const read = command === 'cat' || command === 'snap' ? [SENSORS] : []
	return untaken([
		...computers.flatMap(specsOf([...COMPUTER_STREAMS, ...read])),
		...phones.flatMap(specsOf([...STREAM_NAMES, ...read])),
	])
}

/** The zsh hook `eval "$(hwio completions zsh)"` installs: each Tab asks `hwio complete` for candidates. */
export const ZSH_COMPLETION = `_hwio() {
  local -a candidates
  candidates=(\${(f)"$(hwio complete -- "\${(@)words[2,CURRENT]}" 2>/dev/null)"})
  compadd -- $candidates
}
compdef _hwio hwio
`
