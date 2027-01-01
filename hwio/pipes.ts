import { createInterface } from 'node:readline'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { STOP_SIGNALS } from './adb'
import { CLOCK } from './clock'
import { deviceReadings } from './computed'
import { computerClock } from './computer'
import { COMPUTER } from './computerName'
import {
	type Along,
	controlSession,
	photoFromSession,
	readingsFromSession,
	sessionEventsFrom,
	sessionRunning,
	streamFromSession,
} from './control'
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
import type { Within } from './driver'
import { warnUnapplied } from './flags'
import type { Log } from './log'
import { needsLeave } from './macSignals'
import { tsDemuxer } from './mpegts'
import { oneOf } from './oneOf'
import { startSession } from './session'
import { asksAny, parseRates, passMsOf, READINGS_OPTION, SENSORS } from './signals'
import { type FeedStatus, formatEvent, isBusy, letGo, type SessionStatus } from './status'
import { BUSY_STEP, heldBy, photoOf } from './still'
import { toolPath } from './tools'

const statusIn = ({ feeds }: SessionStatus, feed: Feed) =>
	feeds.find((status) => feedSpec(status.feed) === feedSpec(feed))

/** Aborts on Ctrl+C, a kill, or the terminal closing: each pipe verb still cleans up after it. */
export const stopSignal = () => {
	const controller = new AbortController()
	for (const signal of STOP_SIGNALS) process.once(signal, () => controller.abort())
	return controller.signal
}

/** What a pipe verb reads its feed with: the feed's device's options, those of them `typed` as flags, every device, and where to log. */
export type PipeSetup = { options: UpOptions; typed: Partial<UpOptions>; devices: Devices; log: Log }

/** What opening a feed needs of `PipeSetup`. */
type FeedSetup = Omit<PipeSetup, 'devices'> & { devices: Pick<Devices, 'driverOf' | 'isPhone' | 'known' | 'signals'> }

/** Whether `command` reading `feed` must first become macOS's app: it needs a leave (`needsLeave`), and this process does the reading, no `hwio up` running. */
export const readsAsApp = async (command: 'cat' | 'url' | 'snap', feed: Feed, { options, devices }: PipeSetup) =>
	command !== 'url' &&
	needsLeave(feed, { every: options.every, readings: command === 'cat' ? options.readings : 'off' }, devices) &&
	!(await sessionRunning(Number(options.port)))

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

/** `feed` as MPEG-TS, with what comes `Along`: through the `hwio up` running on `options.port` when there is one, sharing its stream, else from a session of this process's own, which with `health` reads its phone's heat and camera-service memory while it streams. `close` ends the read, and the session when it's this process's. */
const openFeed = async (
	feed: Feed,
	{ options, typed, devices, log }: FeedSetup,
	{
		sound = false,
		readings: along = READINGS_OPTION.default,
		tell = false,
		health = false,
		signal,
	}: Partial<Along> & { tell?: boolean; health?: boolean; signal: AbortSignal },
) => {
	const port = Number(options.port)
	if (await sessionRunning(port)) {
		const status = () => controlSession(port)
		if (tell) void tellReader(feed, status, { log, signal }).catch(() => {})
		// Not to another hwio, which types every option and would take the warning for why the stream ended.
		else warnUnapplied('feed', { typed, options, log })
		const body = streamFromSession(port, feed, { sound, readings: along }, signal)
		return { body, status, shared: true, close: () => body.then((video) => video.cancel()).catch(() => {}) }
	}
	const stream = parseStreamOptions(options, AUTO)
	const carried = parseRates(along)
	// For health alone `--time` is not asked: it is judged by its values, and no one sees when they were read.
	const time = asksAny(carried) ? options.time : 'none'
	const readings = health
		? deviceReadings(devices, time, (line, phone) => log(line, { level: 'warning', phone }))
		: undefined
	const session = startSession({ devices, options: () => stream, readings, log })
	const body = session.stream(feed, { sound, readings: carried })
	if (tell) void tellReader(feed, session.status, { log, signal })
	return {
		body,
		status: session.status,
		shared: false,
		close: async () => {
			await body.then((video) => video.cancel()).catch(() => {})
			await session.close()
			await readings?.close()
		},
	}
}

/** Whether `feed`'s picture is worth keeping yet: its camera's exposure settled, or a backup's shows in its place. Throws why it never will be. */
const isSettled = (feed: Feed, { state, error, settled, showing }: Partial<FeedStatus> = {}) => {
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

/** `device`'s readings, a JSON line each (`Reading`), through the `hwio up` running on `options.port` when there is one, which reads a device once for all its readers and dates by its own `--time`. */
const readingLines = async function* readingLines(
	device: string,
	{ once, signal, onWait }: { once: boolean; signal: AbortSignal; onWait?: Within['onWait'] },
	{ options, typed, devices, log }: PipeSetup,
) {
	const port = Number(options.port)
	if (await sessionRunning(port)) {
		warnUnapplied('feed', { typed, options, log })
		// The session doesn't say when its pass's wait starts.
		if (once) onWait?.(passMsOf(parseRates(options.every)))
		return yield* readingsFromSession(port, { device, every: options.every, once }, signal)
	}
	const readings = deviceReadings(devices, options.time)
	try {
		for await (const pass of readings.read(device, parseRates(options.every), { once, signal }))
			yield pass.map((reading) => `${JSON.stringify(reading)}\n`).join('')
	} finally {
		await readings.close()
	}
}

/** `hwio cat <device>:sensors`: its readings on stdout, pass after pass until Ctrl+C or the reader closes. */
export const catReadings = async (device: string, setup: PipeSetup) => {
	const signal = stopSignal()
	try {
		await pipeline(Readable.from(readingLines(device, { once: false, signal }, setup)), process.stdout, { signal })
	} catch (error) {
		if (!signal.aborted && !isClosedPipe(error)) throw error
	}
}

/** `hwio cat`: `feed` as MPEG-TS on stdout, a picture with its sound (`soundOf`) unless `mute`, and the `--readings` asked; survives phone restarts. With `clock`, a hwio on another computer reads it, without them: told the feed's size and this computer's clock, gone once stdin ends. Refuses a terminal: binary video there garbles it. */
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
		const readings = clock ? READINGS_OPTION.default : setup.options.readings
		const { body, close } = await openFeed(feed, setup, { sound: !mute, readings, tell: clock, health: true, signal })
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

/** A signal that aborts `ms` from now, later by the longest wait told to `onWait` before then: waits run side by side. */
const limitOf = (ms: number) => {
	const over = new AbortController()
	const abort = () => over.abort()
	// Not `setTimeout`, which fires at once past 2^31 ms: a huge `--timeout` would end as it began.
	const first = AbortSignal.timeout(ms)
	let waitedMs = 0
	first.addEventListener('abort', () => {
		if (waitedMs) AbortSignal.timeout(waitedMs).addEventListener('abort', abort)
		else abort()
	})
	const onWait = (waitMs: number) => {
		if (!first.aborted) waitedMs = Math.max(waitedMs, waitMs)
	}
	return { signal: over.signal, onWait, waitedS: () => waitedMs / 1000 }
}

/** What `take` resolves to (a picture, a pass of readings), on stdout: nothing on Ctrl+C, and once `timeoutS` is up, not counting a wait `take` told, `late` as the error, of the last step it told (`first` until it tells one). */
const printTaken = async (
	{ timeoutS, first, late }: { timeoutS: number; first: string; late: (step: string, waitedS: number) => string },
	take: (within: Within) => Promise<Uint8Array | string>,
) => {
	const stopped = stopSignal()
	const limit = limitOf(timeoutS * 1000)
	const overdue = limit.signal
	let step = first
	const onStep = (next: string) => {
		// What stopping starts afterwards is not what took the time.
		if (!overdue.aborted) step = next
	}
	try {
		const taken = await take({ deadline: AbortSignal.any([stopped, overdue]), onStep, onWait: limit.onWait })
		// Not `stdout.write`, whose closed pipe no `catch` hears.
		await pipeline(Readable.from([taken]), process.stdout)
	} catch (error) {
		if (stopped.aborted || isClosedPipe(error)) return
		throw overdue.aborted ? new Error(late(step, limit.waitedS()), { cause: error }) : error
	}
}

/** `devices` whose every stream and reading is held to `within`. */
const heldTo = (devices: Devices, within: Within): Devices => ({
	...devices,
	driverOf: (device: string) => {
		const driver = devices.driverOf(device)
		return {
			...driver,
			group: (args) => driver.group({ ...args, within }),
			readings: (args) => driver.readings({ ...args, onStep: within.onStep, onWait: within.onWait }),
		}
	},
})

/** Follows a feed's status for whether another app has its camera, returned: while one does, that is the step told to `onStep`, in place of `first`, and `log` gets the feed's own word for it, then how long it was once that app lets go. */
const busyTeller = (first: string, { onStep, log }: { onStep: Within['onStep']; log?: Log }) => {
	let busy = false
	return (status?: FeedStatus) => {
		const was = busy
		busy = isBusy(status)
		if (busy !== was) onStep(busy ? BUSY_STEP : first)
		if (busy && !was && status?.error) log?.(status.error)
		if (was && !busy && status?.freed) log?.(letGo(status.freed))
		return busy
	}
}

/** What a picture's timeout says: what it was still at, and the repair, `otherwise` unless another app has the camera. */
const pictureLate =
	({ what, timeoutS, otherwise }: { what: string; timeoutS: number; otherwise: string }) =>
	(step: string) =>
		`no ${what} within ${timeoutS} s, still ${step}${step === BUSY_STEP ? ': close that app, or raise --timeout' : otherwise}`

/** `hwio snap <device>:sensors`: one pass of its readings on stdout, within `timeout` seconds besides the pass's own `--every` wait. */
export const snapReadings = async (device: string, timeout: string, setup: PipeSetup) => {
	const { timeoutS } = parseTimeout(timeout)
	const late = (step: string, waitedS: number) =>
		`no reading from ${device}:${SENSORS} within ${timeoutS} s${waitedS ? ` besides its ${waitedS} s pass` : ''}, still ${step}: raise --timeout`
	await printTaken({ timeoutS, first: 'reading', late }, async (within) => {
		const signal = within.deadline
		const limited = { ...setup, devices: heldTo(setup.devices, within) }
		const text = (
			await Array.fromAsync(readingLines(device, { once: true, signal, onWait: within.onWait }, limited))
		).join('')
		// A driver may end quietly when aborted; a pass that did come is kept, however long the cleanup took.
		if (!text) signal.throwIfAborted()
		return text
	})
}

export const snapFeed = async (
	feed: Feed,
	{ format, timeout }: { format: string; timeout: string },
	setup: PipeSetup,
) => {
	if (isAudio(feed.stream)) throw new Error(`snap takes a picture feed (a camera, lens or screen), not ${feed.stream}`)
	const known = oneOf('--format', format, SNAP_FORMATS.frame, SNAP_OPTIONS.format.help)
	const { timeoutS, patienceMs } = parseTimeout(timeout)
	const late = pictureLate({
		what: `frame from ${feedSpec(feed)}`,
		timeoutS,
		otherwise: ' — `hwio ls` shows why, or raise --timeout',
	})
	const first = 'waiting for a frame'
	await printTaken({ timeoutS, first, late }, async (within) => {
		const signal = within.deadline
		const endMs = performance.now() + 2 * patienceMs
		const done = new AbortController()
		const reading = AbortSignal.any([signal, done.signal])
		const limited = { ...setup, devices: heldTo(setup.devices, within) }
		const { body, status, shared, close } = await openFeed(feed, limited, { signal: reading })
		// This process's own session logs the phone's word itself.
		const tellBusy = busyTeller(first, { onStep: within.onStep, log: shared ? setup.log : undefined })
		let freeMs = performance.now()
		const ready = async () => {
			const now = statusIn(await status(), feed)
			if (tellBusy(now)) freeMs = performance.now()
			return isSettled(feed, now) || performance.now() > (freeMs + endMs) / 2
		}
		return heldUntil(body, { stream: feed.stream, ready, signal: reading })
			.then(({ held, earlyS }) => decodeFrame(held, { format: known, earlyS, signal }))
			.finally(() => {
				done.abort()
				return close()
			})
	})
}

/** `hwio snap --photo`: the phone camera's own full-sensor photo on stdout, from the running session where it streams that lens, else from a run of its own (`photoOf`). Turned by `orient`, a flag typed, else as the running session has the phone (`hwio orient`), else by its options. */
export const snapPhoto = async (
	feed: Feed,
	{ format, timeout, orient }: { format: string; timeout: string; orient?: string },
	{ options, typed, devices, log }: PipeSetup,
) => {
	const { timeoutS, patienceMs } = parseTimeout(timeout)
	const port = Number(options.port)
	const session = (await sessionRunning(port)) ? await controlSession(port) : undefined
	const turned = orient ?? session?.orient[feed.phone] ?? options.orient
	const { args, take } = photoOf(feed, devices.driverOf(feed.phone), { format, orient: turned, patienceMs })
	const streamed = session && heldBy(feed, session, port)
	if (streamed) warnUnapplied('photo', { typed, options, log })
	const late = pictureLate({ what: `photo from ${feedSpec(feed)}`, timeoutS, otherwise: ': raise --timeout' })
	const first = streamed ? 'waiting for it from the running `hwio up`' : 'finding the phone'
	await printTaken({ timeoutS, first, late }, async ({ deadline: signal, onStep }) => {
		if (!streamed) return take({ ...args, log, signal, onStep })
		const over = new AbortController()
		const tellBusy = busyTeller(first, { onStep, log })
		const following = async () => {
			while (!signal.aborted && !over.signal.aborted) {
				tellBusy(statusIn(await controlSession(port), feed))
				await Bun.sleep(100)
			}
		}
		void following().catch(() => {})
		return photoFromSession(port, feed.phone, args, { log, signal }).finally(() => over.abort())
	})
}

export const watchEvents = async (port: number, json: boolean) => {
	for await (const event of sessionEventsFrom(port, stopSignal()))
		console.log(json ? JSON.stringify(event) : formatEvent(event))
}
