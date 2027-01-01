import * as R from 'remeda'
import { cameraVerbs } from './cameraVerbs'
import { severe } from './caps'
import { frameMs, type Latency } from './clock'
import type { DeviceReadings } from './computed'
import { controlMemory, type Refusal } from './controls'
import {
	AUTO,
	type Feed,
	feedName,
	type Group,
	groupOf,
	type Held,
	isAudio,
	MIC,
	type Orient,
	SCREEN,
	type Stream,
	type StreamOptions,
} from './core'
import type { Devices } from './devices'
import type { Chosen, DeviceGroup, GroupState } from './driver'
import { type Due, encoderSeam } from './encoderSeam'
import { failover } from './failover'
import { applyGroupState } from './groupState'
import type { HeldRules } from './heldRules'
import type { Log } from './log'
import { serialQueue } from './queue'
import { feedReading, readVerbs } from './reading'
import { reconciler, settled } from './reconcile'
import { clearFailure, groupKey, markFeed, recoverFeeds, wanted } from './recover'
import { type Remembered, rememberedFile } from './remembered'
import { type FeedStatus, type PhoneHealth, type SessionStatus, startAgain } from './status'
import { floorWarner, missesWhileLive } from './steer'
import { COOL_HOLD_MS, screenCap } from './thermal'

import { watchHealth } from './watch'
import { ANSWER_MS } from './watchFeeds'

/** What each feed's camera holds below its phone's floors (`missesWhileLive`), by phone and stream. */
const floorMisser =
	(
		feeds: ReadonlyMap<string, FeedStatus>,
		chosen: ReadonlyMap<string, Chosen>,
		options: (phone: string) => StreamOptions,
	) =>
	(phone: string, stream: Stream) => {
		const name = feedName({ phone, stream })
		return missesWhileLive(feeds.get(name)?.state === 'live', chosen.get(name), options(phone).steer.floors)
	}

const streamingPhones = (groups: Iterable<{ phone: string; streams: readonly Stream[] }>) =>
	new Set([...groups].filter(({ streams }) => streams.length > 0).map(({ phone }) => phone))

/** A session's status: every feed (a picture's with its arriving rate) with its latency, streaming phones' health, each phone's orientation. */
const sessionStatus = ({
	feeds,
	rate,
	latency,
	health,
	streaming,
	orient,
	settings,
	below,
	learned,
}: {
	feeds: ReadonlyMap<string, FeedStatus>
	rate: (name: string) => number | undefined
	latency: (name: string) => Latency | undefined
	health: Iterable<[string, PhoneHealth]>
	streaming: Set<string>
	orient: { of: (phone: string) => Orient; changed: Iterable<string> }
	settings: (feed: Feed) => Record<string, string>
	below: (feed: Feed) => string[]
	learned: (feed: Feed) => string[]
}): SessionStatus => ({
	feeds: Array.from(feeds.values(), (status) => {
		const lag = latency(feedName(status.feed))
		if (isAudio(status.feed.stream)) return { ...status, ...(lag && { latency: lag }) }
		const set = settings(status.feed)
		const misses = below(status.feed)
		const kept = learned(status.feed)
		return {
			...status,
			arriving: rate(feedName(status.feed)),
			...(lag && { latency: lag }),
			...(!R.isEmpty(set) && { settings: set }),
			...(misses.length > 0 && { below: misses }),
			...(kept.length > 0 && { learned: kept }),
		}
	}),
	phones: R.pick(Object.fromEntries(health), [...streaming]),
	orient: Object.fromEntries(
		R.unique([...feeds.values().map(({ feed }) => feed.phone), ...orient.changed]).map((phone) => [
			phone,
			orient.of(phone),
		]),
	),
})

/** A feed's latency, only while read, like the arriving rate: a feed no one reads has no frames to time. */
const readLatency =
	(rate: (name: string) => number | undefined, latencies: { of: (name: string, now: number) => Latency | undefined }) =>
	(name: string) => (rate(name) === undefined ? undefined : latencies.of(name, performance.now()))

/** What a session's status says of a feed's camera: the settings it holds, those below its phone's floors, those recovery learned. */
const feedNotes = (
	settings: ReturnType<typeof controlMemory>,
	missesOf: ReturnType<typeof floorMisser>,
	recovery: ReturnType<typeof recoveryFor>,
) => ({
	settings: ({ phone, stream }: Feed) => (groupOf(stream) === 'camera' ? settings.of(phone, stream) : {}),
	below: ({ phone, stream }: Feed) => missesOf(phone, stream),
	learned: ({ phone, stream }: Feed) => recovery.learnedOf(phone, stream),
})

/** Recovery for a session's feeds: steered by its phones' `options`, and told each reading of their camera services (`health`). */
const recoveryFor = ({
	options,
	health,
	...rest
}: Omit<Parameters<typeof recoverFeeds>[0], 'health' | 'steer' | 'relay' | 'dynamicRange'> & {
	options: (phone: string) => StreamOptions
	health: ReturnType<typeof watchHealth>
}) => {
	const recovery = recoverFeeds({
		...rest,
		health: health.of,
		steer: (phone) => options(phone).steer,
		relay: (phone) => options(phone).relay,
		dynamicRange: (phone) => options(phone).dynamicRange,
	})
	health.memory((phone, { cameraKb }) => recovery.heard(phone, cameraKb))
	return recovery
}

/** A group's server options at each start: its phone's, turned (`orientOf`) and steered by recovery, with the encoders the phone's other groups hold; a screen starting beside them at thermal severe is held to them (`screenCap`). */
const groupOptions =
	({
		recovery,
		options,
		orientOf,
		held,
		health,
		log,
	}: {
		recovery: ReturnType<typeof recoveryFor>
		options: (phone: string) => StreamOptions
		orientOf: (phone: string) => Orient
		held: (phone: string, group: Group) => Held[]
		health: Pick<ReturnType<typeof watchHealth>, 'of'>
		log: Log
	}) =>
	(phone: string, group: Group) =>
	(running: readonly Stream[]): StreamOptions => {
		const beside = held(phone, group)
		const hold = group === SCREEN ? screenCap(beside, severe(health.of(phone)), options(phone).steer) : undefined
		const steered = recovery.cap(phone, running, { ...options(phone), orient: orientOf(phone) }, hold)
		if (hold)
			log(
				`${SCREEN} starts at thermal ${health.of(phone)?.thermal} beside ${beside.map(({ stream }) => stream).join('+')}; held to at most ${steered.fps} fps, ${Math.max(steered.width, steered.height)}x${Math.min(steered.width, steered.height)}, back up once below serious for ${COOL_HOLD_MS / 1000} s`,
				{ phone },
			)
		return { ...recovery.route(phone, running, steered), held: beside }
	}

/** Restarts `phone`'s `group` behind every queued change, if it is still due once its turn comes (`due`, what `encoderSeam` calls): its refused streams that come `back`, through `reconcile`; a `stepUp`, on the streams it runs. */
const stepUp =
	({
		feeds,
		groups,
		enqueue,
		reconcile,
		changed,
		log,
	}: {
		feeds: Map<string, FeedStatus>
		groups: ReadonlyMap<string, { runner: DeviceGroup; streams: readonly Stream[] }>
		enqueue: (what: string, run: () => Promise<void>) => Promise<void>
		reconcile: () => Promise<void>
		changed: () => void
		log: Log
	}) =>
	(phone: string, group: Group, due: () => Due) => {
		void enqueue('stepping a feed back up', async () => {
			const restarting = due()
			if (!restarting) return
			if ('back' in restarting) {
				const why = 'starting again: what it was refused beside is off'
				return startAgain({ feeds, log, changed }, { phone, streams: restarting.back }, why, reconcile)
			}
			const stepping = groups.get(groupKey(phone, group))
			if (stepping && stepping.streams.length > 0) await stepping.runner.set(stepping.streams)
		})
	}

/** The session's encoder seam (`encoderSeam`): a group's ceiling is its phone's options under what recovery learned for its streams, a stall's retry brings its feed back, and restarts queue as `stepUp`. */
const sessionSeam = ({
	recovery,
	options,
	...rest
}: Parameters<typeof stepUp>[0] & {
	recovery: ReturnType<typeof recoveryFor>
	options: (phone: string) => StreamOptions
}) =>
	encoderSeam(
		{
			feeds: rest.feeds,
			ceiling: (phone, group) =>
				recovery.cap(phone, rest.groups.get(groupKey(phone, group))?.streams ?? [], options(phone)),
			returns: (feed) => recovery.returning(feedName(feed)),
		},
		stepUp(rest),
	)

/** What a phone's group's state change does to the session: feeds and `chosen` follow it, floors are warned of, and a live group gets recovery, health and its remembered settings. */
const groupUpdater =
	({
		feeds,
		groups,
		chosen,
		settings,
		warnFloors,
		health,
		recovery,
		changed,
	}: {
		feeds: ReadonlyMap<string, FeedStatus>
		groups: ReadonlyMap<string, { runner: DeviceGroup; streams: Stream[] | readonly Stream[] }>
		chosen: Map<string, Chosen>
		settings: ReturnType<typeof controlMemory>
		warnFloors: (phone: string, streams: readonly Stream[]) => void
		health: ReturnType<typeof watchHealth>
		recovery: ReturnType<typeof recoveryFor>
		changed: () => void
	}) =>
	(phone: string, streams: readonly Stream[], state: GroupState) => {
		applyGroupState({ feeds: feeds.values(), chosen }, phone, streams, state)
		if (state.state === 'live') warnFloors(phone, streams)
		// Streams that failed for good leave what the group runs, so turning one back on differs from it and starts it afresh.
		const group = groups.get(groupKey(phone, groupOf(streams[0] ?? MIC)))
		if (state.state === 'failed' && group) group.streams = group.streams.filter((stream) => !streams.includes(stream))
		changed()
		if (state.state !== 'live') return

		health.live(phone)
		if (groupOf(streams[0] ?? MIC) !== 'camera') return
		recovery.ran(phone)
		for (const line of settings.replay(phone, streams)) void group?.runner.control(line)
	}

/** What takes up a device's options and camera settings that change while it streams (a rule starting or ending): `starts` notes what each group starts with, `refresh` sets its cameras as the rules now hold them and restarts the pictures that started under other options. Steering and sync take hold as they are, and sound keeps going. */
const optionTaker = ({
	feeds,
	groups,
	options,
	settings,
	enqueue,
	changed,
}: {
	feeds: ReadonlyMap<string, FeedStatus>
	groups: ReadonlyMap<string, { phone: string; group: Group; runner: DeviceGroup; streams: readonly Stream[] }>
	settings: ReturnType<typeof controlMemory>
	options: (phone: string) => StreamOptions
	enqueue: (what: string, run: () => Promise<void>) => Promise<void>
	changed: () => void
}) => {
	const serverSide = (phone: string) => R.omit(options(phone), ['steer', 'sync'])
	const started = new Map<string, ReturnType<typeof serverSide>>()
	/** Whether a group shows pictures that started under options that have changed since. */
	const isStale = ({ phone, group, streams }: { phone: string; group: Group; streams: readonly Stream[] }) =>
		streams.some((stream) => !isAudio(stream)) && !R.isDeepEqual(started.get(groupKey(phone, group)), serverSide(phone))
	return {
		starts: (phone: string, group: Group) => started.set(groupKey(phone, group), serverSide(phone)),
		/** Forgets what `phone`'s cameras refused of `stream`, and sets it as that leaves it. */
		refused: (phone: string, stream: Stream, refusal: Refusal) => {
			const cameras = groups.get(groupKey(phone, 'camera'))
			for (const line of settings.forget(phone, stream, refusal)) void cameras?.runner.control(line)
			changed()
		},
		refresh: (device: string) => {
			const followed = () => {
				const cameras = groups.get(groupKey(device, 'camera'))
				// Cameras about to restart, or starting, are set once live (`replay`): the ones running may refuse what the next take, as background blur at 4K.
				if (cameras && isStale(cameras)) return
				const live = (cameras?.streams ?? []).filter(
					(stream) => feeds.get(feedName({ phone: device, stream }))?.state === 'live',
				)
				for (const line of settings.follow(device, live)) void cameras?.runner.control(line)
			}
			followed()
			void enqueue('taking up changed options', async () => {
				changed()
				followed()
				const stale = groups
					.values()
					.filter((running) => running.phone === device && isStale(running))
					.toArray()
				await Promise.all(stale.map(({ runner, streams }) => runner.set(streams)))
				// A device may keep its cameras running under the changed options, as a computer does for `orient`.
				followed()
			})
		},
	}
}

/** `reading` with the feeds a photo is being taken of (`photos`), whose phones' feeds have no rate in its `links` meanwhile: one the photo pauses or slows is no stall or shortfall, and a restart for it would end the photo. */
const besidePhotos = <T extends { links: { rate: (name: string) => number | undefined } }>(
	reading: T,
	feeds: ReadonlyMap<string, FeedStatus>,
) => {
	const photos = new Set<Feed>()
	const { rate } = reading.links
	const beside = (name: string) => photos.values().some(({ phone }) => phone === feeds.get(name)?.feed.phone)
	return {
		...reading,
		photos,
		links: { ...reading.links, rate: (name: string) => (beside(name) ? undefined : rate(name)) },
	}
}

/** A live set of feeds, each streaming while it is on or read, toggled at any time while the rest keep going: each device's group restarts only when its own streams change. `options` gives a device's server options at each start of its server. */
export const startSession = ({
	devices: { driverOf, isPhone },
	options,
	chains = new Map(),
	lingerMs = 0,
	answerMs = ANSWER_MS,
	remembered = rememberedFile(),
	readings,
	rules,
	log,
}: {
	devices: Pick<Devices, 'driverOf' | 'isPhone'>
	options: (phone: string) => StreamOptions
	/** Each feed's backups by feed name (`failoverChains`): none, no failover. */
	chains?: ReadonlyMap<string, readonly Feed[]>
	/** How long a feed outlives its last reader (`--linger`). */
	lingerMs?: number
	/** How long `adjust` waits for a camera's answer before its status says none came (`unansweredMs`); a slow link may need longer. */
	answerMs?: number
	/** Where phones' learned caps and relay paths persist: none, the user's cache. */
	remembered?: Remembered
	/** The hub the session's `sensors` feeds are read through, listed in its status, and its streaming phones' health and the readings its feeds carry are read through; none, and no health is read (a `snap`). */
	readings?: Pick<DeviceReadings, 'read' | 'reading' | 'whenMs'>
	/** The rules the session holds (`heldRules`): judged for each device with a feed; `options` gives a device's with those that hold. */
	rules?: Pick<HeldRules, 'controls' | 'follow' | 'standing'>
	log: Log
}) => {
	const feeds = new Map<string, FeedStatus>()
	/** The feeds someone turned on or off: listed even while off. Any other goes once nothing wants it. */
	const named = new Set<string>()
	const groups = new Map<string, { phone: string; group: Group; runner: DeviceGroup; streams: readonly Stream[] }>()
	const chosen = new Map<string, Chosen>()
	/** Each phone's orientation where `orient` changed it from its `options`. */
	const orients = new Map<string, Orient>()
	const orientOf = (phone: string) => orients.get(phone) ?? options(phone).orient
	const settings = controlMemory(rules?.controls)
	const listeners = new Set<() => void>()
	const changed = () => {
		for (const listener of listeners) listener()
	}
	const { enqueue, idle } = serialQueue(log)
	const reading = feedReading({
		feeds,
		groups,
		syncOf: (phone) => options(phone).sync,
		frameMs: frameMs(AUTO.fps),
		log,
	})
	const { hub, latencies, links, photos, ...timing } = besidePhotos(reading, feeds)
	const phones = () => streamingPhones(groups.values())
	const health = watchHealth({ read: readings?.read, isPhone, streaming: phones, log, changed })
	listeners.add(health.follow)
	const recovery = recoveryFor({ feeds, groups, chosen, ...links, options, health, enqueue, log, changed, remembered })

	const seam = sessionSeam({ feeds, groups, enqueue, reconcile: () => reconcile(), changed, log, recovery, options })
	listeners.add(seam.check)
	const serverOptions = groupOptions({ recovery, options, orientOf, held: seam.starting, health, log })
	const missesOf = floorMisser(feeds, chosen, options)
	const warnFloors = floorWarner(log, missesOf)
	const update = groupUpdater({ feeds, groups, chosen, settings, warnFloors, health, recovery, changed })

	const taking = optionTaker({ feeds, groups, settings, options, enqueue, changed })
	const restartGroups = reconciler({
		feeds,
		groups,
		listeners,
		log,
		runnerFor: (phone, group) =>
			driverOf(phone).group({
				phone,
				owned: () => Array.from(groups.values(), (held) => held.runner.id),
				options: (running) => {
					taking.starts(phone, group)
					return serverOptions(phone, group)(running)
				},
				log: (line, fields) => log(line, { phone, ...(group !== 'camera' && { stream: group }), ...fields }),
				onState: (running, state) => update(phone, running, state),
				onRefused: (stream, refusal) => taking.refused(phone, stream, refusal),
				onOverloaded: (running, ran, why) => recovery.overloaded(phone, running, ran, why),
			}),
	})

	/** Brings what streams in line with what is wanted, and the list with what is left. */
	const reconcile = async () => {
		changed()
		await restartGroups()
		for (const [name, status] of feeds) if (!named.has(name) && !wanted(status)) feeds.delete(name)
		changed()
	}
	const { check, follow } = failover({ feeds, chains, tap: hub.tap, enqueue, reconcile, log })
	listeners.add(check)

	const status = () => ({
		...sessionStatus({
			feeds,
			rate: hub.rate,
			latency: readLatency(hub.rate, latencies),
			health: health.read(),
			streaming: phones(),
			orient: { of: orientOf, changed: orients.keys() },
			...feedNotes(settings, missesOf, recovery),
		}),
		...(readings && { sensors: readings.reading() }),
		...(rules && { rules: rules.standing() }),
	})
	if (rules)
		listeners.add(() => rules.follow(R.unique(Array.from(feeds.values(), ({ feed }) => feed.phone)), taking.refresh))
	const shared = { feeds, isPhone, enqueue, reconcile }
	const { forget, readWhile, ...readers } = readVerbs({ ...shared, ...timing, readings, log, follow, chains, lingerMs })
	return {
		/** Turns `targets` on or off (`toggle` flips each); off with none named turns every feed off. One turned on that failed starts again. Resolves once each feed turned on is live or failing, or after `SETTLE_MS`. */
		set: async (targets: Feed[], to: boolean | 'toggle') => {
			const turned = targets.length > 0 || to !== false ? targets : Array.from(feeds.values(), ({ feed }) => feed)
			await enqueue('turning feeds on or off', async () => {
				for (const feed of turned) {
					named.add(feedName(feed))
					markFeed(feeds, feed, (entry) => {
						entry.on = to === 'toggle' ? !entry.on : to
						if (entry.on && entry.state === 'failed') clearFailure(entry)
					})
				}
				await reconcile()
			})
			await settled(feeds, listeners, turned.map(feedName))
			return status()
		},
		...readers,
		...cameraVerbs({ ...shared, groups, listeners, orients, settings, photos, answerMs, readWhile, changed, status }),
		status,
		watch: (listener: () => void) => {
			listeners.add(listener)
			return () => listeners.delete(listener)
		},
		close: async () => {
			// Stopped on purpose: no feed is wanted, so none fails over or steps up.
			seam.close()
			forget()
			for (const feed of feeds.values()) {
				feed.on = false
				delete feed.readers
				delete feed.standby
			}
			health.close()
			recovery.close()
			await idle()
			hub.close()
			await Promise.all(groups.values().map(({ runner }) => runner.close()))
		},
	}
}
export type Session = ReturnType<typeof startSession>
