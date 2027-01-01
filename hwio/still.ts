import { adbEnv } from './adb'
import {
	type Feed,
	feedSpec,
	groupOf,
	parseOrient,
	type PhotoArgs,
	SNAP_FORMATS,
	SNAP_OPTIONS,
	type UpOptions,
} from './core'
import { type Driver, endedWithin, STOP_GRACE_MS } from './driver'
import { lines } from './lines'
import type { Log } from './log'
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
	const known = SNAP_FORMATS.photo.find((name) => name === format)
	if (!known) throw new Error(`bad --format "${format}": ${SNAP_OPTIONS.format.help}`)
	const args: PhotoArgs = { stream: feed.stream, format: known, orient: parseOrient(orient), patienceMs }
	return { args, take: driver.photo }
}

/** Throws when the session on `port` has any camera of `feed`'s phone: a photo's run and the session's evict each other's, whichever lens each has (`HwioServer`). */
export const assertUnheld = (feed: Feed, { feeds }: SessionStatus, port: number) => {
	const held = feeds
		.filter(({ feed: { phone, stream }, state }) => {
			const holds = state !== 'off' && state !== 'failed'
			return holds && phone === feed.phone && groupOf(stream) === 'camera'
		})
		.map((status) => feedSpec(status.feed))
	if (held.length === 0) return
	throw new Error(
		`the \`hwio up\` on port ${port} has ${held.join(' and ')}, and a photo needs the phone's cameras to itself: \`hwio off ${held.join(' ')} --port ${port}\` first, or leave out --photo for a frame of the video`,
	)
}

/** The photo the server run `command` (`SERVER.photoArgs`) takes; what the phone says meanwhile goes to `log`, and its last line is the error of a run that gives none. */
export const photoFrom = async (command: string[], { log, signal }: { log: Log; signal: AbortSignal }) => {
	signal.throwIfAborted()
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
		for await (const line of lines(child.stderr)) if (line) said.push(line)
	})()
	const [photo, code] = await Promise.all([new Response(child.stdout).bytes(), child.exited, listening])
	signal.throwIfAborted()
	const failed = code !== 0 || photo.length === 0
	const why = failed ? said.pop() : undefined
	for (const line of said) log(line)
	if (failed) throw new Error(why ?? `the phone gave no photo (exit ${code})`)
	return photo
}
