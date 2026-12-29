import type { StreamOptions } from './core'
import { ffmpegArgs } from './ffmpeg'
import { toolPath } from './tools'

/** How ffmpeg encodes a picture: options before the input, the filter that hands frames over, the encoder's own options. */
export type Encoder = {
	init?: Parameters<typeof ffmpegArgs>[0]
	filter?: string
	options: Parameters<typeof ffmpegArgs>[0]
}

type Codec = Exclude<StreamOptions['codec'], 'auto'>

/** Every hardware encoder ffmpeg drives on Linux and Windows, best first, set to hold no frame back. */
const hardware = (codec: Codec): Encoder[] => [
	{
		// Its own way to the card: ffmpeg would hand it the device a Windows screen is read through, which may have no encoder.
		init: { init_hw_device: 'cuda' },
		filter: 'format=nv12',
		options: { 'c:v': `${codec}_nvenc`, preset: 'p4', tune: 'ull', zerolatency: 1, delay: 0, rc: 'cbr' },
	},
	{ filter: 'format=nv12', options: { 'c:v': `${codec}_qsv`, async_depth: 1, preset: 'veryfast' } },
	{ filter: 'format=nv12', options: { 'c:v': `${codec}_amf`, usage: 'ultralowlatency' } },
	{
		init: { vaapi_device: '/dev/dri/renderD128' },
		filter: 'format=nv12,hwupload',
		options: { 'c:v': `${codec}_vaapi`, async_depth: 1 },
	},
	{ filter: 'format=nv12', options: { 'c:v': `${codec}_mf`, hw_encoding: 1, scenario: 'live_streaming' } },
]

const software = (codec: Codec): Encoder => ({
	filter: 'format=yuv420p',
	options: {
		...(codec === 'hevc' ? { 'c:v': 'libx265', preset: 'ultrafast' } : { 'c:v': 'libx264', preset: 'superfast' }),
		tune: 'zerolatency',
	},
})

/** Whether this computer runs `encoder`: ffmpeg lists the ones it was built with, not the ones the hardware has. */
const runs = async ({ init = {}, filter = 'null', options }: Encoder) => {
	const test = ffmpegArgs({
		...init,
		f: 'lavfi',
		i: 'testsrc2=size=640x360:rate=30',
		'frames:v': 3,
		vf: filter,
		...options,
	})
	const child = Bun.spawn([toolPath('ffmpeg'), '-hide_banner', '-loglevel', 'quiet', ...test, '-f', 'null', '-'], {
		stdin: 'ignore',
		stdout: 'ignore',
		stderr: 'ignore',
	})
	return (await child.exited) === 0
}

const firstRunning = async (encoders: readonly Encoder[]) => {
	const tried = encoders.map((encoder) => ({ encoder, works: runs(encoder) }))
	for (const { encoder, works } of tried) if (await works) return encoder
}

/** The best encoder this computer runs for a codec, tried once each: `auto` is HEVC in hardware, else H.264, which software keeps up with. */
export const encoderPicker = () => {
	const picked = new Map<Codec, ReturnType<typeof firstRunning>>()
	const inHardware = (codec: Codec) => picked.getOrInsertComputed(codec, () => firstRunning(hardware(codec)))
	const best = async (codec: StreamOptions['codec']) => {
		if (codec !== 'auto') return (await inHardware(codec)) ?? software(codec)
		return (await inHardware('hevc')) ?? (await inHardware('h264')) ?? software('h264')
	}
	return async (codec: StreamOptions['codec'], bitrate: number) => {
		const { options, ...encoder } = await best(codec)
		return { ...encoder, options: { ...options, 'b:v': bitrate } }
	}
}
