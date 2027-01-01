import * as R from 'remeda'
import type { ClockOffset } from './clock'
import { groupOf, isAudio, MIC, SCREEN, SERVER, SOUND, type Stream, type StreamOptions } from './core'
import type { Chosen, Driver, GroupArgs } from './driver'
import type { Encoder } from './encoders'
import { ffmpegArgs, PACKED } from './ffmpeg'
import { linux } from './linux'
import { mac } from './mac'
import { processGroup, streamFrom, type StreamRun } from './processGroup'
import { type Asker, asker, polled, type Signal, sourcesOf, systemSignals } from './signals'
import { toolPath } from './tools'
import { windows } from './windows'

/** One camera, mic or screen of this computer, or the sound it plays, whole or one app's, as its system lists it; `input` is what ffmpeg opens it by, `id` the one the system knows it by for good. */
export type Source = { kind: 'camera' | 'mic' | 'screen' | 'sound'; input: string; label: string; id?: string }
/** A size a camera or screen streams at, the rates it does there, and how a camera packs it, by ffmpeg's name. */
export type Mode = { width: number; height: number; minFps?: number; maxFps: number; format?: string }

/** What one operating system tells hwio of its own hardware, and how ffmpeg opens it there. */
export type Platform = {
	/** What ffmpeg opens the default camera and mic by, where it knows them; elsewhere the first listed is it. */
	defaultInput?: string
	sources: () => Promise<Source[]>
	/** What a camera or screen offers. */
	modes: (source: Source) => Promise<Mode[]>
	/** The ffmpeg arguments that open `source`, a picture in `mode`, whether its frames come as RGB, and the filters they need first: each stage of those runs in a thread of its own, which takes ffmpeg 7.1. `stdin` is what ffmpeg reads where the system reads the source itself. `close` undoes what opening it took, once ffmpeg ended. */
	input: (
		source: Source,
		mode: (Omit<Mode, 'minFps' | 'maxFps'> & { fps: number }) | undefined,
	) => { args: string[]; isRgb?: boolean; stages?: string[]; stdin?: ReadableStream<Uint8Array>; close?: () => void }
	encoder: (codec: StreamOptions['codec'], bitrate: number) => Promise<Encoder>
	clock: () => ClockOffset
	/** Opens what reads the computer's own signals, a pass a call, until its `close`, which lets go of what it opened; a system hwio reads none on has none. */
	signals?: (ask: Asker) => (() => Signal[] | Promise<Signal[]>) & { close?: () => void }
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

/** Each source under the stream name hwio gives it: screens by number, the main one plain `screen`; the whole sound, listed first, plain `sound`; any other by its own name (`mic-macbook-pro`, `sound-music`), a second of the same name numbered. */
export const nameSources = (sources: readonly Source[]) => {
	const taken = new Map<Stream, number>()
	return sources.map((source) => {
		const isPlain = source.kind === SCREEN || (source.kind === SOUND && !taken.has(SOUND))
		const base = isPlain ? source.kind : [source.kind, slug(source.label)].filter(Boolean).join('-')
		const count = (taken.get(base) ?? 0) + 1
		taken.set(base, count)
		return { ...source, name: count === 1 ? base : `${base}-${count}` }
	})
}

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
	if (isAudio(stream)) {
		const { args, stdin, close } = system.input(source, undefined)
		const sound = ffmpegArgs({
			'c:a': 'aac',
			ar: 48_000,
			...(source.kind === MIC ? { ac: 1, 'b:a': '128k' } : { ac: 2, 'b:a': '256k' }),
		})
		return { command: [...start, ...args, ...sound, ...muxer(stream)], stdin, close }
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
	const { args, isRgb, stages = [], close } = system.input(source, opened)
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
		close,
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

/** A computer's camera doesn't say when its exposure settled: a Mac's opens near black and reaches 90% of its brightness in 250 ms (measured). */
const SETTLE_MS = 500

/** One of this computer's streams, from an ffmpeg of its own. */
const runStream =
	(system: () => Platform): StreamRun =>
	async ({ stream, options, log, signal, onLive, onSettled }) => {
		const { command, chosen, stdin = 'ignore', close } = await planStream(system(), stream, options, log)
		const child = Bun.spawn(command, { stdin, stdout: 'pipe', stderr: 'pipe' })
		const errors = new Response(child.stderr).text()
		let settling: Timer | undefined
		await streamFrom(child, {
			signal,
			silentMs: SILENT_MS,
			stop: () => child.kill(),
			onLive: (port) => {
				onLive(port, chosen)
				if (groupOf(stream) === 'camera') settling = setTimeout(onSettled, SETTLE_MS)
			},
			why: async () => /\[(?:error|fatal)\] (.+)/.exec(await errors)?.[1] ?? `ffmpeg exited ${await child.exited}`,
		}).finally(() => {
			clearTimeout(settling)
			close?.()
		})
	}

/** This computer: its own hardware, through ffmpeg. */
export const computerDriver: Driver = {
	group: (args) => {
		const system = R.once(platform)
		return processGroup(args, { run: runStream(system), clock: () => system().clock() })
	},
	readings: async function* readings(args) {
		const ask = asker(args.rates)
		const [read, system] = [platform().signals?.(ask), systemSignals(ask)]
		const [tell = R.doNothing()] = sourcesOf(1, args.sources)
		try {
			yield* polled(async () => [...((await read?.()) ?? []), ...system()], args, tell)
		} finally {
			read?.close?.()
		}
	},
	hardware: async () => ({
		streams: nameSources(await platform().sources()).map(R.pick(['name', 'label', 'id'])),
	}),
}

/** Reads the clock this computer's streams are stamped on. */
export const computerClock = () => platform().clock
