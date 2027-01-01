import { z } from 'zod'
import { adbEnv } from './adb'
import {
	type Feed,
	feedSpec,
	groupOf,
	parseOrient,
	type PhotoArgs,
	SERVER,
	SNAP_FORMATS,
	SNAP_OPTIONS,
	type UpOptions,
} from './core'
import { type Driver, endedWithin, STOP_GRACE_MS, type Within } from './driver'
import { lines } from './lines'
import type { Log } from './log'
import { oneOf } from './oneOf'
import { ABORTED } from './phoneServer'
import { SENSORS } from './signals'
import type { SessionStatus } from './status'

/** What `snap --photo` asks `driver` for, and the method that takes it; throws why `feed` has no photo to give, before anything opens. */
export const photoOf = (
	feed: Feed,
	driver: Driver,
	{ format, orient, patienceMs }: { format: string; patienceMs: number } & Pick<UpOptions, 'orient'>,
) => {
	if (!driver.photo)
		throw new Error(
			`--photo is a phone's camera's own, and ${feed.phone} is a computer: \`hwio snap ${feed.phone}:camera\` gives a frame of its video`,
		)
	if (feed.stream === SENSORS || groupOf(feed.stream) !== 'camera')
		throw new Error(
			`--photo takes a camera or lens, not ${feed.stream}: \`hwio snap ${feed.phone}:back --photo\`, or another \`hwio status ${feed.phone}\` lists`,
		)
	const known = oneOf('--format', format, SNAP_FORMATS.photo, SNAP_OPTIONS.format.help)
	const args: PhotoArgs = { stream: feed.stream, format: known, orient: parseOrient(orient), patienceMs }
	return { args, take: driver.photo }
}

/** Whether the session on `port` has `feed`, and so takes its photo. Throws when it has only other cameras of that phone: a photo's run and the session's evict each other's, whichever lens each has (`HwioServer`). */
export const heldBy = (feed: Feed, { feeds }: SessionStatus, port: number) => {
	const held = feeds
		.filter(({ feed: { phone, stream }, state }) => {
			const holds = state !== 'off' && state !== 'failed'
			return holds && phone === feed.phone && groupOf(stream) === 'camera'
		})
		.map((status) => feedSpec(status.feed))
	if (held.length === 0) return false
	if (held.includes(feedSpec(feed))) return true
	throw new Error(
		`the \`hwio up\` on port ${port} has ${held.join(' and ')}, and a photo from a lens it doesn't stream needs the phone's cameras to itself: \`hwio off ${held.join(' ')} --port ${port}\` first, take it from ${held.join(' or ')}, or leave out --photo for a frame of the video`,
	)
}

/** The step a one-shot is at while its camera `isBusy`. */
export const BUSY_STEP = 'waiting for another app to let go of the camera'
const PHOTO_STEP = "waiting for the photo from hwio's server on the phone"

/** What a phone said of a photo, sent beside the file or the error as an HTTP header, which carries only ASCII. */
export const PHOTO_NOTES = {
	header: 'x-hwio-photo-notes',
	write: (notes: readonly string[]) => encodeURIComponent(JSON.stringify(notes)),
	read: (written: string | null) => (written ? z.array(z.string()).parse(JSON.parse(decodeURIComponent(written))) : []),
}

/** The photos one live server run is asked for with `send` (`SERVER.photoLine`), by what it says of each on stdout. */
export const livePhotos = (send: (line: string) => void) => {
	const asked = new Map<number, { ready: () => void; note: Log; over: PromiseWithResolvers<number> }>()
	let last = 0
	return {
		/** Takes in a line of the run's stdout; false for one that is no photo's. */
		heard: (line: string) => {
			const said = SERVER.photoSaid(line)
			if (!said) return false
			const photo = asked.get(said.id)
			if (said.is === 'ready') photo?.ready()
			else if (said.is === 'note') photo?.note(said.text)
			else {
				if (said.is === 'done') photo?.over.resolve(Number(said.text))
				else photo?.over.reject(new Error(said.text))
				asked.delete(said.id)
			}
			return true
		},
		/** One photo; `collect` reads where photo `id` waits. */
		take: async (
			args: PhotoArgs,
			{ collect, log, signal }: { collect: (id: number) => Promise<Uint8Array>; log: Log; signal: AbortSignal },
		) => {
			signal.throwIfAborted()
			const id = ++last
			const over = Promise.withResolvers<number>()
			let file: Promise<Uint8Array> | undefined
			// Collected even once given up on: a phone left waiting for its reader takes no other photo.
			const ready = () => {
				file = collect(id)
				file.catch(over.reject)
			}
			asked.set(id, { ready, note: log, over })
			signal.addEventListener('abort', () => over.reject(signal.reason), { once: true })
			send(SERVER.photoLine(id, args))
			const size = await over.promise
			const photo = await file
			if (photo?.length === size) return photo
			throw new Error(`the photo was cut short on its way from the phone: ${photo?.length ?? 0} of ${size} bytes`)
		},
		/** The run ended, `why` its last error: it gives no photo any more. */
		ended: (why = 'its server stopped') => {
			for (const { over } of asked.values()) over.reject(new Error(`no photo: the phone's cameras stopped (${why})`))
			asked.clear()
		},
	}
}

/** The photo the server run `command` (`SERVER.photoArgs`) takes; what the phone says meanwhile goes to `log`, and its last line is the error of a run that gives none, or `aborted` (`abortCause`). A wait for another app to let go of the camera is logged as it starts. */
export const photoFrom = async (
	command: string[],
	{
		log,
		signal,
		onStep,
		aborted,
	}: { log: Log; signal: AbortSignal; onStep?: Within['onStep']; aborted: () => Promise<string> },
) => {
	signal.throwIfAborted()
	onStep?.(PHOTO_STEP)
	const child = Bun.spawn(command, { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe', env: adbEnv })
	/** Closing stdin ends the server on the phone, which lets go of the camera. */
	const stop = async () => {
		await child.stdin.end()
		await endedWithin(child, STOP_GRACE_MS)
		child.kill()
	}
	signal.addEventListener('abort', () => void stop(), { once: true })
	const said: string[] = []
	const listening = (async () => {
		for await (const line of lines(child.stderr)) {
			const busy = SERVER.busy(line)
			if (busy !== undefined) onStep?.(busy ? BUSY_STEP : PHOTO_STEP)
			if (busy) log(line)
			else if (line && busy === undefined) said.push(line)
		}
	})()
	const [photo, code] = await Promise.all([new Response(child.stdout).bytes(), child.exited, listening])
	signal.throwIfAborted()
	const failed = code !== 0 || photo.length === 0
	const last = failed ? said.pop() : undefined
	const why = code === ABORTED ? await aborted() : last
	for (const line of said) log(line)
	if (failed) throw new Error(why ?? `the phone gave no photo (exit ${code})`)
	return photo
}
