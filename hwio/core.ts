import * as R from 'remeda'
import { z } from 'zod'
import { CLOCK } from './clock'
import { COMPUTER } from './computerName'
import { SET_OPTIONS, SET_SWITCHES, SET_WAIT_OPTION } from './controls'
import { LOG_FORMATS } from './log'
import { oneOf } from './oneOf'
import { READ_OPTIONS, READINGS_OPTION, type ReadingsArgs } from './signals'
import { bitsOf, type OptionShape, parseSteer, ranged, rangeOf, STEER_KEYS, STEER_OPTIONS, steered } from './steer'

/** Whichever computer hwio runs on, as `localhost` is, so one script fits every computer; its feeds go by its own name (`deviceOf`). */
export const LOCAL = 'local'
/** The device a person's word for it names. */
export const deviceOf = (name: string) => (name === LOCAL ? COMPUTER : name)

export const MIC = 'mic'
/** The phone's display, streamed like a lens (`server/Screen.java`). */
export const SCREEN = 'screen'
/** Everything a device plays. A phone's takes Android 12, and its speaker goes quiet meanwhile (`server/PlaybackAudio.java`). */
export const SOUND = 'sound'

/** Something a device streams. A computer: `camera` and `mic` (its system's defaults), `screen` (the main one), `sound` (all it plays), or one `hwio status` lists, its kind first (`camera-<name>`, `mic-<name>`, `screen-2`, `sound-<app>`). A phone: `mic`, `screen`, `sound`, `back`/`front` (each side's default camera), or a lens named by `HwioServer list` from its focal length against the default's (`wide`, `tele2`, `front-ultrawide`…), so no per-model table. */
export type Stream = string
export const STREAM = /^[a-z][a-z0-9-]*$/
export const isStream = (value: string | undefined): value is Stream => value !== undefined && STREAM.test(value)

/**
 * The streams hwio names, in the menu's and completion's order; any other name is a lens (a camera that shares the camera server and carries the mic).
 * - `basic`: every phone has it, so the menu always shows it.
 * - `audio`: heard, not seen: AAC on the audio PID, no picture to snap.
 * - `solo`: runs in a phone server process of its own, named after it, so toggling it never restarts another.
 * - `sound`: the stream a picture carries in a pipe.
 */
type StreamKind = { basic?: true; audio?: true; solo?: true; sound?: Stream }
const NAMED = {
	back: { basic: true, sound: MIC },
	front: { basic: true, sound: MIC },
	[MIC]: { basic: true, audio: true, solo: true },
	[SCREEN]: { solo: true, sound: SOUND },
	[SOUND]: { audio: true, solo: true },
} as const satisfies Record<string, StreamKind>
type Named = keyof typeof NAMED
const KINDS: ReadonlyMap<Stream, StreamKind> = new Map(Object.entries(NAMED))
/** The kind a stream's name says it is, itself or by its first word (`mic-usb`, `screen-2`); undefined for a camera or lens. */
const kindOf = (stream: Stream) =>
	[stream, stream.split('-', 1)[0]].find((name): name is Named => KINDS.has(name ?? ''))
const kindIn = (stream: Stream) => KINDS.get(kindOf(stream) ?? '')
/** Every stream a phone names, in table order: what completion offers and the help and refusals list. */
export const STREAM_NAMES: readonly Stream[] = KINDS.keys().toArray()
/** The streams every phone has, in the menu's order; another lens gets a column once a feed of it exists. */
export const BASIC_STREAMS: readonly Stream[] = STREAM_NAMES.filter((stream) => KINDS.get(stream)?.basic)

/** The streams every computer names; `hwio status` lists its others. */
export const COMPUTER_STREAMS: readonly Stream[] = ['camera', MIC, SCREEN, SOUND]
/** Every name a computer's streams go by: those it `listed`, and the ones every computer names of the kinds it has. */
export const computerStreams = (listed: readonly Stream[]) =>
	R.unique([
		...COMPUTER_STREAMS.filter((stream) => listed.some((name) => name === stream || name.startsWith(`${stream}-`))),
		...listed,
	])
/** Whether a device is a phone rather than a computer, which the config file says (`computersIn`). */
export type IsPhone = (device: string) => boolean
const namedStreams = (isPhone: boolean) => (isPhone ? STREAM_NAMES : COMPUTER_STREAMS)

export const isAudio = (stream: Stream) => kindIn(stream)?.audio === true

type Solo = { [K in Named]: (typeof NAMED)[K] extends { solo: true } ? K : never }[Named]
/** The phone server process a stream runs in: cameras share one (streaming together needs one camera session and one encoder budget); every other stream runs alone (`solo` in `NAMED`). */
export type Group = 'camera' | Solo
const isSolo = (kind: Named): kind is Solo => 'solo' in NAMED[kind]
export const groupOf = (stream: Stream): Group => {
	const kind = kindOf(stream)
	return kind && isSolo(kind) ? kind : 'camera'
}

/**
 * An encoder another of a phone's groups takes (as encoded, upright): what a server starting a group counts against the phone's hardware encoder budget (`held=` in `SERVER.streamArgs`).
 * - Its size and fps are what that group runs, or, while it is `starting`, the ceiling its start may ask for (`requestedHeld`); a refusal beside it says which.
 */
export type Held = { stream: Stream; width: number; height: number; fps: number; starting?: true }
/** The group on the same phone whose start `group` waits for: a screen waits for the cameras, so they take the hardware encoder first and it fits in what they leave; any other group waits for none. */
export const startsAfter = (group: Group): Group | undefined =>
	group === 'camera' || isAudio(group) ? undefined : 'camera'

/** The sound a picture feed carries in a pipe: a screen what its device plays; a camera its device's mic; a sound itself has none. */
export const soundOf = ({ phone, stream }: Feed, isPhone: IsPhone): Stream | undefined => {
	if (isAudio(stream)) return
	const sound = kindIn(stream)?.sound ?? MIC
	return namedStreams(isPhone(phone)).includes(sound) ? sound : undefined
}

/** What to stream when a phone refuses `requested` together: the set that last went live, when it's a smaller part of `requested`, so turning on one stream too many leaves the others running; otherwise `requested` less its last stream. */
export const fallbackStreams = (requested: readonly Stream[], lastLive: readonly Stream[]) =>
	lastLive.length > 0 && lastLive.length < requested.length && lastLive.every((stream) => requested.includes(stream))
		? lastLive
		: requested.slice(0, -1)

/** Which way is up, as `HwioServer` takes it: `auto` reads the tilt at each start; `follow` also restarts the camera once the phone turns and stays turned (~1.5 s gap); a number pins it, in degrees counterclockwise from upright portrait. */
export const ORIENTS = ['auto', 'follow', '0', '90', '180', '270'] as const
export type Orient = (typeof ORIENTS)[number]
/** Words for the pinned ones: `landscape` is the usual way, turned counterclockwise. */
export const ORIENT_ALIASES: Record<string, Orient> = { portrait: '0', landscape: '90' }
/** Every word `parseOrient` takes, in the order help lists them. */
export const ORIENT_WORDS = [...ORIENTS.slice(0, 2), ...R.keys(ORIENT_ALIASES), ...ORIENTS.slice(2)]

/** `auto`, `follow`, `portrait`, `landscape`, or degrees -> the orientation; anything else throws, naming the choices. */
export const parseOrient = (value: string): Orient =>
	ORIENT_ALIASES[value] ?? oneOf('orientation', value, ORIENTS, `expected ${ORIENT_WORDS.join(', ')}`)

/** The orientation after `orient` in the menu's `r` cycle: auto, follow, then each pinned quarter turn, then auto again. */
export const nextOrient = (orient: Orient): Orient => ORIENTS[(ORIENTS.indexOf(orient) + 1) % ORIENTS.length] ?? 'auto'

export const RELAYS = ['auto', 'on', 'off'] as const
export const CODECS = ['auto', 'h264', 'hevc'] as const
/** The server's `DynamicRange` names: `standard` is 8-bit SDR; the rest are 10-bit BT.2020 HEVC. */
export const DYNAMIC_RANGES = ['sdr', 'auto', 'hlg', 'hdr10', 'hdr10+'] as const

export const SYNCS = ['aligned', 'fastest'] as const

/** Every input `hwio up` takes besides its feeds, defined once: the CLI derives its flags, defaults and help from this, and the config file its keys (`choices`, where closed, become its JSON Schema's enums). */
export const UP_OPTIONS = {
	size: {
		default: 'auto',
		...ranged('size'),
		help: "each camera's largest size within WxH; auto = 1920x1080, max = all the camera has (`hwio status --json` lists them). A range (1280x720.., ..1920x1080) holds auto within it, its floor soft as --fps's",
	},
	fps: {
		default: 'auto',
		help: "each camera's highest frame rate up to this; auto = 60, max = the camera's best. A range (30..60, 30.., ..15) holds auto within it; its floor is soft: a phone that can't hold it streams the best it holds, warns in the log and `hwio ls`, and retries the floor with growing waits. Above its ordinary rates a lone back, front or wide runs its high-speed mode (other lenses can't: Camera2 offers it only through the default camera, at the wide's glass) (every Pixel tested: 120 and 240 at 1080p and 720p; `hwio status --json` lists them), with automatic exposure, focus and white balance",
		...ranged('fps'),
	},
	bitrate: {
		default: 'auto',
		...ranged('bitrate'), // zero is the server's auto, so only the word asks for it
		help: "bits/s per camera, optional k or M: a ceiling the phone lowers live while its link can't carry it, so a slow link costs detail, not frames; auto = 4M per 1080p30, scaled by size and √fps; max = the encoder's own ceiling (measured 100–240M at 4K30). A range (2M..8M, ..2M) holds the auto bitrate within it",
	},
	orient: {
		default: 'auto',
		help: "which way is up: auto = the phone's tilt at each start; follow = also when it turns (~1.5 s gap); or pin portrait, landscape, 0, 90, 180, 270 (degrees turned counterclockwise from upright portrait). `hwio orient` changes it live",
		choices: ORIENT_WORDS,
	},
	codec: {
		default: 'auto',
		help: "each picture's encoding. hevc: H.265, about the same detail in half the bits, so a shared Wi-Fi carries more phones at full size; h264: every decoder plays it, browsers without hardware HEVC included; auto = hevc where the phone encodes it, else h264",
		choices: CODECS,
	},
	'dynamic-range': {
		default: 'sdr',
		help: "each camera's tonal range, by the names TVs and video sites use. sdr = 8-bit; hlg = 10-bit HDR (BT.2020, HLG) in HEVC Main 10, which an SDR screen still shows as a plain picture; hdr10, hdr10+ = 10-bit PQ, dark on an SDR screen unless tone-mapped; auto = the first of hlg, hdr10, hdr10+ the camera and encoder both carry (`hwio status --json` lists each camera's dynamicRange and encoder profiles), else sdr",
		choices: DYNAMIC_RANGES,
	},
	relay: {
		default: 'auto',
		help: 'path from camera to encoder. on: through a GPU pass, which turns frames upright (a Pixel 4 XL camera service grows ~245 kB/s per stream on it); off: straight into the encoder wherever no turn is needed (Pixel 4 XL: two lenses hold 30 fps, 2.5 at 60); auto: straight only for a lone, unturned stream',
		choices: RELAYS,
	},
	sync: {
		default: 'aligned',
		help: "aligned: every feed a page shows plays at one shared delay (the slowest feed's p95 latency plus a frame), so feeds from different devices land within a frame of each other; fastest: each frame shows as soon as it is decoded, lowest latency. A player reading `hwio cat` or `hwio url` keeps its own buffer instead",
		choices: SYNCS,
	},
	port: {
		default: '4946',
		pattern: /^(?:[1-9]\d{0,3}|[1-5]\d{4}|6[0-4]\d{3}|65[0-4]\d{2}|655[0-2]\d|6553[0-5])$/,
		expected: 'a port, 1 to 65535',
		help: 'the port `hwio up` answers on, this computer alone: its page of every feed, and every address `hwio url` prints; `hwio on|off|ls` and the rest find it there. 4946 spells HWIO on a phone keypad',
	},
	linger: {
		default: '5',
		pattern: /^\d+(?:\.\d+)?$/,
		expected: 'seconds, 0 or more',
		help: 'seconds a feed keeps streaming after its last reader leaves, so a page reloaded or a scene switched back finds it live; 5 = the longest cold start measured (2–5 s), so waiting never costs more than starting again',
	},
	'set-wait': SET_WAIT_OPTION,
	resolve: {
		default: '',
		help: 'your own command, by path, that finds phones by name: given a name it connects that phone and prints its serial, given --list it prints every name. None by default: a bare address (100.64.0.7, phone.lan) needs none, hwio finds its debug port',
	},
	...READ_OPTIONS,
	readings: READINGS_OPTION,
	'log-format': {
		default: 'text',
		help: 'text, or json: one object per line (_time, _msg, level, app, phone, stream), for VictoriaLogs, jq or any JSON-lines ingest',
		choices: LOG_FORMATS,
	},
	...STEER_OPTIONS,
	preset: {
		default: 'none',
		help: 'a named bundle of the options a phone takes (config `presets`, over the built-ins streamer, security, timelapse, multicam): its values sit below the options named beside it; none = no preset',
	},
} as const satisfies Record<string, OptionShape>
export type UpOptions = { [K in keyof typeof UP_OPTIONS]: string }
export type UpOption = keyof UpOptions

/** The `hwio up` options the phone server takes as arguments (`SERVER.streamArgs`). */
const msOrOff = (ms?: number) => (ms === undefined ? 'off' : String(Math.round(ms)))

export const SERVER_OPTIONS = [
	'size',
	'fps',
	'bitrate',
	'orient',
	'relay',
	'codec',
	'dynamic-range',
] as const satisfies readonly UpOption[]
/** The options a preset sets: the server's, and what steers auto quality (`steer.ts`). */
export const PRESET_OPTIONS = [...SERVER_OPTIONS, ...STEER_KEYS, 'sync'] as const satisfies readonly UpOption[]
/** The `hwio up` options each device can have of its own (config `devices.<device>`): a preset's, and the preset itself. */
export const PHONE_OPTIONS = [...PRESET_OPTIONS, 'preset'] as const satisfies readonly UpOption[]
export type PhoneOptions = Pick<UpOptions, (typeof PHONE_OPTIONS)[number]>

/** What `auto` asks for: 1080p60, the most every phone measured (Pixel 4 XL, 5a, 7 Pro, 10 Pro XL) held per camera. */
export const AUTO: Picture = { width: 1920, height: 1080, fps: 60 }

/** What `snap` writes: a `frame` of the video, or with `--photo` the camera's own. */
export const SNAP_FORMATS = { frame: ['jpg', 'png'], photo: ['jpg', 'dng'] } as const

/** Each flag of `snap` as `parseArgs` takes it, with its help. */
export const SNAP_OPTIONS = {
	photo: {
		type: 'boolean',
		default: false,
		help: "a phone camera's own full-sensor photo, not a frame of its video: taken once exposure and focus settle, half of --timeout at most; while another app has the camera it waits, up to --timeout. A lens the running `hwio up` streams gives it there and streams on, its picture perhaps pausing meanwhile, with the stream's `hwio set` zoom, focus, exposure and torch, so a zoomed stream's photo is a crop of the sensor; another lens of that phone needs its cameras off",
	},
	format: {
		type: 'string',
		default: 'jpg',
		help: `${SNAP_FORMATS.frame.join(' or ')}; with --photo ${SNAP_FORMATS.photo.join(' or ')}, the sensor's raw file`,
	},
	timeout: {
		type: 'string',
		default: '20',
		help: 'seconds to wait for a frame, a photo or a pass of readings before failing: a cold start took up to 5 s, retries back off to 8 s, keyframes come every 2 s (measured)',
	},
} as const

const snapFlags = (type: 'string' | 'boolean') =>
	R.keys(SNAP_OPTIONS).filter((name) => SNAP_OPTIONS[name].type === type)

const PIPE_OPTIONS = [...PHONE_OPTIONS, 'port', 'resolve', ...R.keys(READ_OPTIONS)] as const
/** What `up` and `obs` read: every option bar `readings`, which `checkUnread` refuses there. */
const SESSION_FLAGS = R.keys(UP_OPTIONS).filter((name) => name !== 'readings')
type Shape = Record<'values' | 'switches', readonly string[]> & { takes?: 'feeds' | 'any-feed' | 'devices' | 'phone' }
/** Each command, the flags it reads and what its words name (`takes`, absent: nothing completion offers), defined once: the CLI dispatches on these keys and completion offers them. Value flags take the next word. */
export const COMMANDS = {
	up: { values: SESSION_FLAGS, switches: [], takes: 'feeds' },
	on: { values: ['port'], switches: ['json'], takes: 'feeds' },
	off: { values: ['port'], switches: ['json'], takes: 'feeds' },
	ls: { values: ['port'], switches: ['json'] },
	watch: { values: ['port'], switches: ['json'] },
	cat: { values: [...PIPE_OPTIONS, 'readings'], switches: ['mute', 'clock'], takes: 'any-feed' },
	url: { values: ['port', 'readings'], switches: ['mute'], takes: 'feeds' },
	snap: { values: [...PIPE_OPTIONS, ...snapFlags('string')], switches: snapFlags('boolean'), takes: 'any-feed' },
	orient: { values: ['port'], switches: [], takes: 'phone' },
	set: { values: ['port', ...R.keys(SET_OPTIONS)], switches: R.keys(SET_SWITCHES), takes: 'feeds' },
	status: { values: ['resolve'], switches: ['json'], takes: 'devices' },
	rules: { values: ['resolve', 'time', 'location-lift'], switches: ['json'] },
	time: { values: ['time'], switches: ['json'] },
	config: { values: R.keys(UP_OPTIONS), switches: ['json', 'schema'], takes: 'devices' },
	obs: { values: SESSION_FLAGS, switches: [] },
	completions: { values: [], switches: [] },
} as const satisfies Record<string, Shape>
export type Command = keyof typeof COMMANDS
export const isCommand = (word?: string): word is Command => word !== undefined && Object.hasOwn(COMMANDS, word)

const READER_OPTIONS = ['port', 'every', 'readings'] as const
/** The options that stay each reader's own where a running `hwio up` serves it, by what is read; of every other, that `up` goes by its own. */
export const SHARED_READS = { feed: READER_OPTIONS, photo: [...READER_OPTIONS, 'orient'] } as const

export type Feed = { phone: string; stream: Stream }

/** `<device>[:<stream>]` -> a feed; the device is a computer's name (`local`: this one's), or a phone's adb serial, ip:port, or a name the resolve command knows. */
export const parseFeed = (spec: string, isPhone: IsPhone): Feed => {
	const cut = spec.lastIndexOf(':')
	const tail = spec.slice(cut + 1)
	// The last `:` part is a stream, or the port of an ip:port phone; anything else is a typo, not a phone name.
	const [name, named] = cut > 0 && !/^\d+$/.test(tail) ? [spec.slice(0, cut), tail] : [spec]
	const phone = deviceOf(name)
	const streams = namedStreams(isPhone(phone))
	const stream = named ?? streams[0]
	if (!phone || !isStream(stream))
		throw new Error(
			`bad feed "${spec}": expected <device>[:<stream>], a stream being ${streams.join(', ')} or another \`hwio status\` lists`,
		)
	return { phone, stream }
}

export const feedName = ({ phone, stream }: Feed) => `${phone} ${stream}`
export const feedSpec = ({ phone, stream }: Feed) => `${phone}:${stream}`

export const uniqueFeeds = (feeds: Feed[]) => R.uniqueBy(feeds, feedName)

export type Picture = { width: number; height: number; fps: number }

/** What `max` sends as a size side, rate or bitrate: the server's largest int, no bound at all, so each camera's and encoder's own best wins; a size of it both ways also lifts the server's preference for `auto`'s shape (`chooseSizes`), so a 4:3 sensor streams whole. */
export const NO_BOUND = 2 ** 31 - 1

/** The `hwio up` options a phone's camera server takes, checked and converted: size and fps become upper bounds each camera fits itself within, and a bitrate of 0 asks the server to scale it with the size it picks. */
export const parseStreamOptions = (
	options: Pick<
		UpOptions,
		'size' | 'fps' | 'bitrate' | 'orient' | 'relay' | 'codec' | 'dynamic-range' | 'sync' | keyof typeof STEER_OPTIONS
	>,
	auto: Picture,
) => {
	const steer = parseSteer(options)
	const size = rangeOf(options.size).ask
	const fps = rangeOf(options.fps).ask
	const bitrate = rangeOf(options.bitrate).ask
	// parseSteer checked each spelling, so a WxH, a number and bits/s read whole.
	const [width = 0, height = 0] =
		size === 'auto' ? [auto.width, auto.height] : size === 'max' ? [NO_BOUND, NO_BOUND] : size.split('x').map(Number)
	const rate = fps === 'auto' ? auto.fps : fps === 'max' ? NO_BOUND : Number(fps)
	const bits = bitrate === 'auto' ? 0 : bitrate === 'max' ? NO_BOUND : (bitsOf(bitrate) ?? 0)
	return {
		...steered({ width, height, fps: rate, bitrate: bits }, steer),
		orient: parseOrient(options.orient),
		relay: oneOf('--relay', options.relay, RELAYS),
		codec: oneOf('--codec', options.codec, CODECS),
		dynamicRange: oneOf('--dynamic-range', options['dynamic-range'], DYNAMIC_RANGES),
		sync: oneOf('--sync', options.sync, SYNCS, `expected ${SYNCS.join(' or ')}`),
		steer,
	}
}
/** A phone server's options: the parsed `hwio up` options, and `held`, no user option but the encoders the phone's other groups already run, filled in at each start. */
export type StreamOptions = ReturnType<typeof parseStreamOptions> & { held?: readonly Held[] }

/** What a photo is taken with (`SERVER.photoArgs`, `SERVER.photoLine`). */
export type PhotoArgs = {
	stream: Stream
	format: (typeof SNAP_FORMATS.photo)[number]
	orient: Orient
	patienceMs: number
}

const socketOf = (scid: string, stream: Stream) => `hwio_${scid}_${stream}`

const photoWords = ({ stream, format, orient, patienceMs }: PhotoArgs) => [stream, format, orient, String(patienceMs)]

const BESIDE = 'refused-beside'

/** The on-device server, `server/HwioServer.java`: its entry point, arguments and the contract of its output. */
export const SERVER = {
	main: 'HwioServer',
	/** Printed once every camera streams; each camera's chosen size, rate and bitrate come before it. */
	ready: 'ready',
	/** A camera's `<stream> <W>x<H> <fps>fps <n>Mbps rates=<r,…> sizes=<WxH,…>` line (as encoded, so already turned upright) -> what it chose, every rate it could run at under the bound and every size its lens offers there (each highest first, sizes as long and short side: the ladder hwio steps down and climbs); anything else -> undefined. */
	chosen: (line: string) => {
		const match = /^([a-z][a-z0-9-]*) (\d+)x(\d+) (\d+)fps(?: |$)/.exec(line)
		if (!match?.[1]) return
		const width = Number(match[2])
		const height = Number(match[3])
		const fps = Number(match[4])
		const list = (key: string) =>
			/ (?<key>[a-z]+)=(?<value>\S+)/g[Symbol.matchAll](line).find((field) => field.groups?.key === key)?.groups?.value
		const rates = list('rates')?.split(',').map(Number) ?? [fps]
		const sizes = (list('sizes')?.split(',') ?? [`${width}x${height}`]).map((size) => {
			const [w = 0, h = 0] = size.split('x').map(Number)
			return { long: Math.max(w, h), short: Math.min(w, h) }
		})
		return { stream: match[1], width, height, fps, rates, sizes }
	},
	/** A camera's `<stream> path=<direct|relay>[ needs=<turn|clock>]` line, printed once its frames have a route to the encoder: `direct` is camera straight to encoder, `needs` why a relay can't be skipped (the picture needs turning upright, or the camera's clock isn't the boot clock); anything else -> undefined. */
	path: (line: string) => {
		const match = /^([a-z][a-z0-9-]*) path=(direct|relay)(?: needs=(turn|clock))?$/.exec(line)
		if (!match?.[1]) return
		const path = match[2] === 'direct' ? 'direct' : 'relay'
		const needs = match[3] === 'turn' ? 'turn' : match[3] === 'clock' ? 'clock' : undefined
		return { stream: match[1], path, needs } as const
	},
	/** A camera's `<stream> settled` line, printed once its exposure has settled -> the stream. */
	settled: (line: string) => /^([a-z][a-z0-9-]*) settled$/.exec(line)?.[1],
	/** A stderr line that a camera waits for another app to let go of it -> true; that the wait is over -> false (`HwioServer.whenFree`); anything else -> undefined. */
	busy: (line: string) => (/^\S+ camera (?:in use|let go) by /.test(line) ? line.includes(' in use ') : undefined),
	/** Exit codes: the request can never work on this phone, a screen or its sound the phone can't provide included (don't retry; the feed fails naming the cause); `orient=follow` saw a turn, or the screen's display turned or changed size (restart now); another app took a camera (restart now: the next run waits for it to let go); the hardware took the request but couldn't run it, an encoder failing or a session the camera wouldn't configure (step down a notch and restart). */
	exit: { unsupported: 3, turned: 4, taken: 5, overloaded: 6 },
	/** Printed on its own line just before an `unsupported` exit that the phone's other groups' encoders (`Held`) left no room for: `<beside> <stream>,…`, the streams it was refused beside (`HwioServer.Held.refusal`). */
	beside: BESIDE,
	/** A `beside` line -> the streams it names; anything else -> undefined. */
	refusedBeside: (line: string): Stream[] | undefined => {
		const [tag, list, ...rest] = line.split(' ')
		const streams = list?.split(',') ?? []
		return tag === BESIDE && rest.length === 0 && streams.length > 0 && streams.every(isStream) ? streams : undefined
	},
	clock: CLOCK,
	socket: socketOf,
	/** The MPEG-TS PID each stream's muxer writes (`TsMuxer.video()` / `TsMuxer.audio()`). */
	pid: (stream: Stream) => (isAudio(stream) ? 0x1_01 : 0x1_00),
	/** The server's arguments: `<scid>`, each of `SERVER_OPTIONS` as `<key>=<value>`, `held=<stream>:<W>x<H>@<fps>[:starting],…` while the phone's other groups take encoders (`Held`), then the streams. */
	streamArgs: (scid: string, options: Omit<StreamOptions, 'steer'>, streams: readonly Stream[]) => [
		scid,
		`size=${options.width}x${options.height}`,
		`fps=${options.fps}`,
		`bitrate=${options.bitrate}`,
		`orient=${options.orient}`,
		`relay=${options.relay}`,
		`codec=${options.codec}`,
		`dynamic-range=${options.dynamicRange}`,
		...(options.held?.length
			? [
					`held=${options.held.map(({ stream, width, height, fps, starting }) => `${stream}:${width}x${height}@${fps}${starting ? ':starting' : ''}`).join(',')}`,
				]
			: []),
		...streams,
	],
	/** A running server's `ps` args after `app_process / HwioServer` -> its id and streams; a `list` run or anything else -> undefined. */
	parseArgs: (args: string) => {
		const [scid, ...rest] = args.trim().split(/\s+/)
		const streams = rest.filter(isStream)
		return scid && /^[0-9a-f]{8}$/.test(scid) && streams.length > 0 ? { scid, streams } : undefined
	},
	listArgs: ['list'],
	/** Run `id` that takes one photo (`Still.java`), its file alone on stdout, waiting up to `patienceMs` for exposure and focus to settle. */
	photoArgs: (id: string, asked: PhotoArgs) => ['photo', id, ...photoWords(asked)],
	/** The stdin line that asks a running server for photo `id` from a camera it streams, which streams on (`Still.live`); it gives up at twice `patienceMs`. */
	photoLine: (id: number, asked: PhotoArgs) => ['photo', id, ...photoWords(asked)].join(' '),
	/** A `photo <id> <is>[ <text>]` line, how photo `id` goes: `ready`, its file waits on `photoSocket`; `note`, what to know of it; then `done`, sent whole, `text` its bytes, or `failed`, `text` why. Anything else -> undefined. */
	photoSaid: (line: string) => {
		const match = /^photo (\d+) (?:(ready)|(note|failed|done) (.+))$/.exec(line)
		return match && { id: Number(match[1]), is: match[2] ?? match[3], text: match[4] ?? '' }
	},
	/** Where photo `id` of `stream` waits to be read, once. */
	photoSocket: (scid: string, stream: Stream, id: number) => `${socketOf(scid, stream)}-photo-${id}`,
	/** Run `id` that prints the phone's sensors (`Sensors.java`), a pass every `everyMs`, or `once`: those of each `kinds` at its own rate, the rest at `rates.everyMs`; no rate, not run. `lift`: location is given past Android's limit on the background, which changes a setting of the phone (`Sensors.Throttle`). */
	sensorsArgs: (
		id: string,
		{ everyMs, once, rates }: ReadingsArgs,
		{ kinds, lift }: { kinds: Map<string, number | undefined>; lift: boolean },
	) => [
		'sensors',
		id,
		msOrOff(everyMs),
		once ? 'once' : 'loop',
		msOrOff(rates.everyMs),
		lift ? 'lift' : 'keep',
		...Array.from(kinds, ([kind, ms]) => `${kind}=${msOrOff(ms)}`),
	],
	/** The line a looping sensors run prints once, after its first pass and its first asking of the paired batteries. */
	sensorsTold: 'told',
}

/** What `HwioServer list` prints: the phone's cameras, the id sets it can stream at once (`getConcurrentCameraIds`), and its lenses by stream name, each with its 35 mm-equivalent focal length and its zoom against its side's default. */
export const PhoneCameras = z.object({
	cameras: z.array(
		z.object({
			id: z.string(),
			facing: z.string(),
			sizes: z.array(z.string()),
			fps: z.array(z.number()),
			/** `<W>x<H>@<fps>`: the sizes and rates above `fps` its high-speed mode streams one camera at, with automatic exposure, focus and white balance. */
			highSpeed: z.array(z.string()),
			/** Its dynamic-range profiles, spelled as `--dynamic-range` takes them (`sdr`, `hlg`, `hdr10`, `hdr10+`); one hwio doesn't stream yet keeps Android's `DynamicRangeProfiles` name (`DOLBY_VISION_10B_HDR_REF`…). Empty before Android 13. */
			dynamicRange: z.array(z.string()).default([]),
			/** What it offers of the `hwio set` settings that vary most by phone (`Controls.offers`): its `stabilize` modes, its torch's brightness levels (0 without a torch, 1 when it can't dim), the largest WxH it runs `blur` at (null without), and whether it takes `lowlight`. */
			controls: z
				.object({
					stabilize: z.array(z.string()),
					torchLevels: z.number(),
					blur: z.string().nullable(),
					lowlight: z.boolean(),
				})
				.optional(),
		}),
	),
	concurrent: z.array(z.array(z.string())),
	lenses: z.array(
		z.object({
			name: z.string(),
			id: z.string(),
			physical: z.string().nullable(),
			facing: z.string(),
			equivalentMm: z.number(),
			zoom: z.number(),
			/** The largest photo `snap --photo` can ask of it, per format, as the sensor lies; `maximumResolution`: the one of its maximum-resolution mode, told beside the ordinary mode's where it is larger. Absent from an older phone program. */
			photos: z
				.array(z.object({ format: z.enum(SNAP_FORMATS.photo), size: z.string(), maximumResolution: z.boolean() }))
				.optional(),
		}),
	),
	/** Each codec's default encoder's profiles, as `CodecProfileLevel` names them without the codec (`Main`, `Main10`, `High`…). */
	encoders: z.record(z.string(), z.array(z.string())).default({}),
})
export type PhoneCameras = z.infer<typeof PhoneCameras>

const cameraFor = (phone: PhoneCameras, facing: string) => phone.cameras.find((camera) => camera.facing === facing)

/** Whether every facing exists on this phone and can stream together, per the phone's own concurrency table. */
export const canStream = (phone: PhoneCameras, facings: readonly string[]) => {
	const ids = facings.map((facing) => cameraFor(phone, facing)?.id).filter((id) => id !== undefined)
	if (ids.length < facings.length) return false
	return ids.length < 2 || phone.concurrent.some((combo) => ids.every((id) => combo.includes(id)))
}

/** A computer's cameras, mics and screens: each one's stream name, what the system calls it, and the permanent id it has there. */
export const ComputerStreams = z.array(z.object({ name: z.string(), label: z.string(), id: z.string().optional() }))
/** What a device has to stream: a phone's cameras, or a computer's streams. */
export type Hardware = { cameras: PhoneCameras } | { streams: z.infer<typeof ComputerStreams> }
export type DeviceStatus = { serial: string; model: string } & (Hardware | { error: string })
