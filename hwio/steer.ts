/** What steers auto quality: `prefer`, and the range (`30..60`, `30..`, `..15`) each of fps, size and bitrate may hold auto within. Mechanism only: presets (`config.ts`) are what give them values. */
import type { Log } from './log'
import { oneOf } from './oneOf'

/** What an option table entry holds; an open option's `pattern` is the grammar of its value and `expected` says it in words, so a flag, a config value and the JSON Schema agree. */
export type OptionShape = {
	default: string
	help: string
	choices?: readonly string[]
	pattern?: RegExp
	expected?: string
}

/** Which way a feed leans when auto quality must choose (`pickRate`): durable = today's, the slowest rate that carries every arriving frame; quality = the fastest that still carries `HOLDS` of them; sync, latency = one rung below durable's, headroom that keeps latency flat and feeds in step. */
export const PREFERS = ['durable', 'quality', 'sync', 'latency'] as const
export type Prefer = (typeof PREFERS)[number]

/** `8M`, `2500k`, `4000000`: the grammar `bitsOf` reads. */
const BITS = String.raw`\d+(?:\.\d+)?[kM]?`
/** Bits/s above 0: 0 would read as the server's auto. */
const POSITIVE_BITS = String.raw`(?!0+(?:\.0*)?[kM]?(?:$|\.\.))${BITS}`
const WHOLE = String.raw`[1-9]\d*`
const SIZE = `${WHOLE}x${WHOLE}`

/** Which knobs take a range (`fps`, `size`, `bitrate`), and each one's spelling of a value and of a floor. */
export const RANGED = {
	fps: { value: WHOLE, floor: WHOLE, unit: 'a whole number' },
	size: { value: SIZE, floor: SIZE, unit: 'WxH (e.g. 1280x720)' },
	bitrate: { value: POSITIVE_BITS, floor: POSITIVE_BITS, unit: 'bits/s above 0 (e.g. 8M or 2500k)' },
} as const
export type Ranged = keyof typeof RANGED

/** A ranged knob's grammar: `<value>`, `auto` or `max` asks exactly that; a range `<floor>..<ceiling>`, either end open, asks auto held within it; `expected` says it in words. One home for what a flag, a config value and the JSON Schema accept. */
export const ranged = (what: Ranged) => {
	const { value, floor } = RANGED[what]
	return {
		pattern: new RegExp(String.raw`^(?:auto|max|${value}|(?:${floor})\.\.(?:${value})?|\.\.(?:${value}))$`),
		expected: `${RANGED[what].unit}, auto or max, or a range auto is held within (e.g. ${{ fps: '30..60, 30.. or ..15', size: '1280x720.. or ..1920x1080', bitrate: '2M..8M or ..2M' }[what]})`,
	}
}

/** A ranged knob's value: what it asks for (`auto` for a range), and the range's floor and ceiling, each undefined where open. */
export const rangeOf = (value: string): { ask: string; floor?: string; ceiling?: string } => {
	const at = value.indexOf('..')
	if (at === -1) return { ask: value }
	const [floor, ceiling] = [value.slice(0, at), value.slice(at + 2)]
	return { ask: 'auto', ...(floor && { floor }), ...(ceiling && { ceiling }) }
}

export const STEER_OPTIONS = {
	prefer: {
		default: 'durable',
		help: 'which way auto quality leans when it must lower a feed: durable = hold every frame that arrives (the slowest rate that carries them); quality = keep the highest rate that holds 85% of them; sync, latency = one rate lower than durable, for headroom',
		choices: PREFERS,
	},
} as const satisfies Record<string, OptionShape>
export type SteerOption = keyof typeof STEER_OPTIONS
/** `STEER_OPTIONS`' names, as a tuple the options' types are derived from (steer.test.ts checks they match). */
export const STEER_KEYS = ['prefer'] as const satisfies readonly SteerOption[]

/** One end of the range auto is held within, each unset where open. Size is its long and short side, so either way round matches. */
export type Bounds = { fps?: number; long?: number; short?: number; bitrate?: number }
export type Steer = { prefer: Prefer; floors: Bounds; ceilings: Bounds }

/** `8M`, `2500k`, `4000000` -> bits/s; anything else undefined. */
export const bitsOf = (value: string) => {
	const match = /^(\d+(?:\.\d+)?)([kM]?)$/.exec(value)
	if (!match?.[1]) return
	return Math.round(Number(match[1]) * (match[2] === 'M' ? 1e6 : match[2] === 'k' ? 1e3 : 1))
}

type Size = { width: number; height: number }

/** A picture's long and short side, so either way round matches. */
export const longShort = ({ width, height }: Size) => ({
	long: Math.max(width, height),
	short: Math.min(width, height),
})

/** `long` and `short` as a width and height, upright where `like` is. */
export const oriented = ({ long, short }: { long: number; short: number }, like: Size) =>
	like.height > like.width ? { width: short, height: long } : { width: long, height: short }

export const area = ({ width, height }: Size) => width * height

/** `WxH` -> its long and short side; anything else undefined. */
export const sidesOf = (value: string) => {
	const [width, height] = /^(\d+)x(\d+)$/.exec(value)?.slice(1).map(Number) ?? []
	return width && height ? longShort({ width, height }) : undefined
}

/** One end of a range as `Bounds` holds it. */
const boundOf = (what: Ranged, text: string): Bounds =>
	what === 'size' ? (sidesOf(text) ?? {}) : what === 'fps' ? { fps: Number(text) } : { bitrate: bitsOf(text) }

/** What steers a feed, from its options: `prefer`, and the range each ranged knob holds auto within. Throws `bad --<flag> "<value>": expected …`, or for a floor above its ceiling, naming both. */
export const parseSteer = (options: Record<string, string> & { prefer: string } & Record<Ranged, string>): Steer => {
	const prefer = oneOf('--prefer', options.prefer, PREFERS)
	const floors: Bounds = {}
	const ceilings: Bounds = {}
	for (const what of ['fps', 'size', 'bitrate'] as const) {
		const value = options[what]
		const { pattern, expected } = ranged(what)
		if (!pattern.test(value)) throw new Error(`bad --${what} "${value}": expected ${expected}`)
		const { floor, ceiling } = rangeOf(value)
		const low = floor === undefined ? {} : boundOf(what, floor)
		const high = ceiling === undefined ? {} : boundOf(what, ceiling)
		const keys = ['fps', 'long', 'short', 'bitrate'] as const
		if (keys.some((key) => (low[key] ?? 0) > (high[key] ?? Infinity)))
			throw new Error(`bad --${what} "${value}": its floor ${floor} is above its ceiling ${ceiling}`)
		Object.assign(floors, low)
		Object.assign(ceilings, high)
	}
	return { prefer, floors, ceilings }
}

/** The stream a feed asks for: each of fps, size and bitrate held within its range. A bitrate of 0 (the server scales it) is left alone unless the size and rate asked would scale outside the range. */
export const steered = (
	stream: { width: number; height: number; fps: number; bitrate: number },
	{ floors, ceilings }: Steer,
) => {
	const within = (value: number, key: keyof Bounds) =>
		Math.min(Math.max(value, floors[key] ?? 0), ceilings[key] ?? Infinity)
	const asked = longShort(stream)
	const size = oriented({ long: within(asked.long, 'long'), short: within(asked.short, 'short') }, stream)
	const fps = within(stream.fps, 'fps')
	const scaled = stream.bitrate || scaledBitrate({ ...size, fps })
	const held = within(scaled, 'bitrate')
	return {
		...size,
		fps,
		bitrate: stream.bitrate === 0 && held === scaled ? 0 : held,
	}
}

/** What `HwioServer` scales a bitrate of 0 to for a size and rate (`Encoder`), and a computer's `--bitrate auto`: 4 Mbit/s at 1080p30, by pixels and √fps. */
export const scaledBitrate = ({ fps, ...size }: Size & { fps: number }) =>
	Math.round((area(size) / (1920 * 1080)) * Math.sqrt(fps / 30) * 4_000_000)

/** What a camera that chose `chosen` falls short of in `floors`, one sentence each (the bitrate is the encoder's to meet, so never a miss). */
export const floorMisses = ({ width, height, fps }: Size & { fps: number }, floors: Bounds) => {
	const { long, short } = longShort({ width, height })
	return [
		...(floors.fps !== undefined && fps < floors.fps ? [`${fps} fps is below its floor of ${floors.fps}`] : []),
		...(floors.long !== undefined && floors.short !== undefined && (long < floors.long || short < floors.short)
			? [`${width}x${height} is below its floor of ${floors.long}x${floors.short}`]
			: []),
	]
}

/** What a camera holds below `floors` while `live`; none otherwise. */
export const missesWhileLive = (
	live: boolean,
	camera: { width: number; height: number; fps: number } | undefined,
	floors: Bounds,
) => (live && camera ? floorMisses(camera, floors) : [])

/** Warns through `log` of what each of a phone's picture `streams` misses (`missesOf`), once each time that changes: a restart that misses the same floors again is no news. */
export const floorWarner = (log: Log, missesOf: (phone: string, stream: string) => readonly string[]) => {
	const told = new Map<string, string>()
	return (phone: string, streams: readonly string[]) => {
		for (const stream of streams) {
			const key = missesOf(phone, stream).join('; ')
			if (key === (told.get(`${phone}:${stream}`) ?? '')) continue
			told.set(`${phone}:${stream}`, key)
			if (key)
				log(`${stream} ${key}: streaming the best it holds, retrying the floor`, { phone, stream, level: 'warning' })
		}
	}
}
