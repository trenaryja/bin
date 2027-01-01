import { AUTO, type Feed, type Group, groupOf, type Held, isAudio, type Picture, type Stream } from './core'
import { groupKey, wanted } from './recover'
import { type FeedState, type FeedStatus, isBusy } from './status'

/** Where a feed holds the encoder it chose: live, or retrying, which comes back with the choice that fit beside the rest (a phone back after a drop). */
const HOLDING: ReadonlySet<FeedState> = new Set(['live', 'retrying'])
/** A feed as the encoder budget reads it, among every phone's. */
type Encoding = Pick<FeedStatus, 'state' | 'error' | 'chosen'> & { feed: Feed }
/** Whether a feed's next choice is still to come: starting, or waiting for another app to let go of its camera (`isBusy`), which starts the moment it does. */
const isStarting = (feed: Encoding) => feed.state === 'starting' || isBusy(feed)
const pictureOn = (phone: string, feeds: Iterable<Encoding>) =>
	[...feeds].filter(({ feed }) => feed.phone === phone && !isAudio(feed.stream))
const longShort = ({ width, height }: Pick<Picture, 'width' | 'height'>) =>
	[Math.max(width, height), Math.min(width, height)] as const
/**
 * The encoder a starting feed counts as: the most its group's next start may ask for (`ceiling`, its size and fps bounds), since its last choice is from a run it left (a turn, a changed set, a step up) and its next may be larger.
 * - An axis past the most every phone was measured holding per camera (`AUTO`) counts at that, or at its last choice where larger: `max` asks 4x that at 1000 fps, which no encoder takes, so the server would count it as all of one and refuse.
 * - Upright like its last choice (a screen held portrait), else like the ceiling.
 */
export const requestedHeld = (
	stream: Stream,
	ceiling: Picture,
	chosen?: Pick<Picture, 'width' | 'height' | 'fps'>,
): Held => {
	const [long, short] = longShort(ceiling)
	const [lastLong, lastShort] = chosen ? longShort(chosen) : [0, 0]
	const [measuredLong, measuredShort] = longShort(AUTO)
	const side = {
		long: Math.min(long, Math.max(lastLong, measuredLong)),
		short: Math.min(short, Math.max(lastShort, measuredShort)),
	}
	const fps = Math.min(ceiling.fps, Math.max(chosen?.fps ?? 0, AUTO.fps))
	const upright = (chosen ?? ceiling).height > (chosen ?? ceiling).width
	const [width, height] = upright ? [side.short, side.long] : [side.long, side.short]
	return { stream, width, height, fps, starting: true }
}
/** The encoders `group` on `phone` counts beside it: every other group's picture there, by the encoder it chose while it holds one (`HOLDING`), and while starting (`isStarting`) by the most it may ask for (`requestedHeld` at its group's `ceiling`), so groups restarting together count each other's next choice or more; a sound takes none, and a feed that never went live none until it starts. */
export const heldBeside = (
	{ phone, group }: { phone: string; group: Group },
	feeds: Iterable<Encoding>,
	ceiling: (group: Group) => Picture,
): Held[] =>
	pictureOn(phone, feeds)
		.filter(({ feed }) => groupOf(feed.stream) !== group)
		.flatMap((encoding) => {
			const { state, chosen, feed } = encoding
			const { stream } = feed
			if (isStarting(encoding)) return requestedHeld(stream, ceiling(groupOf(stream)), chosen)
			if (!HOLDING.has(state) || !chosen) return []
			return { stream, width: chosen.width, height: chosen.height, fps: chosen.fps }
		})
/** A feed that holds no encoder and isn't about to take one back: what a group gave way to once it stopped. */
const STOPPED: ReadonlySet<FeedState | undefined> = new Set(['off', 'failed', undefined])
/** Whether a failed feed comes back on its own: one failed by stalling waits for its retry. */
type Returns = (feed: Feed) => boolean
/** Whether `now`, a stream as it stands (undefined: gone), stopped: off, gone, or failed and not coming back on its own. */
const stopped = (now: Encoding | undefined, returns: Returns) =>
	STOPPED.has(now?.state) && (now?.state !== 'failed' || !returns(now.feed))
/** Whether a stream counted at `counted` gave way: it stopped, or holds less than counted on some axis and more on none (a starting peer counted at its ceiling that settled smaller). */
const gaveWay = (counted: Held, now: Encoding | undefined, returns: Returns) => {
	if (stopped(now, returns)) return true
	if (!now?.chosen || !HOLDING.has(now.state) || isStarting(now)) return false
	const [long, short] = longShort(now.chosen)
	const [countedLong, countedShort] = longShort(counted)
	const less = [long - countedLong, short - countedShort, now.chosen.fps - counted.fps]
	return less.every((by) => by <= 0) && less.some((by) => by < 0)
}
const at = (here: readonly Encoding[], stream: Stream) => here.find(({ feed }) => feed.stream === stream)
const startingBeside = (here: readonly Encoding[], group: Group) =>
	here.some((encoding) => groupOf(encoding.feed.stream) !== group && isStarting(encoding))
/** A group's start on its phone, and the encoders it counted beside it then (`heldBeside`). */
type Started = { phone: string; group: Group; held: readonly Held[] }
/** Whether `group` on `phone`, started beside `held`, restarts to step back up: it is live, a feed it counted gave way (`gaveWay`), and no other group there is starting, so what it counts next is what the phone runs. */
export const stepsUp = ({ phone, group, held }: Started, feeds: Iterable<Encoding>, returns: Returns) => {
	const here = pictureOn(phone, feeds)
	return (
		here.some(({ feed, state }) => groupOf(feed.stream) === group && state === 'live') &&
		held.some((counted) => gaveWay(counted, at(here, counted.stream), returns)) &&
		!startingBeside(here, group)
	)
}
/** Whether `refused`, failed beside its phone's other encoders (`beside`, from `SERVER.refusedBeside`), starts again: every stream it was refused beside gave way against what its group's last start counted (`counted`, `gaveWay`), or stopped where that start counted none of it, and no other group there is starting, so it counts what runs. */
export const comesBack = (
	refused: Encoding & Pick<FeedStatus, 'beside'>,
	counted: readonly Held[],
	feeds: Iterable<Encoding>,
	returns: Returns,
) => {
	const named = refused.state === 'failed' ? (refused.beside ?? []) : []
	const here = pictureOn(refused.feed.phone, feeds)
	const gone = (stream: Stream) => {
		const held = counted.find((count) => count.stream === stream)
		return held ? gaveWay(held, at(here, stream), returns) : stopped(at(here, stream), returns)
	}
	return named.length > 0 && named.every(gone) && !startingBeside(here, groupOf(refused.feed.stream))
}

/** What a queued restart does once its turn comes: step its group up on the streams it runs, or bring `back` its refused streams with it (which steps it up too); undefined: nothing, no longer due. */
export type Due = { stepUp: true } | { back: readonly Stream[] } | undefined

/**
 * What each group started beside on its phone, so one stepped down for another group's encoder steps back up once that one stops or settles smaller (`stepsUp`), and a feed refused beside them starts again once they stop or settle smaller than its group's start counted (`comesBack`).
 * - `ceiling`: the most `group` on `phone` asks for at its next start, what a starting feed of it counts as (`requestedHeld`).
 * - `returns`: whether a failed feed comes back on its own (a stall's retry), so it still holds its place.
 * - `restart` is told which group to restart, and queues it; `due`, asked when its turn comes, re-checks against the group's latest start and what runs then (`Due`).
 */
export const encoderSeam = (
	{
		feeds,
		ceiling,
		returns,
	}: {
		feeds: ReadonlyMap<string, FeedStatus>
		ceiling: (phone: string, group: Group) => Picture
		returns: (feed: Feed) => boolean
	},
	restart: (phone: string, group: Group, due: () => Due) => void,
) => {
	const started = new Map<string, Started>()
	const queued = new Set<string>()
	let closed = false
	const restartOf = (phone: string, group: Group): Due => {
		const start = started.get(groupKey(phone, group))
		const back = feeds
			.values()
			.filter(({ feed }) => feed.phone === phone && groupOf(feed.stream) === group)
			.filter((status) => wanted(status) && comesBack(status, start?.held ?? [], feeds.values(), returns))
			.map(({ feed }) => feed.stream)
			.toArray()
		if (back.length > 0) return { back }
		if (start && stepsUp(start, feeds.values(), returns)) return { stepUp: true }
	}
	const due = (phone: string, group: Group) => () => {
		const key = groupKey(phone, group)
		queued.delete(key)
		const restarting = closed ? undefined : restartOf(phone, group)
		if (restarting) started.delete(key)
		return restarting
	}
	return {
		/** Records what `group` on `phone` counts as it starts (`heldBeside`), for `check`, and returns it. */
		starting: (phone: string, group: Group) => {
			const held = heldBeside({ phone, group }, feeds.values(), (peer) => ceiling(phone, peer))
			started.set(groupKey(phone, group), { phone, group, held })
			return held
		},
		/** Queues a restart for each group that steps up or gets a refused feed back now, and has none queued. */
		check: () => {
			if (closed) return
			const groups = new Map<string, { phone: string; group: Group }>()
			const add = (phone: string, group: Group) => groups.set(groupKey(phone, group), { phone, group })
			for (const { phone, group } of started.values()) add(phone, group)
			for (const { feed, state } of feeds.values()) if (state === 'failed') add(feed.phone, groupOf(feed.stream))
			for (const [key, { phone, group }] of groups) {
				if (queued.has(key) || !restartOf(phone, group)) continue
				queued.add(key)
				restart(phone, group, due(phone, group))
			}
		},
		/** Stops: nothing more is queued, and nothing queued is due, so a closing session launches nothing. */
		close: () => {
			closed = true
		},
	}
}
