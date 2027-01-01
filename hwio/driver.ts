import { setTimeout as sleep } from 'node:timers/promises'
import * as R from 'remeda'
import type { ClockOffset } from './clock'
import type { Refusal } from './controls'
import type { Hardware, PhotoArgs, SERVER, Stream, StreamOptions } from './core'
import type { Log } from './log'
import type { Reading, ReadingsArgs } from './signals'
import type { Freed } from './status'

/** What a picture chose as it went live (`SERVER.chosen`), and the route a phone's frames took to the encoder (`SERVER.path`). */
export type Chosen = Omit<NonNullable<ReturnType<typeof SERVER.chosen>>, 'stream'> &
	Partial<Omit<NonNullable<ReturnType<typeof SERVER.path>>, 'stream'>>

/** Where a group stands: each change goes to `onState` for every stream it concerns. */
export type GroupState =
	| { state: 'stopped' }
	| { state: 'starting'; freed?: Freed }
	| { state: 'live'; serial: string; chosen: ReadonlyMap<Stream, Chosen> }
	| { state: 'display'; off: boolean }
	/** A camera's exposure settled, possibly before its group is live. */
	| { state: 'settled' }
	| { state: 'retrying'; error: string; retryInMs: number }
	| { state: 'failed'; error: string; beside?: Stream[] }

export type GroupArgs = {
	phone: string
	/** Read at each start, so a change (`hwio orient`) applies at the next `set`. */
	options: (streams: readonly Stream[]) => StreamOptions
	log: Log
	onState: (streams: readonly Stream[], state: GroupState) => void
	/** The camera refused a setting (`CONTROLS`) asked of `stream`. */
	onRefused: (stream: Stream, refusal: Refusal) => void
	/** The hardware couldn't run `streams` as `chosen` (`SERVER.exit.overloaded`): whether a step down was learned, so the next start asks for less; none left fails them. */
	onOverloaded: (streams: readonly Stream[], chosen: ReadonlyMap<Stream, Chosen>, why: string) => boolean
	/** A one-shot's limit; a group with none runs until it is closed. */
	within?: Within
	/** Every runner's `id` in this process: a sweep by one spares the rest, whose servers may be down at that instant. */
	owned: () => readonly string[]
}

/** A one-shot's limit on reaching a device: it gives up once `deadline` aborts, and each step it starts is told to `onStep`, for the refusal to name. A wait that was asked for is told to `onWait`, which puts `deadline` off by it. */
export type Within = { deadline: AbortSignal; onStep: (step: string) => void; onWait: (ms: number) => void }

/** One device's streams that start and stop together (`groupOf`), re-targetable while they run. */
export type DeviceGroup = {
	id: string
	/** Sends the live run a control line (`setLine`): false when nothing took it, else what resolves once its camera answered each setting of it, with why where the device refused the line whole, and never when it doesn't. */
	control: (line: string) => Promise<string | undefined> | false
	/** The device's clock on this computer's; undefined while unknown, which leaves its feeds untimed. */
	clock: () => ClockOffset | undefined
	/** Whether the device's live run answers within `withinMs`; a device with no link to lose leaves it out. */
	answers?: (withinMs: number) => Promise<boolean>
	/** The local port carrying `stream` as MPEG-TS, while it streams. */
	port: (stream: Stream) => number | undefined
	/** One photo from a camera the live run streams, which streams on; a device that takes none leaves it out. */
	photo?: (args: PhotoArgs & { log: Log; signal: AbortSignal }) => Promise<Uint8Array>
	/** Runs `streams` from now on, none to stop; resolves once every run it ends has let go of its hardware. */
	set: (streams: readonly Stream[]) => Promise<void>
	close: () => Promise<void>
}

/** One way hwio reaches hardware: the engine knows a device only through this. */
export type Driver = {
	group: (args: GroupArgs) => DeviceGroup
	/** Each pass over what the device reports of itself (`sensors`), dated in true time. */
	readings: (args: ReadingsArgs & Partial<Pick<Within, 'onStep' | 'onWait'>>) => AsyncIterable<Reading[]>
	/** What the device has to stream, for `hwio status`. */
	hardware: () => Promise<Hardware>
	/** One photo from a camera nothing streams from, as its file; a device that takes none leaves it out. */
	photo?: (args: PhotoArgs & { log: Log; signal: AbortSignal; onStep?: Within['onStep'] }) => Promise<Uint8Array>
}

/** How long a run gets to let go of its hardware before it is killed. */
export const STOP_GRACE_MS = 2000

/** `ms` from now, or once `signal` aborts. A `Bun.sleep` raced against the abort holds the process open to the sleep's end: a phone's one reading took 1.9 s longer to return (measured). */
export const pause = async (ms: number, signal: AbortSignal) => {
	await sleep(ms, undefined, { signal }).catch(R.doNothing())
}

/** Closes `child`'s stdin, which ends hwio's server on a phone and `hwio cat` on a computer, and kills one still running `STOP_GRACE_MS` later. */
export const stopChild = async (child: Pick<Bun.Subprocess<'pipe'>, 'stdin' | 'exited' | 'kill'>) => {
	await child.stdin.end()
	const ended = new AbortController()
	void child.exited.then(() => ended.abort())
	await pause(STOP_GRACE_MS, ended.signal)
	child.kill()
}

/** Aborts `STOP_GRACE_MS` after `signal` does: how long what stops or cleans up behind it has. */
export const graceAfter = (signal: AbortSignal) => {
	const over = new AbortController()
	// Unreferenced: waiting out the grace is never why a process stays.
	const start = () => void setTimeout(() => over.abort(), STOP_GRACE_MS).unref()
	if (signal.aborted) start()
	else signal.addEventListener('abort', start, { once: true })
	return over.signal
}

/** Restart pacing for a stream that won't start or keeps dying: doubles from `first` up to `max`; the cap brings a device back within half a minute of returning, which a home-security feed needs, without retrying every couple of seconds for hours. */
export const RETRY_MS = { first: 2000, max: 30_000 }
