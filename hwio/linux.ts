import { dlopen, FFIType, ptr } from 'bun:ffi'
import { accessSync, constants } from 'node:fs'
import { readdir, readFile } from 'node:fs/promises'
import * as R from 'remeda'
import type { Mode, Platform, Source } from './computer'
import { encoderPicker } from './encoders'
import { ffmpegArgs, ffmpegOutput } from './ffmpeg'
import { linuxSignals } from './linuxSignals'
import { installHint } from './tools'

/** `<linux/videodev2.h>`' requests, the same on every 64-bit Linux, and the size of the struct each fills. */
const V4L2 = {
	capabilities: { code: 0x80_68_56_00, bytes: 104 },
	formats: { code: 0xc0_40_56_02, bytes: 64 },
	sizes: { code: 0xc0_2c_56_4a, bytes: 44 },
	intervals: { code: 0xc0_34_56_4b, bytes: 52 },
} as const
const VIDEO_CAPTURE = 1
const DISCRETE = 1
const O_RDWR_NONBLOCK = 0x8_02

/** ffmpeg's name for each way a camera packs its picture. */
const FORMATS: Record<string, string> = {
	YUYV: 'yuyv422',
	UYVY: 'uyvy422',
	NV12: 'nv12',
	YU12: 'yuv420p',
	RGB3: 'rgb24',
	BGR3: 'bgr24',
	GREY: 'gray',
	MJPG: 'mjpeg',
	JPEG: 'mjpeg',
	H264: 'h264',
	HEVC: 'hevc',
}

/** Sizes offered of a camera that takes any size up to its largest. */
const USUAL_SIZES = [
	[3840, 2160],
	[1920, 1080],
	[1280, 720],
	[640, 480],
] as const

const ALSA = 'plughw:'
/** Samples as hwio sends them, 20 ms of 16-bit ones at a time: PulseAudio's own choice arrives in far larger lumps. */
const pulse = (channels: number) => ({
	f: 'pulse',
	sample_rate: 48_000,
	channels,
	fragment_size: (48_000 * 2 * channels * 20) / 1000,
})

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes).split('\0', 1)[0] ?? ''

/** Reads what a camera is and does straight from its driver: ffmpeg lists sizes without their rates. */
const v4l2 = () => {
	type Request = (typeof V4L2)[keyof typeof V4L2]
	const { symbols: libc } = dlopen('libc.so.6', {
		open: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
		ioctl: { args: [FFIType.i32, FFIType.u64, FFIType.ptr], returns: FFIType.i32 },
		close: { args: [FFIType.i32], returns: FFIType.i32 },
	})
	const ask = (fd: number, { code, bytes }: Request, ...asked: number[]) => {
		const struct = new Uint32Array(bytes / Uint32Array.BYTES_PER_ELEMENT)
		struct.set(asked)
		return libc.ioctl(fd, code, ptr(struct)) < 0 ? undefined : struct
	}
	/** Each answer to a request that takes an index, until the driver has no more. */
	function* each(fd: number, request: Request, ...asked: number[]) {
		for (let index = 0; ; index++) {
			const struct = ask(fd, request, index, ...asked)
			if (!struct) return
			yield struct
		}
	}
	/** What `read` makes of the open camera at `path`; undefined when this user may not open it. */
	const reading = <T>(path: string, read: (fd: number) => T) => {
		const fd = libc.open(ptr(Buffer.from(`${path}\0`)), O_RDWR_NONBLOCK)
		if (fd < 0) return
		try {
			return read(fd)
		} finally {
			libc.close(fd)
		}
	}
	const sizesOf = (fd: number, pixels: number) =>
		each(fd, V4L2.sizes, pixels).flatMap((struct) => {
			const [type, width = 0, height = 0] = struct.subarray(2)
			if (type === DISCRETE) return [[width, height] as const]
			const [maxWidth = 0, maxHeight = 0] = [struct[4], struct[7]]
			return [[maxWidth, maxHeight] as const, ...USUAL_SIZES.filter(([w, h]) => w < maxWidth && h < maxHeight)]
		})
	/** The shortest interval between frames comes first when a driver gives a range; one that gives none is asked for what nearly every camera does. */
	const fpsOf = (fd: number, pixels: number, width: number, height: number) => {
		const rates = each(fd, V4L2.intervals, pixels, width, height)
			.map((struct) => (struct[6] ?? 0) / (struct[5] ?? 1))
			.toArray()
		return rates.length > 0 ? Math.max(...rates) : 30
	}
	return {
		/** The camera's name, or '' for a node that gives no picture, such as its metadata. */
		name: (path: string) =>
			reading(path, (fd) => {
				const struct = ask(fd, V4L2.capabilities)
				if (!struct || !((struct[22] ?? 0) & VIDEO_CAPTURE)) return ''
				return text(new Uint8Array(struct.buffer, 16, 32))
			}),
		modes: (path: string) =>
			reading(path, (fd) =>
				each(fd, V4L2.formats, VIDEO_CAPTURE)
					.flatMap((struct): Iterable<Mode> => {
						const pixels = struct[11] ?? 0
						const format = FORMATS[text(new Uint8Array(struct.buffer, 44, 4))]
						if (!format) return []
						return sizesOf(fd, pixels).map(([width, height]) => ({
							width,
							height,
							format,
							maxFps: fpsOf(fd, pixels, width, height),
						}))
					})
					.toArray(),
			) ?? [],
	}
}

/** What `ffmpeg -sources pulse` prints of PulseAudio or PipeWire, the default first; a `.monitor` is what a speaker plays, not a mic. */
export const parsePulse = (listed: string) => {
	const [monitors, mics] = R.partition(
		R.sortBy(
			listed.matchAll(/^(?<star>[* ]) (?<input>\S+) \[(?<label>.+)\] \(.*\)$/gm).toArray(),
			({ groups }) => groups?.star !== '*',
		).map(({ groups: { input = '', label = '' } = {} }) => ({ input, label, id: input })),
		({ input }) => input.endsWith('.monitor'),
	)
	const heard = { kind: 'sound', input: '@DEFAULT_MONITOR@', label: 'everything it plays' } as const
	return [...mics.map((mic): Source => ({ kind: 'mic', ...mic })), ...(monitors.length > 0 ? [heard] : [])]
}

/** The mics of a system with no sound server, such as a headless Raspberry Pi, from `/proc/asound/cards` and `/proc/asound/pcm`. */
export const parseAlsa = (cards: string, pcm: string) => {
	const named = new Map(
		cards
			.matchAll(/^ *(?<index>\d+) \[(?<id>\S+) *\]: .*? - (?<label>.+)$/gm)
			.map(({ groups = {} }) => [Number(groups.index), groups]),
	)
	return pcm
		.matchAll(/^(?<card>\d+)-(?<device>\d+): .*: capture \d/gm)
		.flatMap(({ groups = {} }): Source[] => {
			const { id, label } = named.get(Number(groups.card)) ?? {}
			return id && label ? [{ kind: 'mic', input: `${ALSA}CARD=${id},DEV=${Number(groups.device)}`, label }] : []
		})
		.toArray()
}

/** Each screen `xrandr --current` prints, the main one first, with where it sits on the desktop. */
export const parseXrandr = (listed: string) =>
	R.sortBy(
		listed.split(/^(?=\S)/m).flatMap((block) => {
			const found = /^(\S+) connected (primary )?(\d+)x(\d+)\+(\d+)\+(\d+)/.exec(block)
			if (!found) return []
			const [, label = '', primary, width, height, left, top] = found
			// A virtual screen reports 0; 60 is what X runs one at.
			const maxFps = Number(/([\d.]+)\*/.exec(block)?.[1]) || 60
			return { label, primary, at: `${left},${top}`, mode: { width: Number(width), height: Number(height), maxFps } }
		}),
		({ primary }) => !primary,
	)

const screens = async (display: string) =>
	parseXrandr(await new Response(Bun.spawn(['xrandr', '--current'], { stderr: 'ignore' }).stdout).text()).map(
		({ at, ...screen }) => ({ ...screen, input: `${display}+${at}` }),
	)

/** Why this desktop's screen can't be read. */
const screenBlock = () => {
	if (process.env.WAYLAND_DISPLAY)
		return `this desktop runs on Wayland, whose screen hwio can't read yet: log in to an X11 session`
	if (!Bun.which('xrandr')) return installHint('xrandr')
}

const mayOpen = (path: string) => {
	try {
		accessSync(path, constants.R_OK | constants.W_OK)
		return true
	} catch {
		return false
	}
}

const soundCards = (file: 'cards' | 'pcm') => readFile(`/proc/asound/${file}`, 'utf8').catch(() => '')

const listSound = async () => {
	const served = parsePulse(await ffmpegOutput(['-sources', 'pulse']))
	return served.length > 0 ? served : parseAlsa(await soundCards('cards'), await soundCards('pcm'))
}

export const linux = (): Platform => {
	const cameras = v4l2()
	const { DISPLAY: display = '', WAYLAND_DISPLAY: wayland = '' } = process.env

	const listCameras = async () => {
		const nodes = (await readdir('/dev')).filter((name) => /^video\d+$/.test(name))
		const found = await Promise.all(
			R.sortBy(nodes, (node) => Number(node.slice('video'.length))).map(async (node): Promise<Source[]> => {
				const about = `/sys/class/video4linux/${node}`
				// A camera this user may not open is still listed, so `access` can say why.
				const label = cameras.name(`/dev/${node}`) ?? (await readFile(`${about}/name`, 'utf8'))
				if (!label) return []
				const serial = await readFile(`${about}/device/../serial`, 'utf8').catch(() => undefined)
				return [
					{ kind: 'camera', input: `/dev/${node}`, label: label.split(':', 1)[0]?.trim() ?? node, id: serial?.trim() },
				]
			}),
		)
		return found.flat()
	}
	const listScreens = async (): Promise<Source[]> => {
		if (!display && !wayland) return []
		if (screenBlock()) return [{ kind: 'screen', input: '', label: 'screen' }]
		return (await screens(display)).map(({ label, input }) => ({ kind: 'screen', input, label }))
	}

	return {
		sources: async () => (await Promise.all([listCameras(), listScreens(), listSound()])).flat(),
		modes: async ({ kind, input }) =>
			kind === 'screen'
				? (await screens(display)).filter((screen) => screen.input === input).map(({ mode }) => mode)
				: cameras.modes(input),
		input: ({ kind, input }, mode) => {
			if (!mode)
				return {
					args: ffmpegArgs({ ...(input.startsWith(ALSA) ? { f: 'alsa' } : pulse(kind === 'mic' ? 1 : 2)), i: input }),
				}
			const { width, height, fps, format = '' } = mode
			const opened = { framerate: fps, video_size: `${width}x${height}`, i: input }
			if (kind === 'screen') return { args: ffmpegArgs({ f: 'x11grab', ...opened }), isRgb: true }
			// One thread, as ffmpeg's MJPEG decoder holds a frame back for each more; `abs` puts the camera's own capture times on the wall clock.
			return { args: ffmpegArgs({ f: 'v4l2', ts: 'abs', threads: 1, input_format: format, ...opened }) }
		},
		encoder: encoderPicker(),
		signals: (ask) => linuxSignals(ask),
		clock: () => {
			const offsetMs = performance.now() - Date.now()
			return { offsetMs, monotonicOffsetMs: offsetMs, errorMs: 1 }
		},
		access: ({ kind, input }) => {
			const why =
				kind === 'camera' && !mayOpen(input)
					? `this user may not open ${input}: run \`sudo usermod -aG video $USER\`, then log in again`
					: kind === 'screen' && screenBlock()
			return why ? { allowed: false, why } : { allowed: true }
		},
	}
}
