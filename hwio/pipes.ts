import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { controlSession, sessionEventsFrom, sessionRunning, streamFromSession } from './control'
import { AUTO, type Feed, feedSpec, groupOf, isAudio, parseStreamOptions, type UpOptions } from './core'
import type { Log } from './log'
import { startSession } from './session'
import { formatEvent } from './status'
import { toolPath } from './tools'

/** Aborts on Ctrl+C, a kill, or the terminal closing: each pipe verb still cleans up after it. */
export const stopSignal = () => {
	const controller = new AbortController()
	for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => controller.abort())
	return controller.signal
}

/** `feed` as MPEG-TS, with its sound when `sound` (`soundOf`): through the `hwio up` running on `options.port` when there is one, sharing its stream, else from a session of this process's own on `options` (the feed's phone's). `close` ends the read, and the session when it's this process's. */
const openFeed = async (
	feed: Feed,
	options: UpOptions,
	log: Log,
	{ sound = false, signal }: { sound?: boolean; signal: AbortSignal },
) => {
	const port = Number(options.port)
	if (await sessionRunning(port)) {
		const body = await streamFromSession(port, feed, sound, signal)
		return { body, close: () => body.cancel().catch(() => {}) }
	}
	const stream = parseStreamOptions(options, AUTO)
	const session = startSession({ resolve: options.resolve, options: () => stream, log })
	const body = await session.stream(feed, { sound })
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
const isLive = async (feed: Feed, port: number) => {
	const { feeds } = await controlSession(port).catch(() => ({ feeds: [] }))
	return feeds.some((status) => status.state === 'live' && feedSpec(status.feed) === feedSpec(feed))
}

/** Whether `error` is the reader of stdout going away (`| head`, a closed player): the pipe's normal end, not a failure. */
const isClosedPipe = (error: unknown) =>
	error instanceof Error && 'code' in error && ['EPIPE', 'ERR_STREAM_PREMATURE_CLOSE'].includes(String(error.code))

/** `hwio cat`: `feed` as MPEG-TS on stdout, a picture with its sound (`soundOf`) unless `mute`; survives phone restarts. Refuses a terminal: binary video there garbles it. */
export const catFeed = async (feed: Feed, { mute, ...options }: UpOptions & { mute: boolean }, log: Log) => {
	if (process.stdout.isTTY)
		throw new Error(
			`hwio cat writes video to stdout: pipe it to a player or file — \`hwio cat ${feedSpec(feed)} | ffplay -\`, \`| iina --stdin\`, \`> clip.ts\``,
		)
	const signal = stopSignal()
	try {
		const { body, close } = await openFeed(feed, options, log, { sound: !mute, signal })
		await pipeline(Readable.fromWeb(body), process.stdout, { signal }).finally(close)
	} catch (error) {
		if (!signal.aborted && !isClosedPipe(error)) throw error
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
	{ format, timeout, ...options }: UpOptions & { format: string; timeout: string },
	log: Log,
) => {
	if (isAudio(feed.stream)) throw new Error(`snap takes a picture feed (a camera, lens or screen), not ${feed.stream}`)
	if (format !== 'jpg' && format !== 'png') throw new Error(`bad --format "${format}": jpg or png`)
	const timeoutS = Number(timeout)
	if (!(timeoutS > 0)) throw new Error(`bad --timeout "${timeout}": seconds, above 0`)
	const stopped = stopSignal()
	const late = AbortSignal.timeout(timeoutS * 1000)
	const signal = AbortSignal.any([stopped, late])
	const settle = groupOf(feed.stream) === 'camera' && !(await isLive(feed, Number(options.port))) ? SETTLE_S : 0
	try {
		const { body, close } = await openFeed(feed, options, log, { signal })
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
