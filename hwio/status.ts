import * as R from 'remeda'
import { z } from 'zod'
import { describeLatency, Latency } from './clock'
import { COMPUTER } from './computerName'
import {
	canStream,
	computerStreams,
	type DeviceStatus,
	feedName,
	ORIENTS,
	type PhoneCameras,
	SERVER,
	STREAM,
	type Stream,
} from './core'
import type { Log } from './log'
import { type Reading, SENSORS, THERMAL_STATES } from './signals'

/** Another app let go of a camera waited for, after `afterMs`; `camera` is its streams as the phone names them (`back`, or `wide+tele` for lenses of one). */
const Freed = z.object({ camera: z.string(), afterMs: z.number() })
export type Freed = z.infer<typeof Freed>

/** Where a feed stands in a session. `retrying` keeps trying with backoff until it's turned off: a phone asleep, rebooting or off Wi-Fi comes back by itself. `failed` is a request the phone can never meet (a lens it lacks, cameras it can't stream together); turning the feed off and on tries again. `learned` is what the session found best for the feed's set and applies itself (a relay path), until its entry in the learned file is removed. */
export const FeedStatus = z.object({
	feed: z.object({ phone: z.string(), stream: z.string().regex(STREAM) }),
	/** Kept streaming whether or not anything reads it: `hwio on`, or toggled in `hwio up`. */
	on: z.boolean(),
	state: z.enum(['off', 'starting', 'live', 'retrying', 'failed']),
	/** Why the last start failed, while retrying or failed. */
	error: z.string().optional(),
	/** What the camera's last start waited for, its own camera or one it starts with: from the moment that was let go, until the feed stops. */
	freed: Freed.optional(),
	/** The streams a failed start was refused beside, the phone's other groups' encoders (`SERVER.refusedBeside`): it starts again once they stop or settle smaller. */
	beside: z.array(z.string().regex(STREAM)).optional(),
	/** A camera's size and frame rate, as it last went live. */
	chosen: z
		.object({
			width: z.number(),
			height: z.number(),
			fps: z.number(),
			/** How its frames reach the encoder: straight (`direct`), or through the GPU relay that turns them upright. */
			path: z.enum(['direct', 'relay']).optional(),
		})
		.optional(),
	/** A camera's exposure has settled since it started: a picture from before it can be dark. */
	settled: z.boolean().optional(),
	/** Frames per second arriving here, while anything reads it: below `chosen.fps` means Wi-Fi or the phone can't keep up. */
	arriving: z.number().optional(),
	latency: Latency.optional(),
	/** What reads it (a page, `hwio cat`, `hwio snap`, a player): each keeps it streaming, on or not. */
	readers: z.number().int().positive().optional(),
	/** Feeds it stands in for (failover): each keeps it streaming while that one is down. */
	standby: z.number().int().positive().optional(),
	/** The backup its readers get while it is down (failover), as `<device>:<stream>`. */
	showing: z.string().optional(),
	/** A camera's settings from `hwio set`, as typed: kept across restarts. */
	settings: z.record(z.string(), z.string()).optional(),
	/** The floors (`--fps 30..`, `--size 1280x720..`) a live camera holds below, soft: it streams the best it holds, and the floor is retried. */
	below: z.array(z.string()).optional(),
	learned: z.array(z.string()).optional(),
	displayOff: z.boolean().optional(),
})
export type FeedStatus = z.infer<typeof FeedStatus>
export type FeedState = FeedStatus['state']

/** Whether a feed waits for another app to let go of its camera (`SERVER.busy`). */
export const isBusy = ({ state, error = '' }: Partial<Pick<FeedStatus, 'state' | 'error'>> = {}) =>
	state === 'retrying' && SERVER.busy(error) === true

/** What is said as another app lets go of a camera waited for. */
export const letGo = ({ camera, afterMs }: Freed) =>
	`${camera} camera let go by the other app after ${(afterMs / 1000).toFixed(1)} s`

/** Brings `phone`'s `streams` back from failed: each marked starting with its failure cleared, `why` logged, `changed` told, then `restart` run (a stall's retry, a refusal's come-back). */
export const startAgain = (
	{ feeds, log, changed }: { feeds: ReadonlyMap<string, FeedStatus>; log: Log; changed: () => void },
	{ phone, streams }: { phone: string; streams: readonly Stream[] },
	why: string,
	restart: () => Promise<void>,
) => {
	for (const stream of streams) {
		const status = feeds.get(feedName({ phone, stream }))
		if (!status) continue
		status.state = 'starting'
		delete status.error
		delete status.beside
	}
	log(`${streams.join('+')} ${why}`, { phone })
	changed()
	return restart()
}

/** Android's thermal words, coolest first: finer than `THERMAL_STATES`, so what acts on heat compares these. */
export const THERMAL = ['none', 'light', 'moderate', 'severe', 'critical', 'emergency', 'shutdown'] as const
/** Each `THERMAL` level as the `THERMAL_STATES` word every device says, by Chromium's mapping (`MapToDeviceThermalState`). */
export const SHARED_THERMAL = [0, 1, 1, 2, 3, 3, 3].map((state) => THERMAL_STATES[state])

export const PhoneHealth = z.object({
	battery: z.number(),
	charging: z.boolean(),
	temperatureC: z.number(),
	thermal: z.enum(THERMAL_STATES),
	'thermal.native': z.enum(THERMAL),
})
export type PhoneHealth = z.infer<typeof PhoneHealth>

/** What `hwio ls --json` prints: every feed, the health of each phone streaming one, and each phone's orientation. */
/** One reader of a `sensors` feed: what it calls itself (`as`, else its User-Agent), what it asks, and since when. */
const SensorsReader = z.object({ who: z.string(), every: z.string(), since: z.string() })

const HeldRule = z.object({
	rule: z.number(),
	device: z.string(),
	since: z.string(),
	options: z.record(z.string(), z.string()),
})

export const SessionStatus = z.object({
	feeds: z.array(FeedStatus),
	phones: z.record(z.string(), PhoneHealth),
	orient: z.record(z.string(), z.enum(ORIENTS)),
	/** Each device whose `sensors` feed is being read through the session: what is asked of it (`--every`, united) and each reader. */
	sensors: z.array(z.object({ device: z.string(), every: z.string(), readers: z.array(SensorsReader) })).optional(),
	/** Each rule that holds, by its number in the config file (`hwio rules`), with its device, since when, and the options it sets. */
	rules: z.array(HeldRule).optional(),
})
export type SessionStatus = z.infer<typeof SessionStatus>

/** The status after `hwio set`. */
export const AdjustedStatus = SessionStatus.extend({
	/** How long the camera's answer was waited for, where it did not come: the settings shown are as asked, and it may yet refuse or clamp them. */
	unansweredMs: z.number().optional(),
	/** Why the phone refused all that was asked at once, where it did: the settings shown are those from before. */
	refused: z.string().optional(),
})
export type AdjustedStatus = z.infer<typeof AdjustedStatus>

/** A phone's health from its sensors feed's readings by name; undefined until each is read, as on an Android without a thermal status (9 and older). `charging` is any power source present (`plugged`), not the battery taking charge (`charging` in the feed): a full battery on its charger needs no warning. */
export const healthOf = (readings: ReadonlyMap<string, Reading['value']>): PhoneHealth | undefined => {
	const battery = readings.get('battery')
	const charging = readings.get('plugged')
	const temperature = readings.get('temperature.battery')
	const native = THERMAL.find((word) => word === readings.get('thermal.native'))
	const thermal = native && SHARED_THERMAL[THERMAL.indexOf(native)]
	if (typeof battery !== 'number' || typeof temperature !== 'number' || typeof charging !== 'boolean' || !thermal)
		return
	return {
		battery: Math.round(battery),
		charging,
		temperatureC: R.round(temperature, 1),
		thermal,
		'thermal.native': native,
	}
}

/** Below this, unplugged, a phone is close to dying: a little above Android's own low-battery warning (15% by default). */
const LOW_BATTERY = 20
/** From here Android throttles: the Pixel 7 Pro's 60 fps camera fell to 30 at `critical` (measured); `emergency` and up shut cameras off. */
const HOT = THERMAL.indexOf('severe')

/** What needs a person: a low unplugged battery, or heat that throttles or will stop the cameras. */
export const healthWarnings = ({ battery, charging, thermal, 'thermal.native': native }: PhoneHealth) => [
	...(battery < LOW_BATTERY && !charging ? [`battery ${battery}% and unplugged: plug it in`] : []),
	...(THERMAL.indexOf(native) >= HOT
		? [
				THERMAL.indexOf(native) >= THERMAL.indexOf('emergency')
					? `thermal ${thermal} (native ${native}): Android is shutting the cameras off — cool it or turn feeds off`
					: `thermal ${thermal}: Android throttles the camera (fps drops) — cool it, plug it in, or turn a feed off`,
			]
		: []),
]

export const describeHealth = ({ battery, charging, temperatureC, thermal }: PhoneHealth) =>
	`${battery}% ${charging ? 'charging' : 'unplugged'} · ${temperatureC.toFixed(1)}°C · thermal ${thermal}`

export const describeFeed = ({
	state,
	freed,
	error = 'unknown error',
	chosen,
	arriving,
	readers,
	standby,
	showing,
	settings = {},
	below = [],
	learned = [],
	latency,
	displayOff,
}: FeedStatus) => {
	const marks = `${latency ? ` · ${describeLatency(latency)}` : ''}${displayOff ? ' · display off' : ''}${standby ? ' · failover backup' : ''}${showing ? ` · showing ${showing}` : ''}`
	const extra = `${readers ? ` · ${readers} reader${readers === 1 ? '' : 's'}` : ''}${marks}${R.entries(settings)
		.map(([key, value]) => ` ${key}=${value}`)
		.join('')}${below.map((miss) => ` ⚠ ${miss}`).join('')}${learned.map((item) => ` · learned ${item}`).join('')}`
	if (state === 'live' && chosen)
		return `live ${chosen.width}x${chosen.height} ${chosen.fps}fps${chosen.path === 'relay' ? ' via relay' : chosen.path === 'direct' ? ' direct' : ''}${arriving === undefined ? '' : ` (${arriving.toFixed(1)} arriving)`}${extra}`
	if (state === 'starting' && freed) return `starting: ${letGo(freed)}${extra}`
	return `${state === 'retrying' || state === 'failed' ? `${state}: ${error}` : state}${extra}`
}

/** One line of `hwio watch --json`: a feed's or phone's new state, a warning that just started, or a rule that now holds or ended; `at` is ISO 8601. */
export const SessionEvent = z.discriminatedUnion('type', [
	z.object({ type: z.literal('feed'), at: z.string(), ...FeedStatus.shape }),
	z.object({ type: z.literal('phone'), at: z.string(), phone: z.string(), ...PhoneHealth.shape }),
	z.object({ type: z.literal('warning'), at: z.string(), phone: z.string(), warning: z.string() }),
	z.object({ type: z.literal('rule'), at: z.string(), holds: z.boolean(), ...HeldRule.shape }),
])
export type SessionEvent = z.infer<typeof SessionEvent>

/** The events from `before` to `after` (everything, with no `before`), stamped `at`; a feed's arriving rate or latency alone is no change, since each moves every frame. */
export const sessionEvents = (before: SessionStatus | undefined, after: SessionStatus, at: string): SessionEvent[] => {
	const steady = (status: FeedStatus) => R.omit(status, ['arriving', 'latency'])
	const feeds = after.feeds.filter((status) => {
		const was = before?.feeds.find(({ feed }) => feedName(feed) === feedName(status.feed))
		return !was || !R.isDeepEqual(steady(was), steady(status))
	})
	const phones = R.entries(after.phones).filter(([phone, health]) => !R.isDeepEqual(before?.phones[phone], health))
	const ruleEvents = (from: SessionStatus | undefined, to: SessionStatus | undefined, holds: boolean) =>
		R.differenceWith(to?.rules ?? [], from?.rules ?? [], (a, b) => a.rule === b.rule && a.device === b.device).map(
			(held) => ({ type: 'rule' as const, at, holds, ...held }),
		)
	return [
		...ruleEvents(after, before, false),
		...ruleEvents(before, after, true),
		...feeds.map((status) => ({ type: 'feed' as const, at, ...status })),
		...phones.flatMap(([phone, health]) => {
			const was = before?.phones[phone]
			const old = new Set(was ? healthWarnings(was) : [])
			return [
				{ type: 'phone' as const, at, phone, ...health },
				...healthWarnings(health)
					.filter((warning) => !old.has(warning))
					.map((warning) => ({ type: 'warning' as const, at, phone, warning })),
			]
		}),
	]
}

const describeRule = ({
	rule,
	holds = true,
	options,
}: {
	rule: number
	holds?: boolean
	options: Record<string, string>
}) =>
	`rule ${rule} ${holds ? 'holds' : 'ended'}: ${R.entries(options)
		.map(([key, value]) => `${key}=${value}`)
		.join(' ')}`

const clockTime = (at: string) => new Date(at).toTimeString().slice(0, 8)

export const formatEvent = (event: SessionEvent) => {
	const time = clockTime(event.at)
	if (event.type === 'feed') return `${time}  ${feedName(event.feed)}  ${describeFeed(event)}`
	if (event.type === 'phone') return `${time}  ${event.phone}  ${describeHealth(event)}`
	if (event.type === 'rule') return `${time}  ${event.device}  ${describeRule(event)}`
	return `${time}  ${event.phone}  ⚠ ${event.warning}`
}

export const formatSession = ({ feeds, phones, sensors = [], rules = [] }: SessionStatus) => {
	if (feeds.length === 0 && sensors.length === 0) return 'no feeds yet — `hwio on <device>[:<stream>]`'
	const read = sensors.map(({ device, readers, every }) => ({ name: `${device}:${SENSORS}`, readers, every }))
	const width = Math.max(
		...feeds.map(({ feed }) => feedName(feed).length),
		...read.map(({ name }) => name.length),
		...R.keys(phones).map((phone) => phone.length),
		...rules.map(({ device }) => device.length),
	)
	return [
		...feeds.map((status) => `${feedName(status.feed).padEnd(width)}  ${describeFeed(status)}`),
		...read.flatMap(({ name, readers, every }) => [
			`${name.padEnd(width)}  read by ${readers.length}, --every ${every}`,
			...readers.map(
				(reader) => `${''.padEnd(width)}    ${reader.who}, --every ${reader.every}, since ${clockTime(reader.since)}`,
			),
		]),
		...rules.map((held) => `${held.device.padEnd(width)}  ${describeRule(held)}, since ${clockTime(held.since)}`),
		...(R.isEmpty(phones) ? [] : ['']),
		...R.entries(phones).flatMap(([phone, health]) => [
			`${phone.padEnd(width)}  ${describeHealth(health)}`,
			...healthWarnings(health).map((warning) => `${''.padEnd(width)}  ⚠ ${warning}`),
		]),
	].join('\n')
}

/** A session's status as `ls` prints it: its lines, or `json`. */
export const sessionText = (session: SessionStatus, json: boolean) =>
	json ? JSON.stringify(session, undefined, 2) : formatSession(session)

/** Each lens's photos, its name padded to the longest; none for a phone program that tells none. */
const photoLines = ({ lenses }: PhoneCameras) => {
	const width = Math.max(...lenses.map(({ name }) => name.length))
	return lenses.flatMap(({ name, photos }) => {
		if (!photos) return []
		const told = photos.map(
			({ format, size, maximumResolution }) => `${format} ${size}${maximumResolution ? ' at maximum resolution' : ''}`,
		)
		return `  ${name.padEnd(width)}  photo ${told.join(', ') || 'none'}`
	})
}

/** `hwio status` for people, a line per device: a computer's streams; a phone's lenses as `hwio` names them with their zoom, and whether back + front stream at once (a side's lenses always stream together), then a line per lens of the photos it gives. */
export const formatStatus = (phones: DeviceStatus[]) =>
	phones
		.map((phone) => {
			const label =
				phone.serial === COMPUTER
					? `${COMPUTER} (this computer)`
					: phone.model
						? `${phone.model} (${phone.serial})`
						: phone.serial
			if ('error' in phone) return `${label}: ${phone.error}`
			if ('streams' in phone)
				return `${label}: ${computerStreams(phone.streams.map((x) => x.name))
					.toSorted()
					.join(', ')}`
			const lenses = phone.cameras.lenses.map(({ name, zoom }) => `${name} ${zoom}×`)
			const both = canStream(phone.cameras, ['back', 'front']) ? 'back + front at once' : 'back or front, not both'
			return [`${label}: ${lenses.join(', ')} — ${both}`, ...photoLines(phone.cameras)].join('\n')
		})
		.join('\n')
