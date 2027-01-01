import { messageOf } from '@trenaryja/config'
import * as R from 'remeda'
import { alignment, holdOf, isAligned, isHeld, latencyBook, oncePerFrame } from './clock'
import type { DeviceReadings } from './computed'
import { type Feed, feedName, feedSpec, groupOf, isAudio, type IsPhone, SERVER, soundOf } from './core'
import { type DeviceGroup, RETRY_MS } from './driver'
import { type Carried, type FeedHub, feedHub, type FeedSource, rawStream } from './hub'
import { lateness } from './late'
import type { Log } from './log'
import { keepReading } from './readingsHub'
import { groupKey, markFeed, wanted } from './recover'
import { asksAny, type Rates, type Reading } from './signals'
import type { FeedStatus } from './status'
import { SHORTFALL_MS } from './watchFeeds'

const feedSourceOf =
	(feeds: ReadonlyMap<string, FeedStatus>, portOf: (feed: Feed) => number | undefined): FeedSource =>
	(name) => {
		const status = feeds.get(name)
		const port = status && wanted(status) ? portOf(status.feed) : undefined
		return status && port !== undefined ? { port, stream: status.feed.stream } : undefined
	}

/** Whether a frame came out of what queued before its feed was read (up to a keyframe interval of it): from each fresh connection until one lands no faster than it was captured. Counted as latency, those held a feed read again at a 0.8 s delay for 10 s (measured). */
const queuedBefore = () => {
	const last = new Map<string, { ptsUs: number; atMs: number }>()
	return (name: string, frame: { ptsUs: number; atMs: number; first: boolean }) => {
		const was = last.get(name)
		const live = !frame.first && (!was || (frame.atMs - was.atMs) * 1000 >= (frame.ptsUs - was.ptsUs) / 2)
		if (live) last.delete(name)
		else last.set(name, frame)
		return !live
	}
}

/** Where a session's feeds are read from: each feed's port on its device's group and the hub that shares it; each frame read lands in the `latencies` returned, against its device's clock (each fresh connection `restarted`, as a restart may change it), and `hold` says how long a picture frame of an `aligned` feed (`syncOf`) waits to land at the delay the feeds share (`alignment`, one frame of `frameMs`). */
export const feedReading = ({
	feeds,
	groups,
	syncOf,
	frameMs,
	log,
}: {
	feeds: ReadonlyMap<string, FeedStatus>
	groups: ReadonlyMap<string, { runner: DeviceGroup }>
	syncOf: (phone: string) => 'aligned' | 'fastest'
	frameMs: number
	log: Log
}) => {
	const latencies = latencyBook()
	const runnerOf = ({ phone, stream }: Feed) => groups.get(groupKey(phone, groupOf(stream)))?.runner
	const late = lateness()
	const queued = queuedBefore()
	const hub = feedHub(
		feedSourceOf(feeds, (feed) => runnerOf(feed)?.port(feed.stream)),
		(name, { ptsUs }, atMs, first) => {
			const status = feeds.get(name)
			const runner = status && runnerOf(status.feed)
			if (first) {
				latencies.restarted(name)
				late.forget(name)
			}
			if (queued(name, { ptsUs, atMs, first })) return
			latencies.heard(name, ptsUs, atMs, runner?.clock())
			const age = status && !isAudio(status.feed.stream) ? latencies.age(name, ptsUs, atMs, runner?.clock()) : undefined
			if (age !== undefined && late.heard(name, age, atMs)) void runner?.control(`late ${status?.feed.stream}`)
		},
	)
	const aligned = (status: FeedStatus) =>
		isAligned({
			audio: isAudio(status.feed.stream),
			sync: syncOf(status.feed.phone),
			rate: hub.rate(feedName(status.feed)),
		})
	const shared = alignment({
		frameMs,
		log: (line) => log(line),
		p95s: (nowMs) =>
			feeds
				.values()
				.filter(aligned)
				.map((status) => latencies.of(feedName(status.feed), nowMs)?.p95)
				.filter(R.isDefined)
				.toArray(),
	})
	return {
		hub,
		latencies,
		/** What to take from `performance.now()`'s clock for the one feed `name`'s frames are stamped on (`latencyBook`). */
		offsetMs: (name: string) => {
			const status = feeds.get(name)
			return latencies.offsetMs(name, status && runnerOf(status.feed)?.clock())
		},
		doubt: latencies.doubt,
		/** What recovery reads of each feed's frames: how fast they arrive, and whether they came late lately (`lateness`): a shortfall then is its link's, which its device's bitrate answers, not its camera's. */
		links: {
			rate: hub.rate,
			congested: (name: string) => late.congested(name, performance.now(), SHORTFALL_MS),
		},
		hold: oncePerFrame((name: string, ptsUs: number, atMs: number) => {
			const status = feeds.get(name)
			const clock =
				status && isHeld({ sync: syncOf(status.feed.phone), rate: hub.rate(name) })
					? runnerOf(status.feed)?.clock()
					: undefined
			return clock ? holdOf(latencies, shared, { name, ptsUs, atMs, clock }) : 0
		}),
	}
}

/** One access unit for a page: `holdMs`, how long it waits before it is decoded. */
export type ViewFrame = { data: Uint8Array; key: boolean; ptsUs: number; holdMs: number }

/** What `feed`'s stream carries of its device's readings at `rates`: read for it while it streams, and a read that fails tried again as often as the feed is, so a phone back from a drop has both. */
const carriedOf = (
	feed: Feed,
	rates: Rates,
	{
		readings,
		offsetMs,
		doubt,
		log,
	}: {
		readings?: Pick<DeviceReadings, 'read' | 'whenMs'>
		/** Why the feed `from`'s readings are held back or may be dated wrong (`latencyBook`). */
		doubt: (from: string) => string | undefined
		log: Log
	} & Pick<Carried, 'offsetMs'>,
): Carried | undefined => {
	if (!asksAny(rates)) return
	if (!readings) throw new Error('this session reads no sensors')
	const said = new Set<string>()
	return {
		...R.pick(readings, ['whenMs']),
		// Asked only while readings wait to go, so a doubt is said by the stream it touches, once.
		offsetMs: (from) => {
			const why = doubt(from)
			if (why && !said.has(why)) {
				said.add(why)
				log(why, { ...feed, level: 'warning' })
			}
			return offsetMs(from)
		},
		follow: (heard) => {
			const over = new AbortController()
			let failing = false
			const failed = (error: unknown) => {
				if (!failing)
					log(`its stream goes on without readings until they can be read again: ${messageOf(error)}`, {
						...feed,
						level: 'warning',
					})
				failing = true
			}
			const passed = (pass: readonly Reading[]) => {
				failing = false
				heard(pass)
			}
			const who = `${feedSpec(feed)}'s stream`
			void keepReading(
				readings.read,
				{ device: feed.phone, rates, who, signal: over.signal, retryMs: RETRY_MS },
				{ heard: passed, failed },
			)
			return () => over.abort()
		},
	}
}

/** The verbs that read a session's feeds: each reader keeps its feed streaming, on or not, until `lingerMs` after it leaves. */
export const readVerbs = ({
	feeds,
	isPhone,
	hold,
	follow,
	chains,
	lingerMs,
	enqueue,
	reconcile,
	...carrying
}: {
	feeds: Map<string, FeedStatus>
	isPhone: IsPhone
	hold: ReturnType<typeof feedReading>['hold']
	/** A feed's tap, moved to its backup while it is down (`failover`). */
	follow: FeedHub['tap']
	chains: ReadonlyMap<string, readonly Feed[]>
	lingerMs: number
	enqueue: (label: string, work: () => Promise<void>) => Promise<void>
	reconcile: () => Promise<void>
} & Parameters<typeof carriedOf>[2]) => {
	const lingering = new Set<Timer>()
	let over = false
	const count = (read: readonly Feed[], delta: number) =>
		enqueue('opening or closing a reader', async () => {
			for (const feed of read)
				markFeed(feeds, feed, (status) => {
					status.readers = Math.max(0, (status.readers ?? 0) + delta) || undefined
				})
			await reconcile()
		})
	const leave = (read: readonly Feed[]) => {
		if (over) return
		const timer = setTimeout(() => {
			lingering.delete(timer)
			void count(read, -1)
		}, lingerMs)
		lingering.add(timer)
	}
	return {
		/** `feed` as MPEG-TS from its first byte, until cancelled. With `sound`, a picture carries its sound too, in sync (`soundOf`); with `readings`, its device's at those rates (`carrier` in `hub.ts`). */
		stream: async (feed: Feed, { sound: wantSound = false, readings }: { sound?: boolean; readings?: Rates } = {}) => {
			const name = feedName(feed)
			// A failed feed nothing stands in for stays down (`wantedFeeds`): a player would wait on silence forever.
			const down = feeds.get(name)
			if (down?.state === 'failed' && !chains.has(name))
				throw new Error(`${feedSpec(feed)} failed: ${down.error} — \`hwio on\` it to retry`)
			const carried = readings && carriedOf(feed, readings, carrying)
			const heard = wantSound ? soundOf(feed, isPhone) : undefined
			const sound = heard && { phone: feed.phone, stream: heard }
			const read = sound ? [feed, sound] : [feed]
			await count(read, 1)
			return rawStream(follow, name, {
				main: SERVER.pid(feed.stream),
				mic: sound && feedName(sound),
				readings: carried,
				onCancel: () => leave(read),
			})
		},
		/** Shows `feed` frame by frame until the function returned is called; `reset` hears that a new stream starts. `passive` watches without keeping it streaming. */
		view: (
			feed: Feed,
			{ frame, reset }: { frame: (frame: ViewFrame) => void; reset: () => void },
			{ passive = false }: { passive?: boolean } = {},
		) => {
			if (!passive) void count([feed], 1)
			const untap = follow(feedName(feed), {
				frame: ({ data, key, ptsUs }, from) =>
					frame({ data, key, ptsUs, holdMs: hold(from, ptsUs, performance.now()) }),
				drop: reset,
			})
			return () => {
				untap()
				if (!passive) leave([feed])
			}
		},
		/** Runs `work` as a reader of `feed`, which streams until it ends. */
		readWhile: async <T>(feed: Feed, work: () => Promise<T>) => {
			try {
				await count([feed], 1)
				return await work()
			} finally {
				leave([feed])
			}
		},
		/** Lets no departed reader's `lingerMs` outlive the session. */
		forget: () => {
			over = true
			for (const timer of lingering) clearTimeout(timer)
		},
	}
}
