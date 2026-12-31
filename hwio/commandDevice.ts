import * as R from 'remeda'
import { z } from 'zod'
import { CLOCK_EVERY_MS, type ClockOffset, clockPings } from './clock'
import { ComputerStreams, LOCAL, NO_BOUND, SERVER, type Stream, type StreamOptions } from './core'
import type { Chosen, Driver } from './driver'
import { lines } from './lines'
import { parseLogLine } from './log'
import { processGroup, streamFrom, type StreamRun } from './processGroup'
import { formatRates, Reading, SENSORS } from './signals'

/** How long the other computer may take to list what it has. */
const LIST_MS = 10_000

/** A stream silent this long is started over: the 8 s a computer's own gets (`SILENT_MS` in `computer.ts`), and time to reach it. */
const SILENT_MS = 15_000

const wordsOf = (command: string) => command.split(/\s+/).filter(Boolean)

const bound = (value: number, text = String(value)) => (value === NO_BOUND ? 'max' : text)

/** `hwio cat`'s words for `stream` within `options`. */
const catWords = (stream: Stream, { width, height, fps, bitrate, codec }: StreamOptions) => {
	const values = {
		size: bound(width, `${width}x${height}`),
		fps: bound(fps),
		bitrate: bitrate === 0 ? 'auto' : bound(bitrate),
		codec,
	}
	return [
		'cat',
		`${LOCAL}:${stream}`,
		'--mute',
		'--clock',
		...R.entries(values).flatMap(([key, value]) => [`--${key}`, value]),
	]
}

/** One of the other computer's streams, from a `hwio cat --clock` there: its stderr is its log, its size and its clock; closing its stdin ends it. */
const runStream =
	(command: string, clocks: Map<Stream, () => ClockOffset | undefined>): StreamRun =>
	async ({ stream, options, log, signal, onLive, onSettled }) => {
		// Detached: ssh would ask for a password over the menu, and a Ctrl+C would cut it before the other computer let go of its hardware.
		const child = Bun.spawn([...wordsOf(command), ...catWords(stream, options)], {
			stdin: 'pipe',
			stdout: 'pipe',
			stderr: 'pipe',
			detached: true,
		})
		const failed = new AbortController()
		let port: number | undefined
		let chosen: Chosen | undefined
		/** The last error it logged, else its last line: why it ended. */
		let last: ReturnType<typeof parseLogLine> | undefined
		const send = (line: string) => {
			if (child.exitCode !== null) return
			void child.stdin.write(`${line}\n`)
			void child.stdin.flush()
		}
		const clock = clockPings({ send, now: () => performance.now() })
		clocks.set(stream, clock.offset)
		clock.round()
		const pinging = setInterval(clock.round, CLOCK_EVERY_MS)
		const heard = (async () => {
			for await (const line of lines(child.stderr)) {
				if (!line || clock.heard(line)) continue
				if (SERVER.settled(line)) {
					onSettled()
					continue
				}
				const picture = SERVER.chosen(line)
				if (picture) {
					chosen = picture
					if (port !== undefined) onLive(port, chosen)
					continue
				}
				const entry = parseLogLine(line)
				if (entry.level === 'error' || last?.level !== 'error') last = entry
				if (port !== undefined || entry.level === 'warning') log(entry.msg, { level: entry.level })
				// It would go on trying by itself, unseen: this end says why and paces the retries.
				else if (entry.level === 'error') failed.abort()
			}
		})()
		try {
			await streamFrom(child, {
				signal: AbortSignal.any([signal, failed.signal]),
				silentMs: SILENT_MS,
				stop: () => void child.stdin.end(),
				onLive: (at) => {
					port = at
					onLive(at, chosen)
				},
				why: async () => {
					await heard
					return last?.msg ?? `\`${command}\` exited ${await child.exited}`
				},
			})
		} finally {
			clearInterval(pinging)
			clocks.delete(stream)
		}
	}

const Listed = z.array(z.object({ streams: ComputerStreams.optional(), error: z.string().optional() }))

/** The cameras, mics and screens the hwio `command` runs lists as its own. */
const listStreams = async (command: string) => {
	const child = Bun.spawn([...wordsOf(command), 'status', LOCAL, '--json'], {
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
		detached: true,
		timeout: LIST_MS,
	})
	const [listed, said, code] = await Promise.all([
		new Response(child.stdout).text(),
		new Response(child.stderr).text(),
		child.exited,
	])
	if (child.signalCode) throw new Error(`\`${command}\` did not answer within ${LIST_MS / 1000} s`)
	if (code !== 0) throw new Error(said.trim().split('\n').at(-1) || `\`${command}\` exited ${code}`)
	const own = Listed.parse(JSON.parse(listed)).find(({ streams, error }) => streams ?? error)
	if (!own?.streams) throw new Error(own?.error ?? `\`${command}\` lists no hardware of its own: update hwio there`)
	return own.streams
}

/** Another computer, through the hwio that `command` runs there (`devices.<name>.command`). */
export const commandDriver = (command: string): Driver => ({
	group: (args) => {
		const clocks = new Map<Stream, () => ClockOffset | undefined>()
		const offsets = () => Array.from(clocks.values(), (offset) => offset()).filter(R.isDefined)
		return processGroup(args, {
			run: runStream(command, clocks),
			clock: () => R.firstBy(offsets(), ({ errorMs }) => errorMs),
		})
	},
	health: () => Promise.resolve(undefined),
	// The other computer dates them itself: true time is the same on both.
	async *readings({ device, rates, once, clock, signal }) {
		const words = [once ? 'snap' : 'cat', `${LOCAL}:${SENSORS}`, '--every', formatRates(rates), '--time', clock.option]
		const child = Bun.spawn([...wordsOf(command), ...words], {
			stdin: 'ignore',
			stdout: 'pipe',
			stderr: 'pipe',
			detached: true,
			signal,
		})
		const said = new Response(child.stderr).text()
		// Killed only when the reader leaves first: at its output's end the command is exiting, and a kill then makes a good run look failed.
		const left = { early: true }
		try {
			for await (const line of lines(child.stdout)) yield [{ ...Reading.parse(JSON.parse(line)), device }]
			left.early = false
		} finally {
			if (left.early) child.kill()
		}
		const code = await child.exited
		if (code !== 0 && !signal.aborted)
			throw new Error((await said).trim().split('\n').at(-1) || `\`${command}\` exited ${code}`)
	},
	hardware: async () => ({ streams: await listStreams(command) }),
})
