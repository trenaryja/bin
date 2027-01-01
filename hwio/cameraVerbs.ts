import { type controlMemory, parseSettings } from './controls'
import { type Feed, feedName, feedSpec, groupOf, type IsPhone, type Orient, type PhotoArgs, type Stream } from './core'
import type { DeviceGroup } from './driver'
import type { Log } from './log'
import type { readVerbs } from './reading'
import { settled } from './reconcile'
import { groupKey } from './recover'
import type { FeedState, FeedStatus, SessionStatus } from './status'

/** The verbs that change a session's cameras while they stream. */
export const cameraVerbs = ({
	feeds,
	groups,
	listeners,
	orients,
	settings,
	photos,
	readWhile,
	isPhone,
	enqueue,
	changed,
	reconcile,
	status,
}: {
	feeds: ReadonlyMap<string, FeedStatus>
	groups: ReadonlyMap<string, { runner: DeviceGroup; streams: readonly Stream[] }>
	listeners: Set<() => void>
	orients: Map<string, Orient>
	settings: ReturnType<typeof controlMemory>
	/** The feeds a photo is being taken of, one entry for each asked. */
	photos: Set<Feed>
	readWhile: ReturnType<typeof readVerbs>['readWhile']
	isPhone: IsPhone
	enqueue: (what: string, run: () => Promise<void>) => Promise<void>
	changed: () => void
	reconcile: () => Promise<void>
	status: () => SessionStatus
}) => ({
	/** Points `phone`'s cameras another way (`ORIENTS`); restarts them if streaming (~1.5 s), the mic untouched. */
	orient: async (phone: string, orient: Orient) => {
		if (!isPhone(phone)) throw new Error("hwio orient turns a phone's cameras: a computer's come as they are")
		const cameras = groups.get(groupKey(phone, 'camera'))
		await enqueue('turning a phone', async () => {
			orients.set(phone, orient)
			changed()
			// Running: restarted the new way round. Failed: retried, since the old way may have been what failed.
			if (cameras && cameras.streams.length > 0) await cameras.runner.set(cameras.streams)
			else await reconcile()
		})
		await settled(
			feeds,
			listeners,
			(cameras?.streams ?? []).map((stream) => feedName({ phone, stream })),
		)
		return status()
	},
	/** Sets `feed`'s camera (`CONTROLS`), numbers eased over `ms`; kept across restarts, and every lens stream of that camera follows. */
	adjust: (feed: Feed, words: readonly string[], ms: number) => {
		if (groupOf(feed.stream) !== 'camera')
			throw new Error(`${feedSpec(feed)} has no camera settings: \`hwio set\` takes a camera or lens feed`)
		if (!feeds.has(feedName(feed))) throw new Error(`${feedSpec(feed)} isn't in this session — \`hwio on\` it first`)
		const line = settings.ask(feed.phone, feed.stream, parseSettings(words), ms)
		if (words.length > 0) groups.get(groupKey(feed.phone, 'camera'))?.runner.control(line)
		changed()
		return status()
	},
	/** One full-sensor photo from `feed`'s lens, which streams on, held as by a reader until the photo is over; one still starting is waited for. */
	photo: async ({ phone, stream }: Feed, asked: Omit<PhotoArgs, 'stream'> & { log: Log; signal: AbortSignal }) => {
		const feed = { phone, stream }
		const assertState = (...taken: FeedState[]) => {
			const { state = 'off', error } = feeds.get(feedName(feed)) ?? {}
			if (groupOf(stream) !== 'camera' || !taken.includes(state))
				throw new Error(
					`no photo from ${feedSpec(feed)}: it is ${state} here${error ? ` (${error})` : ''}, and a photo comes from a camera or lens that streams`,
				)
		}
		// Before it is read, which would start a lens that is off.
		assertState('starting', 'live')
		return readWhile(feed, async () => {
			await settled(feeds, listeners, [feedName(feed)])
			assertState('live')
			const take = groups.get(groupKey(phone, groupOf(stream)))?.runner.photo
			if (!take)
				throw new Error(
					`no photo from ${feedSpec(feed)}: a computer's camera gives none, \`hwio snap ${feedSpec(feed)}\` a frame of its video`,
				)
			photos.add(feed)
			return take({ ...asked, stream }).finally(() => photos.delete(feed))
		})
	},
})
