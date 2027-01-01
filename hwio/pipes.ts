import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { STOP_SIGNALS } from './adb'
import { CLOCK } from './clock'
import { deviceReadings } from './computed'
import { computerClock } from './computer'
import { COMPUTER } from './computerName'
import { controlSession, readingsFromSession, sessionEventsFrom, sessionRunning, streamFromSession } from './control'
import {
	AUTO,
	type Feed,
	feedSpec,
	groupOf,
	isAudio,
	LOCAL,
	parseStreamOptions,
	SERVER,
	SNAP_FORMATS,
	SNAP_OPTIONS,
	type Stream,
	type UpOptions,
} from './core'
import type { Devices } from './devices'
import type { Log } from './log'
import { tsDemuxer } from './mpegts'
import { startSession } from './session'
import { parseRates, type Reading } from './signals'
import { formatEvent, type SessionStatus } from './status'
import { assertUnheld, photoOf } from './still'
import { toolPath } from './tools'

const statusIn = ({ feeds }: SessionStatus, feed: Feed) =>
	feeds.find((status) => feedSpec(status.feed) === feedSpec(feed))

/** Aborts on Ctrl+C, a kill, or the terminal closing: each pipe verb still cleans up after it. */
export const stopSignal = () => {
	const controller = new AbortController()
	for (const signal of STOP_SIGNALS) process.once(signal, () => controller.abort())
	return controller.signal
}

/** What a pipe verb reads its feed with: the feed's device's options, every device, and where to log. */
export type PipeSetup = { options: UpOptions; devices: Devices; log: Log }

/** Says of a feed being opened what another hwio reading it needs: the size it streams at (`SERVER.chosen`) and that its camera's exposure settled (`SERVER.settled`), or why it doesn't stream. */
const tellReader = async (
	feed: Feed,
	status: () => SessionStatus | Promise<SessionStatus>,
	{ log, signal }: { log: Log; signal: AbortSignal },
) => {
	let told = false
	while (!signal.aborted) {
		const { state, error, chosen, settled } = statusIn(await status(), feed) ?? {}
		if (error) return void log(error, { level: 'error' })
		if (state === 'live' && !told) {
			told = true
			if (chosen) log(`${feed.stream} ${chosen.width}x${chosen.height} ${chosen.fps}fps`)
		}
		if (told && settled) return void log(`${feed.stream} settled`)
		if (told && groupOf(feed.stream) !== 'camera') return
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
		const status = () => controlSession(port)
		if (tell) void tellReader(feed, status, { log, signal }).catch(() => {})
		const body = streamFromSession(port, feed, sound, signal)
		return { body, status, close: () => body.then((video) => video.cancel()).catch(() => {}) }
	}
	const stream = parseStreamOptions(options, AUTO)
	const session = startSession({ devices, options: () => stream, log })
	const body = session.stream(feed, { sound })
	if (tell) void tellReader(feed, session.status, { log, signal })
	return {
		body,
		status: session.status,
		close: async () => {
			await body.then((video) => video.cancel()).catch(() => {})
			await session.close()
		},
	}
}

/** Whether `feed`'s picture is worth keeping yet: its camera's exposure settled, or a backup's shows in its place. Throws why it never will be. */
const isSettled = async (feed: Feed, status: () => SessionStatus | Promise<SessionStatus>) => {
	const { state, error, settled, showing } = statusIn(await status(), feed) ?? {}
	if (state === 'failed') throw new Error(error)
	return Boolean(settled ?? showing) || (state === 'live' && groupOf(feed.stream) !== 'camera')
}

/** `opening`'s picture whole, once `ready`, and how many seconds into it the newest frame is: frames can arrive in a burst, so the clock here doesn't say. */
const heldUntil = async (
	opening: Promise<ReadableStream<Uint8Array>>,
	{ stream, ready, signal }: { stream: Stream; ready: () => Promise<boolean>; signal: AbortSignal },
) => {
	const seenUs: number[] = []
	const write = tsDemuxer(SERVER.pid(stream), true, ({ ptsUs }) => void seenUs.push(ptsUs))
	const holding = opening.then((body) => {
		const [held, flowing] = body.tee()
		void flowing.pipeTo(new WritableStream({ write }), { signal }).catch(() => {})
		return held
	})
	const waiting = async () => {
		while (!(await ready()) || seenUs.length === 0) {
			await Bun.sleep(50)
			signal.throwIfAborted()
		}
	}
	const [held] = await Promise.all([holding, waiting()])
	const [firstUs = 0] = seenUs
	return { held, earlyS: Math.max(0, (seenUs.at(-1) ?? 0) - firstUs) / 1e6 }
}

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

/** `hwio cat|snap <device>:sensors`: each reading a JSON line on stdout (`Reading`), pass after pass until Ctrl+C or the reader closes; `once`, one pass. Through the `hwio up` running on `options.port` when there is one, which reads a device once for all its readers and dates by its own `--time`. */
export const catReadings = async (device: string, once: boolean, { options, devices }: PipeSetup) => {
	const signal = stopSignal()
	const port = Number(options.port)
	const shared = await sessionRunning(port)
	const readings = shared ? undefined : deviceReadings(devices, options.time)
	try {
		const lines = readings
			? Readable.from(readings.read(device, parseRates(options.every), { once, signal })).map((pass: Reading[]) =>
					pass.map((reading) => `${JSON.stringify(reading)}\n`).join(''),
				)
			: Readable.from(readingsFromSession(port, { device, every: options.every, once }, signal))
		await pipeline(lines, process.stdout, { signal })
	} catch (error) {
		if (!signal.aborted && !isClosedPipe(error)) throw error
	} finally {
		await readings?.close()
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
		await body.then((video) => pipeline(Readable.fromWeb(video), process.stdout, { signal })).finally(close)
	} catch (error) {
		if (!signal.aborted && !isClosedPipe(error)) throw error
	} finally {
		over.abort()
	}
}

/** The first picture of `body`, MPEG-TS, `earlyS` seconds in, as ffmpeg writes a `format`; fails once `signal` aborts. */
const decodeFrame = async (
	body: ReadableStream<Uint8Array>,
	{ format, earlyS, signal }: { format: (typeof SNAP_FORMATS.frame)[number]; earlyS: number; signal: AbortSignal },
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
			String(earlyS),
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

const parseTimeout = (timeout: string) => {
	const timeoutS = Number(timeout)
	if (!(timeoutS > 0)) throw new Error(`bad --timeout "${timeout}": seconds, above 0`)
	// Under a flickering light an exposure may never settle: past half the time a picture beats none.
	return { timeoutS, patienceMs: Math.round(timeoutS * 500) }
}

/** The picture `take` resolves to, on stdout: nothing on Ctrl+C, and `late` as the error once `timeoutS` is up. */
const printPicture = async (
	{ timeoutS, late }: { timeoutS: number; late: string },
	take: (signal: AbortSignal) => Promise<Uint8Array>,
) => {
	const stopped = stopSignal()
	const overdue = AbortSignal.timeout(timeoutS * 1000)
	try {
		process.stdout.write(await take(AbortSignal.any([stopped, overdue])))
	} catch (error) {
		if (stopped.aborted) return
		throw overdue.aborted ? new Error(late, { cause: error }) : error
	}
}

export const snapFeed = async (
	feed: Feed,
	{ format, timeout }: { format: string; timeout: string },
	setup: PipeSetup,
) => {
	if (isAudio(feed.stream)) throw new Error(`snap takes a picture feed (a camera, lens or screen), not ${feed.stream}`)
	const known = SNAP_FORMATS.frame.find((name) => name === format)
	if (!known) throw new Error(`bad --format "${format}": ${SNAP_OPTIONS.format.help}`)
	const { timeoutS, patienceMs } = parseTimeout(timeout)
	const late = `no frame from ${feedSpec(feed)} within ${timeoutS} s — \`hwio ls\` shows why, or raise --timeout`
	await printPicture({ timeoutS, late }, async (signal) => {
		const patience = AbortSignal.timeout(patienceMs)
		const done = new AbortController()
		const reading = AbortSignal.any([signal, done.signal])
		const { body, status, close } = await openFeed(feed, setup, { signal: reading })
		const ready = async () => (await isSettled(feed, status)) || patience.aborted
		return heldUntil(body, { stream: feed.stream, ready, signal: reading })
			.then(({ held, earlyS }) => decodeFrame(held, { format: known, earlyS, signal }))
			.finally(() => {
				done.abort()
				return close()
			})
	})
}

/** `hwio snap --photo`: the phone camera's own full-sensor photo on stdout, from a run of its own (`photoOf`). Turned by `orient`, a flag typed, else as the running session has the phone (`hwio orient`), else by its options. */
export const snapPhoto = async (
	feed: Feed,
	{ format, timeout, orient }: { format: string; timeout: string; orient?: string },
	{ options, devices, log }: PipeSetup,
) => {
	const { timeoutS, patienceMs } = parseTimeout(timeout)
	const port = Number(options.port)
	const session = (await sessionRunning(port)) ? await controlSession(port) : undefined
	const turned = orient ?? session?.orient[feed.phone] ?? options.orient
	const { args, take } = photoOf(feed, devices.driverOf(feed.phone), { format, orient: turned, patienceMs })
	if (session) assertUnheld(feed, session, port)
	const late = `no photo from ${feedSpec(feed)} within ${timeoutS} s: raise --timeout`
	await printPicture({ timeoutS, late }, (signal) => take({ ...args, log, signal }))
}

export const watchEvents = async (port: number, json: boolean) => {
	for await (const event of sessionEventsFrom(port, stopSignal()))
		console.log(json ? JSON.stringify(event) : formatEvent(event))
}
