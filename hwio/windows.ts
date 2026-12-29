import { dlopen, FFIType, linkSymbols, ptr, read } from 'bun:ffi'
import * as R from 'remeda'
import type { Mode, Platform, Source } from './computer'
import { encoderPicker } from './encoders'
import { ffmpegArgs, ffmpegOutput, PACKED } from './ffmpeg'

const MS_PER_S = 1000
const IID_FACTORY = '770aae78-f26f-4dba-a829-253c83d1b387'
/** Where each method sits in its interface's table (`<dxgi.h>`). */
const SLOT = { release: 2, enumAdapters: 7, enumOutputs: 7, getDesc: 7 } as const
/** `DXGI_OUTPUT_DESC`: the display's name, then where it sits on the desktop. */
const OUTPUT = { bytes: 96, nameBytes: 64, leftAt: 64, topAt: 68 } as const
/** `DEVMODEW`, of which only what a display runs at is read. */
const DEVMODE = { bytes: 220, sizeAt: 68, widthAt: 172, heightAt: 176, fpsAt: 184 } as const
const ENUM_CURRENT_SETTINGS = 0xff_ff_ff_ff
const RRF_RT_REG_SZ = 2
/** The whole computer's settings, then this user's: either turns a camera or mic off. */
const HIVES = [0x80_00_00_02, 0x80_00_00_01]
const CONSENT = String.raw`Software\Microsoft\Windows\CurrentVersion\CapabilityAccessManager\ConsentStore`

/** ffmpeg rounds a frame's time to 1/fps on its way from one thread to the next: multiplied by this, what is lost is under 0.1 ms. */
const CROSSING = 1000

const wide = (text: string) => ptr(Buffer.from(`${text}\0`, 'utf16le'))
const unwide = (bytes: Buffer) => bytes.toString('utf16le').split('\0', 1)[0] ?? ''

/** A GUID as COM reads it: its first three groups little-endian. */
const guid = (id: string) => {
	const bytes = Buffer.from(id.replaceAll('-', ''), 'hex')
	bytes.subarray(0, 4).reverse()
	bytes.subarray(4, 6).reverse()
	bytes.subarray(6, 8).reverse()
	return ptr(bytes)
}

/** Calls the method in `slot` of a COM object, by index when it takes one, its answer written to `out`. */
const call = (object: bigint, slot: number, args: readonly (number | Buffer)[] = []) => {
	const { symbols } = linkSymbols({
		method: {
			ptr: read.u64(read.u64(object), slot * BigUint64Array.BYTES_PER_ELEMENT),
			args: [FFIType.ptr, ...args.map((arg) => (typeof arg === 'number' ? FFIType.u32 : FFIType.ptr))],
			returns: FFIType.i32,
		},
	})
	return symbols.method(object, ...args)
}

/** What `read` makes of each object `make` hands out by index, let go of once read. */
const each = <T>(make: (index: number, out: Buffer) => number, visit: (object: bigint, index: number) => T) => {
	const found: T[] = []
	for (let index = 0; ; index++) {
		const out = Buffer.alloc(BigUint64Array.BYTES_PER_ELEMENT)
		if (make(index, out) !== 0) return found
		const object = out.readBigUInt64LE()
		found.push(visit(object, index))
		call(object, SLOT.release)
	}
}

/** The few Windows calls ffmpeg has no answer for: each screen's place, size and rate, the clock its cameras and mics run on, and what privacy settings allow. */
const system = () => {
	const { symbols: dxgi } = dlopen('dxgi.dll', {
		CreateDXGIFactory1: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
	})
	const { symbols: user } = dlopen('user32.dll', {
		EnumDisplaySettingsW: { args: [FFIType.ptr, FFIType.u32, FFIType.ptr], returns: FFIType.i32 },
	})
	const { symbols: winmm } = dlopen('winmm.dll', { timeGetTime: { args: [], returns: FFIType.u32 } })
	const { symbols: registry } = dlopen('advapi32.dll', {
		RegGetValueW: {
			args: [FFIType.u64, FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr],
			returns: FFIType.i32,
		},
	})
	const modeOf = (display: string): Mode => {
		const mode = Buffer.alloc(DEVMODE.bytes)
		mode.writeUInt16LE(DEVMODE.bytes, DEVMODE.sizeAt)
		user.EnumDisplaySettingsW(wide(display), ENUM_CURRENT_SETTINGS, mode)
		return {
			width: mode.readUInt32LE(DEVMODE.widthAt),
			height: mode.readUInt32LE(DEVMODE.heightAt),
			maxFps: mode.readUInt32LE(DEVMODE.fpsAt),
		}
	}
	const screenOf = (output: bigint, input: string) => {
		const about = Buffer.alloc(OUTPUT.bytes)
		call(output, SLOT.getDesc, [about])
		const name = unwide(about.subarray(0, OUTPUT.nameBytes))
		const isMain = about.readInt32LE(OUTPUT.leftAt) === 0 && about.readInt32LE(OUTPUT.topAt) === 0
		return { input, label: name.replace(/^\\\\\.\\/, ''), isMain, mode: modeOf(name) }
	}
	return {
		/** DirectShow's own clock, to the millisecond (measured). It wraps after 49.7 days, which is exactly 45 wraps of an MPEG-TS time, so the two never part. */
		mediaMs: () => winmm.timeGetTime(),
		/** The main screen first, each named as ffmpeg finds it: `<graphics card>:<its output>`. */
		screens: () => {
			const [cards = []] = each(
				(index, out) => (index === 0 ? dxgi.CreateDXGIFactory1(guid(IID_FACTORY), out) : 1),
				(factory) =>
					each(
						(index, out) => call(factory, SLOT.enumAdapters, [index, out]),
						(adapter, card) =>
							each(
								(index, out) => call(adapter, SLOT.enumOutputs, [index, out]),
								(output, index) => screenOf(output, `${card}:${index}`),
							),
					),
			)
			return R.sortBy(cards.flat(), ({ isMain }) => !isMain)
		},
		/** Whether Windows' privacy settings turn `kind` off: for everyone, for this user, or for desktop apps. */
		denies: (kind: 'webcam' | 'microphone') =>
			HIVES.some((hive) =>
				[kind, String.raw`${kind}\NonPackaged`].some((scope) => {
					const value = Buffer.alloc(64)
					const size = new Uint32Array([value.length])
					registry.RegGetValueW(hive, wide(`${CONSENT}\\${scope}`), wide('Value'), RRF_RT_REG_SZ, null, value, size)
					return unwide(value) === 'Deny'
				}),
			),
	}
}

/** What `-list_devices` prints: `"<name>" (video|audio)`, then the name Windows keeps for the device, the one that tells two alike apart. */
export const parseDshow = (listed: string) =>
	listed
		.matchAll(/\] "(.+)" \((video|audio|none)\)\r?\n.*Alternative name "(.+)"/g)
		.map(([, label = '', kind, id = '']): Source => ({
			kind: kind === 'audio' ? 'mic' : 'camera',
			input: id,
			label,
			id,
		}))
		.toArray()

/** What `-list_options` prints of a camera: `vcodec=<format>` or `pixel_format=<format>`, then the size and rates it does. */
export const parseDshowModes = (listed: string) =>
	R.uniqueWith(
		listed
			.matchAll(/(?:vcodec|pixel_format)=(\w+) +min s=\d+x\d+ fps=([\d.]+) max s=(\d+)x(\d+) fps=([\d.]+)/g)
			.map(([, format, minFps, width, height, maxFps]): Mode => ({
				format,
				width: Number(width),
				height: Number(height),
				minFps: Number(minFps),
				maxFps: Number(maxFps),
			}))
			.toArray(),
		R.isDeepEqual,
	)

export const windows = (): Platform => {
	const { mediaMs, screens, denies } = system()
	return {
		sources: async () => [
			...parseDshow(await ffmpegOutput(['-list_devices', 'true', '-f', 'dshow', '-i', 'dummy'])),
			...screens().map(({ input, label }): Source => ({ kind: 'screen', input, label })),
		],
		modes: async ({ kind, input }) =>
			kind === 'screen'
				? screens()
						.filter((screen) => screen.input === input)
						.map(({ mode }) => mode)
				: parseDshowModes(await ffmpegOutput(['-list_options', 'true', '-f', 'dshow', '-i', `video=${input}`])),
		input: ({ kind, input }, mode) => {
			if (!mode) return { args: ffmpegArgs({ f: 'dshow', audio_buffer_size: 20, i: `audio=${input}` }) }
			const { width, height, fps, format = '' } = mode
			if (kind === 'camera')
				return {
					args: ffmpegArgs({
						f: 'dshow',
						// ffmpeg drops frames past its default 3 MB, less than one raw 1080p picture.
						rtbufsize: width * height * 16,
						// One thread, as ffmpeg's MJPEG decoder holds a frame back for each more.
						threads: 1,
						[PACKED.includes(format) ? 'vcodec' : 'pixel_format']: format,
						video_size: `${width}x${height}`,
						framerate: fps,
						i: `video=${input}`,
					}),
				}
			const [card, output] = input.split(':', 2)
			// `ddagrab` counts from its first frame: that frame's arrival puts the rest on the clock cameras and mics run on.
			const wallToMedia = (Date.now() - mediaMs()) / MS_PER_S
			return {
				args: ffmpegArgs({ init_hw_device: `d3d11va=screen:${card}`, filter_hw_device: 'screen' }),
				// In one thread the three keep up with 43 frames a second at 2560x1664, in three with 60 (measured).
				isRgb: true,
				stages: [
					`ddagrab=output_idx=${output}:framerate=${fps},settb=1/1000000,setpts='st(0,if(eq(N,0),time(0)-T-${wallToMedia},ld(0)));(T+ld(0))*${CROSSING}/TB'`,
					'hwdownload,format=bgra',
					`settb=1/90000,setpts=PTS/${CROSSING}`,
				],
			}
		},
		encoder: encoderPicker(),
		clock: () => {
			const offsetMs = performance.now() - mediaMs()
			return { offsetMs, monotonicOffsetMs: offsetMs, errorMs: 1 }
		},
		access: ({ kind }) => {
			if (kind === 'screen' || !denies(kind === 'mic' ? 'microphone' : 'webcam')) return { allowed: true }
			const page = kind === 'mic' ? 'Microphone' : 'Camera'
			return {
				allowed: false,
				why: `Windows blocks the ${page.toLowerCase()} for desktop apps: turn its switches on in Settings → Privacy & security → ${page}`,
			}
		},
	}
}
