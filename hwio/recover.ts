import {
	capOptions,
	ceilingAt,
	heat,
	learn,
	learnFailure,
	type Recovery,
	relayKey,
	remember,
	RETRY_MAX_MS,
	RETRY_MS,
	retryCaps,
	setKey,
	severe,
	stepDownOverloaded,
} from './caps'
import { type Feed, feedName, type Group, groupOf, type Stream, type StreamOptions } from './core'
import type { Chosen } from './driver'
import { growsThroughRelay, MEMORY_SAMPLES, slope } from './growth'
import type { Ceiling } from './remembered'
import { type FeedStatus, SHARED_THERMAL, startAgain } from './status'
import type { Prefer } from './steer'
import { type Cap, climbOne, climbs, COOL_HOLD_MS, directCollapsed, nextStep, stepTo } from './thermal'
import { ANSWER_MS, FEED_STALL_MS, HOLDS_RATE, SHORTFALL_MS, watchShortfall, watchStalls } from './watchFeeds'

/** The rate of `rates` (highest first) to restart a feed asked for `fps` at, once only `arriving` come: the slowest that carries every frame arriving, else the fastest below `fps` that carries `HOLDS_RATE` of them; undefined to stay. The Pixel 5a's two lenses at 60 send 27–33 (-> 30, sharp, measured); a phone Android throttles for heat (5a at thermal severe: 20 of 30, then 20.5 of 24) settles rather than stepping down again and again. */
export const holdableRate = (rates: readonly number[], fps: number, arriving: number) => {
	const carries = rates.findLast((rate) => rate >= arriving)
	if (carries !== undefined && carries < fps) return carries
	return rates.find((rate) => rate < fps && rate >= arriving * HOLDS_RATE)
}

/** `holdableRate`, led by what the feed `prefer`s: durable takes it; quality the fastest rate below `fps` that still carries `HOLDS_RATE` of what arrives; sync and latency one rung below it, so the encoder has room and latency and the feeds' frame times stay steady. */
export const pickRate = (prefer: Prefer, rates: readonly number[], fps: number, arriving: number) => {
	const carries = holdableRate(rates, fps, arriving)
	if (carries === undefined || prefer === 'durable') return carries
	if (prefer === 'quality') return rates.find((rate) => rate < fps && rate >= arriving * HOLDS_RATE) ?? carries
	return rates[rates.indexOf(carries) + 1] ?? carries
}

/** What a set learned to run straight to the encoder does once it falls short: durable and quality go back through the relay, which held 60 fps where two direct lenses sent 2.5 (Pixel 4 XL, measured) at the cost of the memory growth; sync and latency lean toward headroom, so they slow down (`pickRate`) and stay direct, where 30 fps held. */
export const afterDirectCollapse = (prefer: Prefer) => (prefer === 'sync' || prefer === 'latency' ? 'slower' : 'relay')

/** Whether a feed should stream: on, read, or standing by as a backup. */
export const wanted = ({ on, readers = 0, standby = 0 }: Pick<FeedStatus, 'on' | 'readers' | 'standby'>) =>
	on || readers > 0 || standby > 0

/** The feeds to stream: each wanted one that hasn't failed. */
export const wantedFeeds = (feeds: ReadonlyMap<string, FeedStatus>) =>
	feeds
		.values()
		// A failed feed waits to be turned off and on (or `recoverFeeds` to retry it): any other change restarting its group would bring it back to fail again, interrupting its siblings each time.
		.filter((status) => wanted(status) && status.state !== 'failed')
		.map(({ feed }) => feed)
		.toArray()

export const groupKey = (phone: string, group: Group) => `${phone}\0${group}`

/** A failed feed as if it never started. Its failure goes with it: `hwio ls --json` would otherwise show an off feed, and once on a starting one, still refused beside streams. */
export const clearFailure = (status: FeedStatus) => {
	status.state = 'off'
	delete status.error
	delete status.beside
}

/** Sets `feed`'s status in `feeds` through `change`, marking it starting once it is wanted, and off with its failure (`error`, `beside`) dropped once a failed feed is no longer wanted. */
export const markFeed = (feeds: Map<string, FeedStatus>, feed: Feed, change: (status: FeedStatus) => void) => {
	const name = feedName(feed)
	const status = feeds.get(name) ?? { feed, on: false, state: 'off' }
	change(status)
	if (wanted(status) && status.state === 'off') status.state = 'starting'
	if (!wanted(status) && status.state === 'failed') clearFailure(status)
	feeds.set(name, status)
}

/** Whether a set through the relay may be learned off it: every stream reported its route and none needs the relay (a turn, a clock off the boot clock), and `prefer` isn't latency or sync, where the relay held ~200 ms on both lenses against 145–550 ms straight to the encoder (Pixel 4 XL, 1080p30). */
export const mayLearnDirect = (prefer: Prefer, routes: readonly (Pick<Chosen, 'path' | 'needs'> | undefined)[]) =>
	prefer !== 'sync' && prefer !== 'latency' && routes.every((route) => route?.path === 'relay' && !route.needs)

/** What a learned relay path gave up, for the feed's status. */
const TRADE = { off: 'memory over latency', on: 'frame rate over memory growth' } as const

/** Sets `key`'s relay path, remembered for the next session, and restarts its group on it. */
const learnRelay = async (
	recovery: Recovery,
	{ phone, streams }: { phone: string; streams: readonly Stream[] },
	path: 'on' | 'off',
	why: string,
) => {
	const { groups, relays, log } = recovery
	relays.set(relayKey(recovery, phone, streams), path)
	remember(recovery)
	log(
		`${streams.join('+')} relay=${path}: ${why} (remembered in ${recovery.remembered.where}; remove its entry to retry)`,
		{ phone },
	)
	await groups.get(groupKey(phone, 'camera'))?.runner.set(streams)
}

/** Whether a set the hardware refused straight to the encoder learns the relay instead, remembered, where its relay is `auto`: the Pixel 5a's direct path failed 4:3 sizes from 3264x2448 up (a camera device error, restarting its camera service) that its relay carried at 30 fps (measured), so the route is tried before a size. */
const offDirect = (
	recovery: Recovery,
	{
		phone,
		streams,
		chosen,
		why,
	}: { phone: string; streams: readonly Stream[]; chosen: ReadonlyMap<Stream, Chosen>; why: string },
) => {
	const key = relayKey(recovery, phone, streams)
	if (recovery.relay(phone) !== 'auto' || recovery.relays.get(key) === 'on') return false
	if (chosen.values().every(({ path }) => path !== 'direct')) return false
	recovery.relays.set(key, 'on')
	remember(recovery)
	recovery.log(
		`${streams.join('+')} relay=on: ${why} straight to the encoder; through the relay from now on (remembered in ${recovery.remembered.where}; remove its entry to retry)`,
		{ phone, level: 'warning' },
	)
	return true
}

/** Brings back each feed failed by stalling once its wait is up and its phone is below thermal severe, where the stalls happened (`restartStalled`). */
const retryStalled = (recovery: Recovery, enqueue: (what: string, run: () => Promise<void>) => Promise<void>) => {
	const { feeds, groups, retries, health } = recovery
	for (const [name, { at }] of retries) {
		const status = feeds.get(name)
		// Turned off since: its next failure starts from the first wait again.
		if (!status || !wanted(status)) retries.delete(name)
		if (status?.state !== 'failed' || !wanted(status)) continue
		const { feed } = status
		if (Date.now() < at || severe(health(feed.phone))) continue
		const group = groups.get(groupKey(feed.phone, groupOf(feed.stream)))
		if (!group) continue
		group.streams = [...new Set([...group.streams, feed.stream])]
		void startAgain(recovery, { phone: feed.phone, streams: [feed.stream] }, 'retrying after its stalls', () =>
			enqueue('retrying a stalled feed', () => group.runner.set(group.streams)),
		)
	}
}

/** A group's first stall restarts it, which has brought a frozen lens back (measured); a second, from any of its feeds, fails that feed alone and restarts the group without it, so the phone's other feeds keep streaming. Under thermal severe the first stall instead steps the group down a rung (`nextStep`), back up once it cools; elsewhere slowing down doesn't help: the Pixel 7 Pro at thermal severe stalled one of two lenses at 60, 30 and 15 fps, alternating which (measured), and each lens alone holds. */
const restartStalled = async (recovery: Recovery, feed: Feed) => {
	const { feeds, groups, stalled, retries, stepped, health, steer, chosen, log, changed } = recovery
	const group = groups.get(groupKey(feed.phone, groupOf(feed.stream)))
	if (!group) return
	const key = setKey(recovery, feed.phone, group.streams)
	const camera = chosen.get(feedName(feed))
	const step = camera && severe(health(feed.phone)) ? nextStep(camera, steer(feed.phone)) : undefined
	if (step) {
		stepTo(stepped, key, step)
		stalled.delete(key)
		log(
			`${feed.stream} stalled at thermal ${health(feed.phone)?.thermal}; restarting ${group.streams.join('+')} at ${step.fps} fps, ${step.long}x${step.short}, back up once below serious for ${COOL_HOLD_MS / 1000} s`,
			{ phone: feed.phone },
		)
		return group.runner.set(group.streams)
	}
	if (stalled.has(key)) {
		// Turning it back on retries afresh.
		stalled.delete(key)
		learn(recovery, key)
		const read = health(feed.phone)
		const hot = read && severe(read) ? ` (thermal ${read.thermal}: cooling may help)` : ''
		const wait = Math.min((retries.get(feedName(feed))?.wait ?? RETRY_MS / 2) * 2, RETRY_MAX_MS)
		retries.set(feedName(feed), { at: Date.now() + wait, wait })
		const error = `stalled again after a restart; the phone won't feed it alongside the rest${hot} — retrying from ${new Date(Date.now() + wait).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} once below thermal serious (or turn it off and on)`
		log(`${feed.stream} ${error}`, { phone: feed.phone, level: 'warning' })
		markFeed(feeds, feed, (status) => {
			status.state = 'failed'
			status.error = error
		})
	} else {
		stalled.add(key)
		log(`${feed.stream} stalled: live but no frame for ${FEED_STALL_MS / 1000} s; restarting its camera`, {
			phone: feed.phone,
		})
	}
	changed()
	// Kept as what the group runs, so turning the failed feed back on differs from it and restarts the group.
	group.streams = group.streams.filter(
		(stream) => feeds.get(feedName({ phone: feed.phone, stream }))?.state !== 'failed',
	)
	await group.runner.set(group.streams)
}

/**
 * The cap a set falls back to once `camera` arrives at `arriving`: the rate it holds (`pickRate`), unless that drops below its fps floor, where the next smaller of its own sizes at the rate asked (`nextStep`) instead, since a floor says the rate matters more (two lenses at 4K30 arrived at 17.5 fps on the Pixel 4 XL, 2.5 on the 5a, measured). Undefined to stay: nothing left to lower, or another feed of the set already restarted it this low.
 */
const slowerCap = (
	recovery: Recovery,
	{ phone, streams, camera, arriving }: { phone: string; streams: readonly Stream[]; camera: Chosen; arriving: number },
): Ceiling | undefined => {
	const steer = recovery.steer(phone)
	const before = recovery.ceilings.get(setKey(recovery, phone, streams))
	const rate = pickRate(steer.prefer, camera.rates, camera.fps, arriving)
	if (rate === undefined) return
	if (rate >= (steer.floors.fps ?? 0))
		return rate < (before?.fps ?? camera.fps) ? ceilingAt(recovery, phone, streams, rate) : undefined
	const step = nextStep({ ...camera, rates: [] }, steer, true)
	if (!step || (before && before.long <= step.long && before.fps <= step.fps)) return
	return { ...ceilingAt(recovery, phone, streams, step.fps), long: step.long, short: step.short }
}

/** Restarts a feed's group at a rate it holds (`pickRate`) once it has arrived short for `SHORTFALL_MS` (`watchShortfall`). */
const restartSlower = async (recovery: Recovery, feed: Feed, arriving: number) => {
	const { groups, chosen, capRetries, log, steer } = recovery
	const group = groups.get(groupKey(feed.phone, groupOf(feed.stream)))
	const camera = chosen.get(feedName(feed))
	if (!group || !camera) return
	const key = setKey(recovery, feed.phone, group.streams)
	if (
		recovery.relays.get(relayKey(recovery, feed.phone, group.streams)) === 'off' &&
		recovery.relay(feed.phone) === 'auto' &&
		afterDirectCollapse(steer(feed.phone).prefer) === 'relay' &&
		directCollapsed({
			asked: camera.fps,
			arriving,
			hot: severe(recovery.health(feed.phone)),
		})
	)
		return learnRelay(
			recovery,
			{ phone: feed.phone, streams: group.streams },
			'on',
			`${feed.stream} asked ${camera.fps} fps straight to the encoder but got ${arriving.toFixed(1)} for ${SHORTFALL_MS / 1000} s; back through the relay`,
		)
	const ceiling = slowerCap(recovery, { phone: feed.phone, streams: group.streams, camera, arriving })
	if (!ceiling) return
	learnFailure(recovery, key, ceiling)
	const size = ceiling.long < Math.max(camera.width, camera.height) ? `, ${ceiling.long}x${ceiling.short} at most` : ''
	log(
		`${feed.stream} asked ${camera.fps} fps but got ${arriving.toFixed(1)} for ${SHORTFALL_MS / 1000} s; restarting ${group.streams.join('+')} at ${ceiling.fps} fps${size}, trying higher again in ${Math.round((capRetries.get(key)?.wait ?? RETRY_MS) / 1000)} s`,
		{ phone: feed.phone },
	)
	await group.runner.set(group.streams)
}

/** Each tick: retries stalled feeds and learned caps, climbs a heat step back once cool, and lifts a cap learned hot once the phone reads thermal none. */
export const tick = (recovery: Recovery, enqueue: (what: string, run: () => Promise<void>) => Promise<void>) => {
	retryStalled(recovery, enqueue)
	retryCaps(recovery, enqueue)
	for (const { phone, streams, runner } of recovery.groups.values()) {
		const key = setKey(recovery, phone, streams)
		const ceiling = recovery.ceilings.get(key)
		const read = recovery.health(phone)
		const now = heat(read)
		const step = recovery.stepped.get(key)
		if (step && climbs(step, !read || severe(read), Date.now())) {
			climbOne(recovery.stepped, key)
			recovery.log(`below thermal serious for ${COOL_HOLD_MS / 1000} s; restarting ${streams.join('+')} one step up`, {
				phone,
			})
			void enqueue('climbing back after cooling', () => runner.set(streams))
		}
		// A cap or refusal learned hot lifts once the phone is cool (thermal none): lifting as soon as it reads a level cooler flapped, since shedding the load cools it a level within a minute (Pixel 5a and 7 Pro, severe -> moderate, measured).
		const refusal = recovery.refusedHot.get(key)
		if (refusal && read && now === 0) {
			recovery.refusedHot.delete(key)
			recovery.lifted.add(key)
			recovery.log(
				`cooled to thermal nominal (refused more at ${SHARED_THERMAL[refusal.thermal]}); restarting ${streams.join('+')} without its ${refusal.long}x${refusal.short} bound`,
				{ phone },
			)
			void enqueue('lifting a refusal after cooling', () => runner.set(streams))
			continue
		}
		if (!ceiling || !read || now > 0 || ceiling.thermal === 0) continue
		learn(recovery, key)
		recovery.stalled.delete(key)
		recovery.lifted.add(key)
		recovery.log(
			`cooled to thermal ${SHARED_THERMAL[now]} (capped at ${SHARED_THERMAL[ceiling.thermal]}); restarting ${streams.join('+')} without its ${ceiling.fps} fps cap`,
			{ phone },
		)
		void enqueue('lifting a cap after cooling', () => runner.set(streams))
	}
}

/** Watches `feeds` and restarts the groups of those that stall or fall short (`restartStalled`, `restartSlower`) through `enqueue`; `fps` caps a group's rate at what that set of streams learned to hold. Until `close`. */
export const recoverFeeds = ({
	rate,
	congested,
	enqueue,
	...rest
}: Omit<
	Recovery,
	| 'ceilings'
	| 'relays'
	| 'memory'
	| 'stalled'
	| 'lifted'
	| 'stepped'
	| 'retries'
	| 'capRetries'
	| 'confirmed'
	| 'asked'
	| 'refused'
	| 'refusedHot'
> & {
	rate: (name: string) => number | undefined
	congested: (name: string) => boolean
	enqueue: (what: string, run: () => Promise<void>) => Promise<void>
}) => {
	const learned = rest.remembered.load()
	const ceilings = new Map(Object.entries(learned.ceilings))
	const recovery: Recovery = {
		...rest,
		ceilings,
		relays: new Map(Object.entries(learned.relays)),
		memory: new Map(),
		stalled: new Set(),
		lifted: new Set(),
		stepped: new Map(),
		retries: new Map(),
		capRetries: new Map(),
		confirmed: new Set(ceilings.keys()),
		asked: new Map(),
		refused: new Map(
			Object.entries(learned.refused ?? {}).map(([key, { fps, long, short }]) => [
				key,
				{ fps: fps ?? Infinity, long: long ?? Infinity, short: short ?? Infinity },
			]),
		),
		refusedHot: new Map(),
	}
	/** Remembered caps already logged as applied: once each per session. */
	const told = new Set<string>()
	const stalls = watchStalls({
		feeds: recovery.feeds,
		rate,
		onStall: (feed) =>
			void enqueue('restarting a stalled feed', async () => {
				const { runner } = recovery.groups.get(groupKey(feed.phone, groupOf(feed.stream))) ?? {}
				// A link that froze 5 s twice had the camera restarted, then its feed failed as the phone's doing (measured).
				if ((await runner?.answers?.(ANSWER_MS)) ?? true) return restartStalled(recovery, feed)
				recovery.log(
					`${feed.stream} has had no frame for ${FEED_STALL_MS / 1000} s and its device doesn't answer: the link is down, not the camera, which is left running`,
					{ phone: feed.phone, level: 'warning' },
				)
			}),
	})
	const shortfalls = watchShortfall({
		feeds: recovery.feeds,
		rate,
		congested,
		onShortfall: (feed, arriving) =>
			void enqueue('slowing a feed that falls short', () => restartSlower(recovery, feed, arriving)),
	})
	const cooling = setInterval(() => tick(recovery, enqueue), SHORTFALL_MS)
	return {
		/** `options` with the relay path learned for `streams` running together on `phone`, where its relay is `auto`. */
		route: (phone: string, streams: readonly Stream[], options: StreamOptions): StreamOptions => {
			const key = relayKey(recovery, phone, streams, options.fps)
			const path = recovery.relays.get(key)
			if (!path || options.relay !== 'auto') return options
			if (!told.has(`relay ${key}`)) {
				told.add(`relay ${key}`)
				rest.log(
					`${streams.join('+')} relay=${path}: what ran best before (remembered in ${rest.remembered.where}; remove its entry to retry)`,
					{ phone },
				)
			}
			return { ...options, relay: path }
		},
		/** The relay paths learned for what `stream` runs with on `phone`, for its status. */
		learnedOf: (phone: string, stream: Stream) => {
			const streams = recovery.groups.get(groupKey(phone, groupOf(stream)))?.streams ?? []
			const path = recovery.relays.get(relayKey(recovery, phone, streams))
			return path ? [`relay ${path} (${TRADE[path]})`] : []
		},
		/** Whether `name`, failed by stalling and still wanted, waits for its retry (`retryStalled`) to bring it back. */
		returning: (name: string) =>
			recovery.retries.has(name) && [recovery.feeds.get(name)].some((status) => status && wanted(status)),
		/** The hardware couldn't run `streams` on `phone` as `chosen`: whether a step down was learned (`stepDownOverloaded`). */
		overloaded: (phone: string, streams: readonly Stream[], chosen: ReadonlyMap<Stream, Chosen>, why: string) =>
			offDirect(recovery, { phone, streams, chosen, why }) ||
			stepDownOverloaded(recovery, { phone, streams, chosen, why }),
		/** `phone`'s cameras went live: its camera-service readings start over, since a run's growth is its own. */
		ran: (phone: string) => recovery.memory.delete(phone),
		/** Takes a reading of `phone`'s camera service, kB: sustained growth in a set running together through the relay (`auto`, two or more streams, so the server's own pick is the relay) learns it to run straight to the encoder where `mayLearnDirect`. */
		heard: (phone: string, kb: number) => {
			const group = recovery.groups.get(groupKey(phone, 'camera'))
			const streams = group?.streams ?? []
			if (
				streams.length < 2 ||
				recovery.relay(phone) !== 'auto' ||
				recovery.relays.has(relayKey(recovery, phone, streams))
			)
				return
			const series = [...(recovery.memory.get(phone) ?? []), { kb, at: Date.now() }].slice(-MEMORY_SAMPLES)
			recovery.memory.set(phone, series)
			if (!growsThroughRelay(series)) return
			const routes = streams.map((stream) => recovery.chosen.get(feedName({ phone, stream })))
			if (!mayLearnDirect(recovery.steer(phone).prefer, routes)) return
			recovery.memory.delete(phone)
			void enqueue('taking a set off the relay', () =>
				learnRelay(
					recovery,
					{ phone, streams },
					'off',
					`its camera service grew ${Math.round(slope(series))} kB/s through the relay; straight to the encoder, where none of its streams needs a turn`,
				),
			)
		},
		/** `options`, capped at the rate and size `streams` running together on `phone` were learned to hold, and at `hold` from now, a heat step climbed back like a stall's once the phone cools (`stepTo`). */
		cap: (phone: string, streams: readonly Stream[], options: StreamOptions, hold?: Cap): StreamOptions =>
			capOptions(recovery, told, { phone, streams, options, hold }),
		close: () => {
			clearInterval(cooling)
			stalls.close()
			shortfalls.close()
		},
	}
}
