import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { controlSession, sessionEventText, sessionRunning, streamFromSession } from './control'
import { type Feed, feedSpec, groupOf, HEADLESS_CANVAS, isAudio, parseStreamOptions, type UpOptions } from './core'
import type { Log } from './log'
import { startSession } from './session'
import { formatEvent, SessionEvent } from './status'
import { toolPath } from './tools'

/** Aborts on Ctrl+C, a kill, or the terminal closing: each pipe verb still cleans up after it. */
const stopSignal = () => {
	const controller = new AbortController()
	for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.once(signal, () => controller.abort())
	return controller.signal
}

/** `feed` as MPEG-TS, with its sound when `sound` (`soundOf`): through the `hwio up` running for `options.scene` when there is one (OBS keeps its view), else from a session of this process's own, with no OBS, on `options` (the feed's phone's). `close` ends the read, and the session when it's this process's. */
const openFeed = async (feed: Feed, options: UpOptions, log: Log, sound = false) => {
	if (await sessionRunning(options.scene)) {
		const body = await streamFromSession(options.scene, feedSpec(feed), sound)
		return { body, close: () => body.cancel().catch(() => {}) }
	}
	const stream = parseStreamOptions(options, HEADLESS_CANVAS)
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

/** Whether `feed` already streams in the `hwio up` running for `scene`. */
const isLive = async (feed: Feed, scene: string) => {
	if (!(await sessionRunning(scene))) return false
	const { feeds } = await controlSession(scene)
	return feeds.some((status) => status.state === 'live' && feedSpec(status.feed) === feedSpec(feed))
}

/** Whether `error` is the reader of stdout going away (`| head`, a closed player): the pipe's normal end, not a failure. */
const isClosedPipe = (error: unknown) =>
	error instanceof Error &&
	'code' in error &&
	['EPIPE', 'ERR_STREAM_PREMATURE_CLOSE', 'ABORT_ERR'].includes(String(error.code))

/** `hwio cat`: `feed` as MPEG-TS on stdout, a picture with its sound (`soundOf`) unless `mute`; survives phone restarts. Refuses a terminal: binary video there garbles it. */
export const catFeed = async (feed: Feed, { mute, ...options }: UpOptions & { mute: boolean }, log: Log) => {
	if (process.stdout.isTTY)
		throw new Error(
			`hwio cat writes video to stdout: pipe it to a player or file — \`hwio cat ${feedSpec(feed)} | ffplay -\`, \`| iina --stdin\`, \`> clip.ts\``,
		)
	const signal = stopSignal()
	const { body, close } = await openFeed(feed, options, log, !mute)
	try {
		await pipeline(Readable.fromWeb(body), process.stdout, { signal }).catch((error: unknown) => {
			if (!isClosedPipe(error)) throw error
		})
	} finally {
		await close()
	}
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
	const ffmpeg = toolPath('ffmpeg')
	const signal = stopSignal()
	const settle = groupOf(feed.stream) === 'camera' && !(await isLive(feed, options.scene)) ? SETTLE_S : 0
	const { body, close } = await openFeed(feed, options, log)
	const decoder = Bun.spawn(
		[
			ffmpeg,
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
			timeout: timeoutS * 1000,
			// ffmpeg blocked reading a feed that sends nothing never acts on a SIGTERM (seen: snap hung past its timeout).
			killSignal: 'SIGKILL',
		},
	)
	try {
		const image = await new Response(decoder.stdout).bytes()
		const code = await decoder.exited
		if (signal.aborted) return
		if (code !== 0 || image.length === 0) {
			const why = (await new Response(decoder.stderr).text()).trim()
			throw new Error(
				decoder.signalCode
					? `no frame from ${feedSpec(feed)} within ${timeoutS} s — \`hwio ls\` shows why, or raise --timeout`
					: `ffmpeg could not decode a frame: ${why || `exit ${code}`}`,
			)
		}
		process.stdout.write(image)
	} finally {
		await close()
	}
}

export const watchEvents = async (scene: string, json: boolean) => {
	const signal = stopSignal()
	const text = await sessionEventText(scene)
	const reader = text.getReader()
	signal.addEventListener('abort', () => void reader.cancel(), { once: true })
	let carry = ''
	for (;;) {
		const { done, value = '' } = await reader.read().catch(() => ({ done: true, value: undefined }))
		if (done) return
		const lines = (carry + value).split('\n')
		carry = lines.pop() ?? ''
		for (const line of lines) if (line) console.log(json ? line : formatEvent(SessionEvent.parse(JSON.parse(line))))
	}
}
