import { messageOf } from '@trenaryja/config'
import { once } from 'node:events'
import { createServer, type Socket } from 'node:net'
import * as R from 'remeda'
import { COMPUTER } from './computerName'
import { isAudio, MIC, SCREEN, SERVER, type Stream, type StreamOptions } from './core'
import { type Chosen, type DeviceGroup, type GroupArgs, RETRY_MS, STOP_GRACE_MS } from './driver'
import type { Encoder } from './encoders'
import { ffmpegArgs, PACKED } from './ffmpeg'
import { linux } from './linux'
import { mac } from './mac'
import { joinOffset, tsPackets } from './mpegts'
import { toolPath } from './tools'
import { windows } from './windows'

/** One camera, mic or screen of this computer, as its system lists it; `input` is what ffmpeg opens it by, `id` the one the system knows it by for good. */
export type Source = { kind: 'camera' | 'mic' | 'screen'; input: string; label: string; id?: string }
/** A size a camera or screen streams at, the rates it does there, and how a camera packs it, by ffmpeg's name. */
export type Mode = { width: number; height: number; minFps?: number; maxFps: number; format?: string }

/** What one operating system tells hwio of its own hardware, and how ffmpeg opens it there. */
export type Platform = {
	/** What ffmpeg opens the default camera and mic by, where it knows them; elsewhere the first listed is it. */
	defaultInput?: string
	sources: () => Promise<Source[]>
	/** What a camera or screen offers. */
	modes: (source: Source) => Promise<Mode[]>
	/** The ffmpeg arguments that open `source`, a picture in `mode`, whether its frames come as RGB, and the filters they need first: each stage of those runs in a thread of its own, which takes ffmpeg 7.1. */
	input: (
		source: Source,
		mode: (Omit<Mode, 'minFps' | 'maxFps'> & { fps: number }) | undefined,
	) => { args: string[]; isRgb?: boolean; stages?: string[] }
	encoder: (codec: StreamOptions['codec'], bitrate: number) => Promise<Encoder>
	clock: DeviceGroup['clock']
	/** Whether the system lets this app use `source`; `why` says what the person must do. */
	access: (source: Source) => { allowed: true; why?: string } | { allowed: false; why: string }
}

const PLATFORMS: Partial<Record<NodeJS.Platform, () => Platform>> = { darwin: mac, linux, win32: windows }

const platform = () => {
	const load = PLATFORMS[process.platform]
	if (!load)
		throw new Error(`hwio reads a computer's own hardware on macOS, Linux and Windows, not ${process.platform}`)
	return load()
}

const slug = (label: string) =>
	label
		.toLowerCase()
		.replaceAll(/\b(?:camera|microphone)\b|\((?:r|tm)\)|['’]/g, '')
		.replaceAll(/[^a-z0-9]+/g, '-')
		.replaceAll(/^-|-$/g, '')

/** Each source under the stream name hwio gives it: screens by number, the main one plain `screen`; a camera or mic by its own name (`mic-macbook-pro`), a second of the same name numbered. */
export const nameSources = (sources: readonly Source[]) => {
	const taken = new Map<Stream, number>()
	return sources.map((source) => {
		const base = source.kind === 'screen' ? SCREEN : [source.kind, slug(source.label)].filter(Boolean).join('-')
		const count = (taken.get(base) ?? 0) + 1
		taken.set(base, count)
		return { ...source, name: count === 1 ? base : `${base}-${count}` }
	})
}

/** This computer's cameras, mics and screens, for `hwio status`. */
export const listSources = async () => nameSources(await platform().sources())

type Bound = Pick<StreamOptions, 'width' | 'height' | 'fps'>
const area = ({ width, height }: Pick<Mode, 'width' | 'height'>) => width * height

/** The mode that gives the most pixels a second within `bound`, a raw one over a packed one that gives the same; when all are bigger, the smallest, to scale down. */
export const pickMode = (modes: readonly Mode[], bound: Bound) => {
	const pace = ({ maxFps }: Mode) => Math.min(maxFps, bound.fps)
	const packing = ({ format = '' }: Mode) => PACKED.indexOf(format)
	const fitting = modes.filter(({ width, height }) => width <= bound.width && height <= bound.height)
	return (
		R.firstBy(fitting, [(mode) => area(mode) * pace(mode), 'desc'], [area, 'desc'], packing) ??
		R.firstBy(modes, area, [pace, 'desc'], packing)
	)
}

/** `mode` opened and encoded within `bound`: scaled to fit, sides even as encoders need, at the fastest rate up to its fps. */
export const fitMode = ({ width, height, minFps = 1, maxFps, format }: Mode, bound: Bound) => {
	const scale = Math.min(1, bound.width / width, bound.height / height)
	const even = (side: number) => Math.floor((side * scale) / 2) * 2
	const fps = Math.min(bound.fps, Math.round(maxFps))
	return {
		opened: { width, height, format, fps: R.clamp(fps, { min: minFps, max: maxFps }) },
		width: even(width),
		height: even(height),
		fps,
	}
}

/** `--bitrate auto`, scaled as `HwioServer` scales a phone's. */
const autoBitrate = ({ width, height, fps }: Bound) =>
	Math.round(((width * height) / (1920 * 1080)) * Math.sqrt(fps / 30) * 4_000_000)

/** Keyframes come this often, as a phone's do. */
const KEYFRAME_S = 2

/** A device silent this long is started over; none tested took over 3.2 s to its first frame. macOS gives a screen to one reader at a time: the next gets silence, not a refusal. */
const SILENT_MS = 8000

/** MPEG-TS as hwio reads a phone's (`mpegts.ts`): a PAT only where a reader can join, every frame's length known, nothing held back. */
const muxer = (stream: Stream) => [
	...ffmpegArgs({
		mpegts_start_pid: SERVER.pid(stream),
		...(isAudio(stream) ? { pat_period: 0.5, pes_payload_size: 0 } : { pat_period: 86_400, omit_video_pes_length: 0 }),
		sdt_period: 86_400,
		flush_packets: 1,
		muxdelay: 0,
		muxpreload: 0,
		f: 'mpegts',
	}),
	'pipe:1',
]

/** The source `stream` names: `camera` and `mic` are the system's defaults. */
const findSource = async ({ defaultInput, sources }: Platform, stream: Stream): Promise<Source> => {
	const isDefault = stream === 'camera' || stream === MIC
	if (isDefault && defaultInput) return { kind: stream, input: defaultInput, label: stream }
	const named = nameSources(await sources())
	const found = named.find(({ kind, name }) => (isDefault ? kind : name) === stream)
	if (!found)
		throw new Error(
			`no ${stream} on this computer: it has ${named.map(({ name }) => name).join(', ') || 'none hwio can use'}`,
		)
	return found
}

/** The ffmpeg command streaming `stream` within `options`, and what a picture comes out as. */
const planStream = async (system: Platform, stream: Stream, options: StreamOptions, log: GroupArgs['log']) => {
	const source = await findSource(system, stream)
	const access = system.access(source)
	if (!access.allowed) throw new Error(access.why)
	if (access.why) log(access.why, { level: 'warning' })
	const start = [toolPath('ffmpeg'), '-hide_banner', '-nostdin', '-nostats', '-loglevel', 'level+error', '-copyts']
	if (source.kind === 'mic') {
		const sound = ffmpegArgs({ 'c:a': 'aac', ac: 1, ar: 48_000, 'b:a': '128k' })
		return { command: [...start, ...system.input(source, undefined).args, ...sound, ...muxer(stream)] }
	}
	const mode = pickMode(await system.modes(source), options)
	if (!mode) throw new Error(`${stream} offers no size to stream`)
	const { opened, ...size } = fitMode(mode, options)
	const chosen: Chosen = {
		...size,
		rates: [size.fps],
		sizes: [{ long: Math.max(size.width, size.height), short: Math.min(size.width, size.height) }],
	}
	const encoder = await system.encoder(options.codec, options.bitrate || autoBitrate(size))
	const { args, isRgb, stages = [] } = system.input(source, opened)
	const isScaled = size.width !== opened.width || size.height !== opened.height
	const scale = [isScaled && `${size.width}:${size.height}`, isRgb && 'out_color_matrix=bt709:out_range=tv']
	const last = [
		stages.at(-1),
		(isScaled || isRgb) && `scale=${scale.filter(R.isTruthy).join(':')}`,
		size.fps < opened.fps && `fps=${size.fps}`,
		encoder.filter ?? 'null',
	]
	const graphs = [...stages.slice(0, -1), last.filter(R.isTruthy).join(',')]
	return {
		chosen,
		command: [
			...start,
			...args,
			...graphs.flatMap((graph, i) => [
				'-filter_complex',
				[i > 0 && `[stage${i}]`, graph, i < graphs.length - 1 && `[stage${i + 1}]`].filter(R.isTruthy).join(''),
			]),
			// After the screen's own card: opened first, NVIDIA's encoder makes Windows refuse the screen of a laptop with two cards.
			...ffmpegArgs(encoder.init ?? {}),
			...ffmpegArgs({
				fps_mode: 'passthrough',
				// MPEG-TS's own, as ffmpeg otherwise rounds each frame's time to the nearest 1/fps.
				enc_time_base: '1/90000',
				...encoder.options,
				bf: 0,
				g: size.fps * KEYFRAME_S,
			}),
			...muxer(stream),
		],
	}
}

/** Gives one stream's packets out on a local port. What came since the last join point waits for the first reader, so it starts there instead of at the next keyframe. */
const serveChunks = async () => {
	const readers = new Set<Socket>()
	let waiting: Uint8Array[] = []
	const server = createServer((socket) => {
		for (const chunk of waiting.splice(0)) socket.write(chunk)
		readers.add(socket)
		socket.on('error', () => socket.destroy())
		socket.on('close', () => readers.delete(socket))
	})
	await once(server.listen(0, '127.0.0.1'), 'listening')
	const address = server.address()
	if (!address || typeof address === 'string') throw new Error('no local port to serve a stream on')
	return {
		port: address.port,
		write: tsPackets((packets) => {
			for (const socket of readers) socket.write(packets)
			if (readers.size > 0) return
			const at = joinOffset(packets)
			if (at >= 0) waiting = [packets.subarray(at)]
			else if (waiting.length > 0) waiting.push(packets)
		}),
		close: () => {
			for (const socket of readers) socket.destroy()
			server.close()
		},
	}
}

/** Runs `command` until it exits or `signal` aborts, its output on a local port `onLive` hears of with its first bytes; throws what ffmpeg said went wrong. */
const runCommand = async (command: string[], signal: AbortSignal, onLive: (port: number) => void) => {
	const served = await serveChunks()
	const child = Bun.spawn(command, { stdin: 'ignore', stdout: 'pipe', stderr: 'pipe' })
	const stop = () => {
		child.kill()
		const timer = setTimeout(() => child.kill('SIGKILL'), STOP_GRACE_MS)
		void child.exited.finally(() => clearTimeout(timer))
	}
	const silent = new AbortController()
	const silence = setTimeout(() => silent.abort(), SILENT_MS)
	const ending = AbortSignal.any([signal, silent.signal])
	ending.addEventListener('abort', stop, { once: true })
	if (ending.aborted) stop()
	const errors = new Response(child.stderr).text()
	try {
		let live = false
		for await (const chunk of child.stdout) {
			silence.refresh()
			if (!live) onLive(served.port)
			live = true
			served.write(chunk)
		}
		if (silent.signal.aborted)
			throw new Error(`sent nothing for ${SILENT_MS / 1000} s: another program may be holding it`)
		const said = /\[(?:error|fatal)\] (.+)/.exec(await errors)?.[1]
		throw new Error(said ?? `ffmpeg exited ${await child.exited}`)
	} finally {
		clearTimeout(silence)
		ending.removeEventListener('abort', stop)
		served.close()
		await child.exited
	}
}

/** This computer's own hardware as a device: one ffmpeg per stream, so turning one on or off never touches another. */
export const computerGroup = ({
	options,
	log,
	onState,
	onRefused,
}: Pick<GroupArgs, 'options' | 'log' | 'onState' | 'onRefused'>): DeviceGroup => {
	const ports = new Map<Stream, number>()
	const running = new Map<Stream, { asked: object; controller: AbortController; done: Promise<void> }>()
	let system: Platform | undefined

	const keepStreaming = async (stream: Stream, asked: StreamOptions, signal: AbortSignal) => {
		const aborted = new Promise<void>((resolve) => {
			signal.addEventListener('abort', () => resolve(), { once: true })
		})
		const said = new Set<string>()
		const logOnce: GroupArgs['log'] = (line, fields) => {
			if (!said.has(line)) log(line, { stream, ...fields })
			said.add(line)
		}
		let delay = RETRY_MS.first
		const stopped = () => signal.aborted
		const live = (port: number, chosen: Chosen | undefined) => {
			ports.set(stream, port)
			delay = RETRY_MS.first
			said.clear()
			onState([stream], { state: 'live', serial: COMPUTER, chosen: new Map(chosen && [[stream, chosen]]) })
		}
		onState([stream], { state: 'starting' })
		while (!signal.aborted) {
			try {
				system ??= platform()
				const { command, chosen } = await planStream(system, stream, asked, logOnce)
				await runCommand(command, signal, (port) => live(port, chosen))
			} catch (error) {
				if (stopped()) break
				logOnce(messageOf(error), { level: 'error' })
				onState([stream], { state: 'retrying', error: messageOf(error), retryInMs: delay })
			} finally {
				ports.delete(stream)
			}
			await Promise.race([Bun.sleep(delay), aborted])
			delay = Math.min(delay * 2, RETRY_MS.max)
		}
		onState([stream], { state: 'stopped' })
	}

	const set: DeviceGroup['set'] = async (streams) => {
		const within = options(streams)
		const asked = R.pick(within, ['width', 'height', 'fps', 'bitrate', 'codec'])
		const ending = [...running].filter(
			([stream, run]) => !streams.includes(stream) || !R.isDeepEqual<object>(run.asked, asked),
		)
		for (const [stream, { controller }] of ending) {
			controller.abort()
			running.delete(stream)
		}
		const ended = Promise.all(ending.map(([, { done }]) => done))
		const starting = streams.filter((stream) => !running.has(stream))
		for (const stream of starting) {
			const controller = new AbortController()
			const done = ended.then(() => keepStreaming(stream, within, controller.signal))
			running.set(stream, { asked, controller, done })
		}
		await ended
	}

	return {
		id: COMPUTER,
		control: (line) => {
			const [verb, stream, ...rest] = line.split(' ')
			if (verb !== 'set' || !stream) return false
			const settings = rest.slice(2)
			log(`${settings.join(' ')}: this computer's cameras take no settings from hwio yet`, { stream, level: 'warning' })
			for (const setting of settings) {
				const [key = '', wire = ''] = setting.split('=', 2)
				onRefused([stream], { key, wire })
			}
			return false
		},
		clock: () => (ports.size > 0 ? system?.clock() : undefined),
		port: (stream) => ports.get(stream),
		set,
		close: () => set([]),
	}
}
