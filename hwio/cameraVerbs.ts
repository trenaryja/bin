import { type controlMemory, parseSettings } from './controls'
import { type Feed, feedName, feedSpec, groupOf, type IsPhone, type Orient, type Stream } from './core'
import type { DeviceGroup } from './driver'
import { settled } from './reconcile'
import { groupKey } from './recover'
import type { FeedStatus, SessionStatus } from './status'

/** The verbs that change a session's cameras while they stream. */
export const cameraVerbs = ({
	feeds,
	groups,
	listeners,
	orients,
	settings,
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
})
