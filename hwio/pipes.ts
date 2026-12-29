import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { CLOCK } from './clock'
import { computerClock } from './computer'
import { COMPUTER } from './computerName'
import { controlSession, sessionEventsFrom, sessionRunning, streamFromSession } from './control'
import { AUTO, type Feed, feedSpec, groupOf, isAudio, LOCAL, parseStreamOptions, type UpOptions } from './core'
import type { Devices } from './devices'
import type { Log } from './log'
import { startSession } from './session'
import { formatEvent, type SessionStatus } from './status'
import { toolPath } from './tools'

const statusIn = ({ feeds }: SessionStatus, feed: Feed) =>
	feeds.find((status) => feedSpec(status.feed) === feedSpec(feed))

/** Aborts on Ctrl+C, a kill, or the terminal closing: each pipe verb still cleans up after it. */
export const stopSignal = () => {
	const controller = new AbortController()
	for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => controller.abort())
	return controller.signal
}

/** What a pipe verb reads its feed with: the feed's device's options, every device, and where to log. */
export type PipeSetup = { options: UpOptions; devices: Devices; log: Log }

/** Says of a feed being opened what another hwio reading it needs: the size it streams at (`SERVER.chosen`), or why it doesn't. */
const tellReader = async (
	feed: Feed,
	status: () => SessionStatus | Promise<SessionStatus>,
	{ log, signal }: { log: Log; signal: AbortSignal },
) => {
	while (!signal.aborted) {
		const { state, error, chosen } = statusIn(await status(), feed) ?? {}
		if (error) return void log(error, { level: 'error' })
		if (state === 'live') return chosen && void log(`${feed.stream} ${chosen.width}x${chosen.height} ${chosen.fps}fps`)
		await Bun.sleep(100)
	}
}

/** `feed` as MPEG-TS, with its sound when `sound` (`soundOf`): through the `hwio up` running on `options.port` when there is one, sharing its stream, else from a session of this process's own. `close` ends the read, and the session when it's this process's. */
const openFeed = async (
	feed: Feed,
	{ options, devices, log }: PipeSetup,
	{ sound = false, tell = false, signal }: { sound?: boolean; tell?: boolean; signal: AbortSignal },
) => {
	const port = Number(options.port)
	if (await sessionRunning(port)) {
		if (tell) void tellReader(feed, () => controlSession(port), { log, signal }).catch(() => {})
		const body = await streamFromSession(port, feed, sound, signal)
		return { body, close: () => body.cancel().catch(() => {}) }
	}
	const stream = parseStreamOptions(options, AUTO)
	const session = startSession({ devices, options: () => stream, log })
	const body = await session.stream(feed, { sound })
	if (tell) void tellReader(feed, session.status, { log, signal })
	return {
		body,
		close: async () => {
			await body.cancel().catch(() => {})
			await session.close()
		},
	}
}

/** Seconds into a camera's first run that its picture is worth keeping: a Mac's opens near black and reaches 90% of its brightness in 0.25 s (measured). */
const SETTLE_S = 0.5

/** Whether `feed` already streams in a `hwio up` running on `port`. */
const isLive = (feed: Feed, port: number) =>
	controlSession(port)
		.then((status) => statusIn(status, feed)?.state === 'live')
		.catch(() => false)

/** Whether `error` is the reader of stdout going away (`| head`, a closed player): the pipe's normal end, not a failure. */
const isClosedPipe = (error: unknown) =>
	error instanceof Error && 'code' in error && ['EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(String(error.code))

/** Answers each clock question on stdin (`CLOCK`) on stderr, until stdin ends or `signal` aborts. */
const answerClock = async (signal: AbortSignal) => {
	const clock = computerClock()
	for await (const line of createInterface({ input: process.stdin, signal })) {
		const reply = CLOCK.answer(line, clock(), performance.now())
		if (reply) console.error(reply)
	}
}

/** `hwio cat`: `feed` as MPEG-TS on stdout, a picture with its sound (`soundOf`) unless `mute`; survives phone restarts. With `clock`, a hwio on another computer reads it: told the feed's size and this computer's clock, gone once stdin ends. Refuses a terminal: binary video there garbles it. */
export const catFeed = async (feed: Feed, { mute, clock }: { mute: boolean; clock: boolean }, setup: PipeSetup) => {
	if (process.stdout.isTTY)
		throw new Error(
			`hwio cat writes video to stdout: pipe it to a player or file — \`hwio cat ${feedSpec(feed)} | ffplay -\`, \`| iina --stdin\`, \`> clip.ts\``,
		)
	if (clock && feed.phone !== COMPUTER)
		throw new Error(`--clock is this computer's, for its own feeds: ${LOCAL}:<stream>, not ${feedSpec(feed)}`)
	const over = new AbortController()
	const signal = AbortSignal.any([stopSignal(), over.signal])
	if (clock) void answerClock(over.signal).finally(() => over.abort())
	try {
		const { body, close } = await openFeed(feed, setup, { sound: !mute, tell: clock, signal })
		await pipeline(Readable.fromWeb(body), process.stdout, { signal }).finally(close)
	} catch (error) {
		if (!signal.aborted && !isClosedPipe(error)) throw error
	} finally {
		over.abort()
	}
}

/** The first picture of `body`, MPEG-TS, `settle` seconds in, as ffmpeg writes a `format`; fails once `signal` aborts. */
const decodeFrame = async (
	body: ReadableStream<Uint8Array>,
	{ format, settle, signal }: { format: 'jpg' | 'png'; settle: number; signal: AbortSignal },
) => {
	const decoder = Bun.spawn(
		[
			toolPath('ffmpeg'),
			'-hide_banner',
			'-loglevel',
			'error',
			'-f',
			'mpegts',
			// ffmpeg's smallest: at its default it reads 5 s of a live feed before decoding any (measured: a frame in 0.6 s, not 5.6 s).
			'-probesize',
			'32',
			'-i',
			'pipe:0',
			'-ss',
			String(settle),
			'-frames:v',
			'1',
			'-f',
			'image2pipe',
			'-c:v',
			format === 'jpg' ? 'mjpeg' : 'png',
			'-q:v',
			'2',
			'pipe:1',
		],
		{
			// ffmpeg stops reading once it has its frame; closing the feed then ends it.
			stdin: body,
			stdout: 'pipe',
			stderr: 'pipe',
			signal,
			// ffmpeg blocked reading a feed that sends nothing never acts on a SIGTERM (seen: snap hung past its timeout).
			killSignal: 'SIGKILL',
		},
	)
	const image = await new Response(decoder.stdout).bytes()
	const code = await decoder.exited
	if (code === 0 && image.length > 0) return image
	const why = (await new Response(decoder.stderr).text()).trim()
	throw new Error(`ffmpeg could not decode a frame: ${why || `exit ${code}`}`)
}

export const snapFeed = async (
	feed: Feed,
	{ format, timeout }: { format: string; timeout: string },
	setup: PipeSetup,
) => {
	if (isAudio(feed.stream)) throw new Error(`snap takes a picture feed (a camera, lens or screen), not ${feed.stream}`)
	if (format !== 'jpg' && format !== 'png') throw new Error(`bad --format "${format}": jpg or png`)
	const timeoutS = Number(timeout)
	if (!(timeoutS > 0)) throw new Error(`bad --timeout "${timeout}": seconds, above 0`)
	const stopped = stopSignal()
	const late = AbortSignal.timeout(timeoutS * 1000)
	const signal = AbortSignal.any([stopped, late])
	const settle = groupOf(feed.stream) === 'camera' && !(await isLive(feed, Number(setup.options.port))) ? SETTLE_S : 0
	try {
		const { body, close } = await openFeed(feed, setup, { signal })
		process.stdout.write(await decodeFrame(body, { format, settle, signal }).finally(close))
	} catch (error) {
		if (stopped.aborted) return
		if (!late.aborted) throw error
		throw new Error(
			`no frame from ${feedSpec(feed)} within ${timeoutS} s — \`hwio ls\` shows why, or raise --timeout`,
			{
				cause: error,
			},
		)
	}
}

export const watchEvents = async (port: number, json: boolean) => {
	for await (const event of sessionEventsFrom(port, stopSignal()))
		console.log(json ? JSON.stringify(event) : formatEvent(event))
}
