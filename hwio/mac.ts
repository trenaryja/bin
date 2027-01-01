import { dlopen, FFIType, ptr } from 'bun:ffi'
import * as R from 'remeda'
import type { Mode, Platform, Source } from './computer'
import { ffmpegArgs, ffmpegOutput } from './ffmpeg'
import { macSignals } from './macSignals'
import { macSound } from './macSound'
import { type Objc, objc } from './objc'

const NS_PER_MS = 1_000_000
const MS_PER_S = 1000
/** `<mach clock ids>`' `CLOCK_UPTIME_RAW`: the host clock AVFoundation stamps every frame and sample on. */
const CLOCK_UPTIME_RAW = 8
/** More displays than any Mac drives: `CGGetActiveDisplayList` fills at most this many. */
const MAX_DISPLAYS = 32

/** The most bits/s the encoders start at in low-delay mode, the same from 360p to 4K60 (measured, Apple silicon): above it they encode nothing. */
const MAX_BITRATE = { h264: 300_000_000, hevc: 2_000_000_000 }

/** The few macOS calls ffmpeg has no answer for: the host clock, each display's size and rate, and what macOS lets this app use. */
const system = ({ send, classOf, nsString }: Objc) => {
	const { symbols: libc } = dlopen('/usr/lib/libSystem.B.dylib', {
		clock_gettime_nsec_np: { args: [FFIType.i32], returns: FFIType.u64 },
	})
	const { symbols: graphics } = dlopen('/System/Library/Frameworks/CoreGraphics.framework/CoreGraphics', {
		CGGetActiveDisplayList: { args: [FFIType.u32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
		CGDisplayCopyDisplayMode: { args: [FFIType.u32], returns: FFIType.ptr },
		CGDisplayModeGetPixelWidth: { args: [FFIType.ptr], returns: FFIType.u64 },
		CGDisplayModeGetPixelHeight: { args: [FFIType.ptr], returns: FFIType.u64 },
		CGDisplayModeGetRefreshRate: { args: [FFIType.ptr], returns: FFIType.f64 },
		CGDisplayModeRelease: { args: [FFIType.ptr], returns: FFIType.void },
		CGPreflightScreenCaptureAccess: { args: [], returns: FFIType.bool },
		CGRequestScreenCaptureAccess: { args: [], returns: FFIType.bool },
	})
	return {
		uptimeMs: () => Number(libc.clock_gettime_nsec_np(CLOCK_UPTIME_RAW)) / NS_PER_MS,
		/** In ffmpeg's order, the main display first. */
		displays: () => {
			const ids = new Uint32Array(MAX_DISPLAYS)
			const count = new Uint32Array(1)
			graphics.CGGetActiveDisplayList(MAX_DISPLAYS, ptr(ids), ptr(count))
			return Array.from(ids.subarray(0, count[0]), (id) => {
				const mode = graphics.CGDisplayCopyDisplayMode(id)
				const display = {
					width: Number(graphics.CGDisplayModeGetPixelWidth(mode)),
					height: Number(graphics.CGDisplayModeGetPixelHeight(mode)),
					// Some displays report 0; 60 is what macOS runs those at.
					maxFps: graphics.CGDisplayModeGetRefreshRate(mode) || 60,
				}
				graphics.CGDisplayModeRelease(mode)
				return display
			})
		},
		/** `AVAuthorizationStatus`: 0 not asked yet, 1 restricted, 2 denied, 3 allowed. */
		mediaAccess: (media: 'vide' | 'soun') =>
			Number(send(classOf('AVCaptureDevice'), 'authorizationStatusForMediaType:', nsString(media))),
		/** Asks for it, once ever, when it isn't allowed. */
		screenAccess: () => graphics.CGPreflightScreenCaptureAccess() || graphics.CGRequestScreenCaptureAccess(),
	}
}

/** What `-list_devices` prints: cameras, then `Capture screen <n>` rows, then mics under their own heading. */
export const parseDevices = (text: string): Source[] => {
	let audio = false
	return text.split('\n').flatMap((line): Source[] => {
		if (/AVFoundation (?:video|audio) devices:/.test(line)) audio = line.includes('audio devices:')
		const [, index, described] = /\] \[(\d+)\] (.+)$/.exec(line) ?? []
		if (index === undefined || described === undefined) return []
		const [name = '', uid] = described.split('[uid:', 2)
		const label = name.trim()
		const screen = !audio && /^Capture screen \d+$/.test(label)
		return [
			{
				kind: audio ? 'mic' : screen ? 'screen' : 'camera',
				input: screen ? label : index,
				label,
				id: uid?.split(']', 1)[0],
			},
		]
	})
}

/** The `<W>x<H>@[<min> <max>]fps` modes ffmpeg names when a camera refuses the rate asked of it. */
export const parseModes = (text: string): Mode[] =>
	Array.from(text.matchAll(/(\d+)x(\d+)@\[([\d.]+) ([\d.]+)\]fps/g), ([, width, height, minFps, maxFps]) => ({
		width: Number(width),
		height: Number(height),
		minFps: Number(minFps),
		maxFps: Number(maxFps),
	}))

const SETTINGS = 'System Settings → Privacy & Security'

export const mac = (): Platform => {
	// Opened at first use: nothing closes these, and a readings open, which makes a `Platform` each time, uses none.
	const native = R.once(() => {
		const foundation = objc(['AVFoundation', 'AppKit'])
		return { ...system(foundation), sound: macSound(foundation) }
	})
	return {
		defaultInput: 'default',
		sources: async () => [
			...parseDevices(await ffmpegOutput(['-f', 'avfoundation', '-list_devices', 'true', '-i', ''])),
			...native().sound.sources(),
		],
		// No camera runs at 999 fps, so ffmpeg answers with the modes it does run, without opening it.
		modes: async ({ kind, input }) =>
			kind === 'screen'
				? native()
						.displays()
						.slice(Number(/\d+$/.exec(input)?.[0]))
						.slice(0, 1)
				: parseModes(await ffmpegOutput(['-f', 'avfoundation', '-framerate', '999', '-i', `${input}:none`])),
		input: ({ kind, input, id }, mode) => {
			if (!mode) {
				const { uptimeMs, sound } = native()
				const start = uptimeMs() / MS_PER_S
				const { rate, channels, ...heard } = kind === 'sound' ? sound.open(input, start) : sound.mic(id, start)
				// The offset goes on the output: under `-copyts` ffmpeg takes no `-itsoffset`, and the sound started at 0 (measured).
				const read = { f: 'f32le', ar: rate, ac: channels, i: 'pipe:0', output_ts_offset: start }
				return { args: ffmpegArgs(read), ...heard }
			}
			return {
				args: ffmpegArgs({
					f: 'avfoundation',
					framerate: mode.fps,
					pixel_format: 'nv12',
					capture_cursor: 1,
					...(kind === 'camera' && { video_size: `${mode.width}x${mode.height}` }),
					i: `${input}:none`,
				}),
			}
		},
		encoder: (asked, bitrate) => {
			const codec = asked === 'auto' ? 'hevc' : asked
			return Promise.resolve({
				options: {
					'c:v': `${codec}_videotoolbox`,
					'b:v': Math.min(bitrate, MAX_BITRATE[codec]),
					realtime: 1,
					// Without it the encoder holds frames back: 104 ms from glass to reader, 24 with it (measured, 1662x1080 at 60 fps).
					flags: 'low_delay',
				},
			})
		},
		signals: macSignals,
		clock: () => {
			// Opened before `performance.now()`: the time opening takes would otherwise land in the offset.
			const { uptimeMs } = native()
			const offsetMs = performance.now() - uptimeMs()
			return { offsetMs, monotonicOffsetMs: offsetMs, errorMs: 0 }
		},
		// What the Mac plays takes both: the screen's for the sound itself, the mic's for any input a program hears. Tapped without the first, macOS holds every program's sound until a person answers its pop-up.
		access: ({ kind }) => {
			if ((kind === 'screen' || kind === 'sound') && !native().screenAccess())
				return {
					allowed: false,
					why: `macOS doesn't let hwio record the ${kind} yet: turn hwio on in ${SETTINGS} → Screen & System Audio Recording, then run this again`,
				}
			if (kind === 'screen') return { allowed: true }
			const [name, media] = kind === 'camera' ? (['Camera', 'vide'] as const) : (['Microphone', 'soun'] as const)
			const status = native().mediaAccess(media)
			if (status === 1 || status === 2)
				return {
					allowed: false,
					why: `macOS blocks the ${name.toLowerCase()} for hwio: turn hwio on in ${SETTINGS} → ${name}`,
				}
			if (status === 3) return { allowed: true }
			return {
				allowed: true,
				why: `macOS asks once if hwio may use the ${name.toLowerCase()}: click Allow; ${kind === 'camera' ? 'nothing comes' : 'this feed is silent'} until then`,
			}
		},
	}
}
