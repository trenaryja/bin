import { feedName, NO_BOUND, type Stream, type StreamOptions } from './core'
import type { Chosen, DeviceGroup } from './driver'
import type { MemorySample } from './growth'
import type { Log } from './log'
import type { Ceiling, Remembered } from './remembered'
import { type FeedStatus, type PhoneHealth, THERMAL } from './status'
import { floorMisses, type Steer } from './steer'
import { type Cap, nextStep, type Stepped, stepTo } from './thermal'

/** `health`'s heat as a `THERMAL` index, none if unread. */
export const heat = (health: PhoneHealth | undefined) => (health ? THERMAL.indexOf(health['thermal.native']) : 0)

/** Whether `health` reads thermal severe or worse, where Android throttles the cameras. */
export const severe = (health: PhoneHealth | undefined) => heat(health) >= THERMAL.indexOf('severe')

/** The glass each side's default camera opens at 1×, by the server's naming (`Lens` in `HwioServer.java`): what's learned for one holds for the other, since both run the same sensor (the Pixel 5a's full sensor crashed the camera service as `wide` and again as `back`, measured). */
const GLASS: Partial<Record<Stream, Stream>> = { back: 'wide', front: 'front-wide' }

/** Where what's learned for `streams` running together on `phone` is kept (ceilings, relays, refusals): another set may hold more. */
export const ceilingKey = (phone: string, streams: readonly Stream[]) =>
	`${phone}:${streams
		.map((stream) => GLASS[stream] ?? stream)
		.toSorted()
		.join('+')}`

/** Where what's learned for `streams` running together on `phone` is kept (ceilings, relays, refusals), per dynamic range asked: a 10-bit camera mode has limits of its own, which mustn't bound the 8-bit one (the Pixel 7 Pro's HLG held 4K30 yet failed 60 fps at every size, where its 8-bit mode holds 60, measured). */
export const setKey = ({ dynamicRange }: Pick<Recovery, 'dynamicRange'>, phone: string, streams: readonly Stream[]) => {
	const key = ceilingKey(phone, streams)
	const range = dynamicRange(phone)
	return range === 'sdr' ? key : `${key}#${range}`
}

/** Where `streams` on `phone` keep their learned relay path: per rate asked as well (`asked`, else `fps`), since the relay's GPU pass costs per frame — the Pixel 5a learned it at 30 fps, where it carried every frame, and then delivered 93 of 240 fps through it against 222 straight to the encoder (measured). */
export const relayKey = (
	recovery: Pick<Recovery, 'asked' | 'dynamicRange'>,
	phone: string,
	streams: readonly Stream[],
	fps?: number,
) => {
	const key = setKey(recovery, phone, streams)
	const rate = recovery.asked.get(key)?.fps ?? fps
	return rate === undefined ? key : `${key}@${rate >= NO_BOUND ? 'max' : rate}`
}

/** `group`'s streams' largest chosen size, long and short side, as a cap that shrinks none of them. */
const sizeCap = (chosen: ReadonlyMap<string, Chosen>, phone: string, streams: readonly Stream[]) => {
	const sizes = streams.flatMap((stream) => {
		const camera = chosen.get(feedName({ phone, stream }))
		return camera ? [camera] : []
	})
	return {
		long: Math.max(...sizes.map(({ width, height }) => Math.max(width, height))),
		short: Math.max(...sizes.map(({ width, height }) => Math.min(width, height))),
	}
}

export type Recovery = {
	feeds: Map<string, FeedStatus>
	groups: ReadonlyMap<
		string,
		{ phone: string; streams: readonly Stream[]; runner: Pick<DeviceGroup, 'set' | 'answers'> }
	>
	chosen: ReadonlyMap<string, Chosen>
	/** Each running set's (`ceilingKey`) highest frame rate and largest size it held, learned this session. Size too: at a lower rate the server picks a larger size for the same encoder load, and the Pixel 5a's pair, short at 720p60, fell short again at 1080p30 (measured). */
	ceilings: Map<string, Ceiling>
	/** Each running set's (`relayKey`) learned relay path, for phones whose relay is `auto`. */
	relays: Map<string, 'on' | 'off'>
	/** Each streaming phone's recent camera-service sizes, since its cameras last went live. */
	memory: Map<string, MemorySample[]>
	remembered: Remembered
	/** Each running set (`ceilingKey`) that has stalled once and been restarted. */
	stalled: Set<string>
	/** Each running set (`ceilingKey`) stepped down under thermal severe, which stays live at a lower rate or size instead of waiting dark (`nextStep`). */
	stepped: Map<string, Stepped>
	/** Each running set whose heat-learned cap or refusal was lifted once on cooling: learned again, it stays (heat wasn't the cause). */
	lifted: Set<string>
	/** Each feed failed by stalling: when it next retries, and the wait after that one (doubling). */
	retries: Map<string, { at: number; wait: number }>
	/** Each running set (`ceilingKey`) under a learned cap it may climb from (`retryCaps`): when it next tries a rate up, the wait after that, and the rate it last tried. */
	capRetries: Map<string, { at: number; wait: number; probing?: Cap }>
	/** Each running set's (`ceilingKey`) caps that fell short again on a retry, or came from an earlier session: only these are remembered, so a Wi-Fi burst's shortfall stays this session's. */
	confirmed: Set<string>
	/** Each running set's (`ceilingKey`) rate and size asked before any cap but a refusal: where climbing stops. */
	asked: Map<string, Cap>
	/** Each set (`ceilingKey`) whose phone's hardware refused more below thermal severe: the most it asks from then on, remembered (`stepDownOverloaded`). */
	refused: Map<string, Cap>
	/** Each set (`ceilingKey`) refused more at thermal severe or worse, with that heat (`THERMAL` index): this session's only, lifted once the phone cools to none unless refused again after a lift (`lifted`). The Pixel 5a's encoder failed at its full sensor at thermal critical, where cool it had run 4032x3024 (measured). */
	refusedHot: Map<string, Cap & { thermal: number }>
	/** A phone's last-read health. */
	health: (phone: string) => PhoneHealth | undefined
	/** What steers a phone's auto quality (`prefer`, floors). */
	steer: (phone: string) => Steer
	/** The relay path a phone is told to take: only `auto` is the session's to learn. */
	relay: (phone: string) => StreamOptions['relay']
	/** `phone`'s dynamic range asked, which keys what's learned (`setKey`). */
	dynamicRange: (phone: string) => StreamOptions['dynamicRange']
	log: Log
	changed: () => void
}

/** The cap `restartStalled` and `restartSlower` set: `fps`, at the set's sizes now and the phone's heat now. */
export const ceilingAt = (recovery: Recovery, phone: string, streams: readonly Stream[], fps: number) => ({
	fps,
	...sizeCap(recovery.chosen, phone, streams),
	thermal: recovery.lifted.has(setKey(recovery, phone, streams)) ? 0 : heat(recovery.health(phone)),
})

export const remember = ({ ceilings, confirmed, relays, refused, remembered }: Recovery) =>
	remembered.save({
		ceilings: Object.fromEntries(
			ceilings.entries().filter(([key, { thermal }]) => thermal === 0 && confirmed.has(key)),
		),
		relays: Object.fromEntries(relays),
		refused: Object.fromEntries(
			refused
				.entries()
				.map(([key, cap]) => [
					key,
					Object.fromEntries(Object.entries(cap).filter(([, side]) => Number.isFinite(side))),
				]),
		),
	})

/** Sets (or, with none, forgets) `key`'s cap; one learned cool is remembered for the next session. */
export const learn = (recovery: Recovery, key: string, ceiling?: Ceiling) => {
	const { ceilings, confirmed } = recovery
	const before = ceilings.get(key)
	if (ceiling) ceilings.set(key, ceiling)
	else {
		ceilings.delete(key)
		confirmed.delete(key)
	}
	if (ceiling?.thermal === 0 || before?.thermal === 0) remember(recovery)
}

/** The first wait before a feed failed by stalling retries: a phone that sheds the load cools a level within a minute (Pixel 5a and 7 Pro, severe -> moderate, measured). */
export const RETRY_MS = 60_000
/** The longest wait between retries, so a feed that can't run beside the rest costs its siblings a ~1.5 s restart at most this often. */
export const RETRY_MAX_MS = 16 * 60_000

/** The rate a retry of a camera short of its floor asks for: `floors.fps` or the next rate up from the held one, whichever is lower, so a success lands on the floor and a failure falls back one step (60 fps arrived at 1.0-1.5 fps on the Pixel 5a at thermal severe, measured). */
export const floorRate = ({ fps, rates }: { fps: number; rates: readonly number[] }, floor: number | undefined) =>
	Math.min(floor ?? Infinity, rates.findLast((rate) => rate > fps) ?? fps)

/** Whether `ceiling` holds a smaller size than was `asked`. */
const below = (ceiling: Cap, asked: Cap | undefined) =>
	asked !== undefined && (ceiling.long < asked.long || ceiling.short < asked.short)

/** The cap a climb from `ceiling` tries, undefined to lift it: below a floor, the rate `floorRate` asks for; below the rate `asked`, the next rate up any camera lists; at it, the next larger of the cameras' own sizes (each lists its lens's whole ladder, `SERVER.chosen`), up to the size asked. */
const climbTo = (
	cameras: readonly Chosen[],
	floors: Steer['floors'],
	ceiling: Ceiling,
	asked: Cap | undefined,
): Ceiling | undefined => {
	const short = cameras.filter((camera) => floorMisses(camera, floors).length > 0)
	if (short.length > 0) return { ...ceiling, fps: Math.min(...short.map((camera) => floorRate(camera, floors.fps))) }
	const fps = Math.min(...cameras.map(({ rates }) => rates.findLast((rate) => rate > ceiling.fps) ?? Infinity))
	if (fps < (asked?.fps ?? Infinity)) return { ...ceiling, fps }
	if (!asked || !below(ceiling, asked)) return
	const fits = cameras
		.flatMap(({ sizes }) => sizes)
		.filter(
			({ long, short: side }) =>
				long * side > ceiling.long * ceiling.short && long <= asked.long && side <= asked.short,
		)
	const [size] = fits.toSorted((a, b) => a.long * a.short - b.long * b.short)
	// The size asked is no cap: lifting it gives back the rate asked too.
	if (!size || (size.long >= asked.long && size.short >= asked.short)) return
	return { ...ceiling, fps: Math.min(fps, asked.fps), long: size.long, short: size.short }
}

/** A cap's rate, with its size when `than`'s differs. */
const capText = (cap: Cap, than: Cap) =>
	`${cap.fps} fps${cap.long === than.long && cap.short === than.short ? '' : `, ${cap.long}x${cap.short}`}`

/** What a climb of `set` from `ceiling` to `next` (none: lifted) logs, `short` naming the floor it missed, if any. */
const climbText = (set: string, short: string | undefined, ceiling: Cap, next: Cap | undefined) =>
	short && next
		? `${set} ${short}; retrying at ${next.fps} fps, not its learned ${ceiling.fps} fps cap`
		: `${set} held its ${capText(ceiling, ceiling)} cap; ${next ? `trying ${capText(next, ceiling)}` : 'restarting without it'}`

/**
 * Raises each running set's learned cap once its wait is up: a cap is where a set last held, never a verdict, since a Wi-Fi burst (RTT 0.4–1 s for minutes, measured) falls short like a phone that can't keep up.
 * - Below a floor (hot or cool): to the rate `floorRate` asks for, a floor being a promise to try.
 * - Cool, below the rate or size asked: one rate up, then one size up, then no cap at all (`climbTo`). A hot cap lifts on cooling instead.
 * - A try that held climbs again after `RETRY_MS`; each one in a row that fell short (`restartSlower` caps it again) waits twice as long as the last, up to `RETRY_MAX_MS`, so a phone that can't hold more costs its set a ~1.5 s restart and a short stutter at most that often.
 */
export const retryCaps = (recovery: Recovery, enqueue: (what: string, run: () => Promise<void>) => Promise<void>) => {
	const { groups, chosen, ceilings, capRetries, asked, steer, log } = recovery
	for (const { phone, streams, runner } of groups.values()) {
		const key = setKey(recovery, phone, streams)
		const ceiling = ceilings.get(key)
		const { floors } = steer(phone)
		const cameras = streams.flatMap((stream) => chosen.get(feedName({ phone, stream })) ?? [])
		const short = cameras.flatMap((camera) => floorMisses(camera, floors))
		const want = asked.get(key)
		const climbing = ceiling?.thermal === 0 && (ceiling.fps < (want?.fps ?? Infinity) || below(ceiling, want))
		if (short.length === 0 && !climbing) {
			capRetries.delete(key)
			continue
		}
		const now = Date.now()
		const retry = capRetries.get(key) ?? { at: now + RETRY_MS, wait: RETRY_MS }
		capRetries.set(key, retry)
		if (!ceiling || now < retry.at) continue
		// `wait` is what a try that falls short waits next (`restartSlower`); one that held starts the doubling over.
		const held = retry.probing !== undefined && ceiling.fps >= retry.probing.fps && ceiling.long >= retry.probing.long
		const wait = Math.min((held ? RETRY_MS : retry.wait) * 2, RETRY_MAX_MS)
		const next = climbTo(cameras, floors, ceiling, want)
		if (next?.fps === ceiling.fps && next.long === ceiling.long && next.short === ceiling.short) {
			capRetries.set(key, { at: now + wait, wait })
			continue // nothing above the held cap to try: a restart would change nothing
		}
		learn(recovery, key, next)
		if (next) capRetries.set(key, { at: now + RETRY_MS, wait, probing: next })
		else capRetries.delete(key)
		log(climbText(streams.join('+'), short[0], ceiling, next), { phone })
		void enqueue('climbing a learned cap', () => runner.set(streams))
	}
}

/** Learns `ceiling` for `key` after it failed to hold more: this session's only, unless it failed on a climb (`retryCaps`), which is the phone, not a burst, so it's remembered, its wait already doubled. */
export const learnFailure = (recovery: Recovery, key: string, ceiling: Ceiling) => {
	const { capRetries, confirmed } = recovery
	const retry = capRetries.get(key)
	if (retry?.probing === undefined) capRetries.set(key, { at: Date.now() + RETRY_MS, wait: RETRY_MS })
	else {
		confirmed.add(key)
		capRetries.set(key, { at: Date.now() + retry.wait, wait: retry.wait })
	}
	learn(recovery, key, ceiling)
}

/**
 * The hardware couldn't run `streams` on `phone` as `chosen` (an encoder failed, a session wouldn't configure, the camera errored): refuses that set anything above one notch down its cameras' own ladders, remembered at once and never climbed past, since each try can cost a camera-service restart (~35 s on the Pixel 5a, measured; removing its `refused` entry retries). False with nothing left to lower.
 * - Cameras at different rates lower the fastest one's rate; at one rate, the largest one's size, since a larger frame is what an encoder or session runs out of.
 * - In a 10-bit dynamic range, the rate first while one is lower: the Pixel 7 Pro's HLG failed 60 fps at every size from 720p, and held 4K at 30 (measured).
 */
export const stepDownOverloaded = (
	recovery: Recovery,
	{
		phone,
		streams,
		chosen,
		why,
	}: { phone: string; streams: readonly Stream[]; chosen: ReadonlyMap<Stream, Chosen>; why: string },
) => {
	const cameras = streams.flatMap((stream) => chosen.get(stream) ?? [])
	const [first] = cameras
	if (!first) return false
	const area = ({ width, height }: Chosen) => width * height
	const even =
		cameras.every(({ fps }) => fps === first.fps) &&
		(recovery.dynamicRange(phone) === 'sdr' || cameras.every(({ fps, rates }) => rates.every((rate) => rate >= fps)))
	const camera = cameras.reduce((best, one) => ((even ? area(one) > area(best) : one.fps > best.fps) ? one : best))
	const step = nextStep(even ? { ...camera, rates: [] } : camera, recovery.steer(phone), true)
	if (!step) return false
	const key = setKey(recovery, phone, streams)
	const before = refusalOf(recovery, key)
	// Only the side stepped is bounded: the Pixel 5a refused its full sensor at 30 fps, and a bound on its rate too kept it from 1080p at 240 (measured).
	const bound = {
		fps: Math.min(before?.fps ?? Infinity, even ? Infinity : step.fps),
		long: Math.min(before?.long ?? Infinity, even ? step.long : Infinity),
		short: Math.min(before?.short ?? Infinity, even ? step.short : Infinity),
	}
	const read = recovery.health(phone)
	const hot = severe(read) && !recovery.lifted.has(key)
	if (hot) recovery.refusedHot.set(key, { ...bound, thermal: heat(read) })
	else {
		recovery.refusedHot.delete(key)
		recovery.refused.set(key, bound)
		remember(recovery)
	}
	const until = hot
		? `while thermal ${read?.thermal}, until it cools to nominal`
		: `from now on (remembered in ${recovery.remembered.where}; remove its refused entry to retry)`
	recovery.log(`${streams.join('+')}: ${why}; restarting at ${refusalText(bound)} at most, ${until}`, {
		phone,
		level: 'warning',
	})
	return true
}

/** A refusal's bounded sides: `<fps> fps`, `<long>x<short>`, or both. */
const refusalText = ({ fps, long, short }: Cap) =>
	[Number.isFinite(fps) && `${fps} fps`, Number.isFinite(long) && `${long}x${short}`].filter(Boolean).join(', ')

/** The most `key`'s set may ask for: the tighter of its refusals, remembered and hot (`Recovery.refusedHot`). */
const refusalOf = ({ refused, refusedHot }: Recovery, key: string): Cap | undefined => {
	const cool = refused.get(key)
	const hot = refusedHot.get(key)
	if (!cool || !hot) return cool ?? hot
	return {
		fps: Math.min(cool.fps, hot.fps),
		long: Math.min(cool.long, hot.long),
		short: Math.min(cool.short, hot.short),
	}
}

/** `options` within `limits`, each side and the rate, the long side staying `options`'s long side. */
const within = (options: StreamOptions, limits: readonly Cap[]): StreamOptions => {
	const wide = options.width >= options.height
	const long = Math.min(Math.max(options.width, options.height), ...limits.map((cap) => cap.long))
	const short = Math.min(options.width, options.height, ...limits.map((cap) => cap.short))
	return {
		...options,
		fps: Math.min(options.fps, ...limits.map((cap) => cap.fps)),
		width: wide ? long : short,
		height: wide ? short : long,
	}
}

/** `options` for `streams` on `phone`, within what its hardware refused, the rate and size the set was learned to hold, and `hold` from now, a heat step climbed back like a stall's once the phone cools (`stepTo`). Logs each cap the first time it applies, `told` holding those logged. */
export const capOptions = (
	recovery: Recovery,
	told: Set<string>,
	{ phone, streams, options, hold }: { phone: string; streams: readonly Stream[]; options: StreamOptions; hold?: Cap },
): StreamOptions => {
	const key = setKey(recovery, phone, streams)
	const set = streams.join('+')
	const refusal = refusalOf(recovery, key)
	const asked = within(options, refusal ? [refusal] : [])
	recovery.asked.set(key, {
		fps: asked.fps,
		long: Math.max(asked.width, asked.height),
		short: Math.min(asked.width, asked.height),
	})
	if (hold) stepTo(recovery.stepped, key, hold)
	const ceiling = recovery.ceilings.get(key)
	if (refusal && !told.has(`refused ${key}`)) {
		told.add(`refused ${key}`)
		recovery.log(
			`${set} asks ${refusalText(refusal)} at most: its hardware refused more (remembered in ${recovery.remembered.where}; remove its refused entry to retry)`,
			{ phone },
		)
	}
	if (ceiling?.thermal === 0 && !told.has(key)) {
		told.add(key)
		const when = recovery.confirmed.has(key) ? `before (remembered in ${recovery.remembered.where})` : 'this session'
		recovery.log(
			`${set} capped at ${ceiling.fps} fps, ${ceiling.long}x${ceiling.short}: the most it held ${when}; trying higher once it holds`,
			{ phone },
		)
	}
	return within(
		asked,
		[ceiling, recovery.stepped.get(key)?.caps.at(-1)].filter((cap) => cap !== undefined),
	)
}
