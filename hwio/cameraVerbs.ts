import { type controlMemory, parseSettings } from './controls'
import { type Feed, feedName, feedSpec, groupOf, type IsPhone, type Orient, type PhotoArgs, type Stream } from './core'
import { type DeviceGroup, pause } from './driver'
import type { Log } from './log'
import type { readVerbs } from './reading'
import { settled } from './reconcile'
import { groupKey } from './recover'
import { type AdjustedStatus, type FeedState, type FeedStatus, isBusy, type SessionStatus } from './status'

/** Resolves once `over` holds, judged at each change `listeners` hears, or `signal` aborts. */
const until = (listeners: Set<() => void>, over: () => boolean, signal: AbortSignal) =>
	new Promise<void>((done) => {
		const check = () => {
			if (!signal.aborted && !over()) return
			listeners.delete(check)
			signal.removeEventListener('abort', check)
			done()
		}
		listeners.add(check)
		signal.addEventListener('abort', check)
		check()
	})

/** Whether `answer` comes within `ms`. */
const comesWithin = async (answer: Promise<unknown>, ms: number) => {
	const came = new AbortController()
	void answer.then(() => came.abort())
	await pause(ms, came.signal)
	return came.signal.aborted
}

/** The verbs that change a session's cameras while they stream. */
export const cameraVerbs = ({
	feeds,
	groups,
	listeners,
	orients,
	settings,
	photos,
	answerMs,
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
	/** How long `adjust` waits for the camera's answer. */
	answerMs: number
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
	/** Sets `feed`'s camera (`CONTROLS`), numbers eased over `ms`; kept across restarts, and every lens stream of that camera follows. The status is as the camera's answer left it, or says none came within `answerMs`; a line the phone refuses whole is undone whenever that is heard, and `refused` says why if it was in time. */
	adjust: async (feed: Feed, words: readonly string[], ms: number): Promise<AdjustedStatus> => {
		if (groupOf(feed.stream) !== 'camera')
			throw new Error(`${feedSpec(feed)} has no camera settings: \`hwio set\` takes a camera or lens feed`)
		if (!feeds.has(feedName(feed))) throw new Error(`${feedSpec(feed)} isn't in this session — \`hwio on\` it first`)
		const { line, undo } = settings.ask(feed.phone, feed.stream, parseSettings(words), ms)
		const runner = groups.get(groupKey(feed.phone, 'camera'))?.runner
		const answer = words.length > 0 && runner?.control(line)
		changed()
		if (!answer) return status()
		const taken = answer.then((refused) => {
			if (refused === undefined) return {}
			undo()
			changed()
			return { refused }
		})
		const outcome = (await comesWithin(taken, answerMs)) ? await taken : { unansweredMs: answerMs }
		return { ...status(), ...outcome }
	},
	/** One full-sensor photo from `feed`'s lens, which streams on, held as by a reader until the photo is over; one still starting is waited for, and so, for twice `patienceMs` at most, is one whose camera another app has. */
	photo: async ({ phone, stream }: Feed, asked: Omit<PhotoArgs, 'stream'> & { log: Log; signal: AbortSignal }) => {
		const feed = { phone, stream }
		const isWaiting = () => isBusy(feeds.get(feedName(feed)))
		const assertState = (...taken: FeedState[]) => {
			const { state = 'off', error } = feeds.get(feedName(feed)) ?? {}
			if (groupOf(stream) !== 'camera' || !taken.includes(state))
				throw new Error(
					`no photo from ${feedSpec(feed)}: it is ${state} here${error ? ` (${error})` : ''}, and a photo comes from a camera or lens that streams`,
				)
		}
		// Before it is read, which would start a lens that is off.
		if (!isWaiting()) assertState('starting', 'live')
		const startMs = performance.now()
		const over = AbortSignal.any([asked.signal, AbortSignal.timeout(2 * asked.patienceMs)])
		return readWhile(feed, async () => {
			await settled(feeds, listeners, [feedName(feed)])
			while (isWaiting() && !over.aborted) {
				await until(listeners, () => !isWaiting(), over)
				await settled(feeds, listeners, [feedName(feed)])
			}
			assertState('live')
			const take = groups.get(groupKey(phone, groupOf(stream)))?.runner.photo
			if (!take)
				throw new Error(
					`no photo from ${feedSpec(feed)}: a computer's camera gives none, \`hwio snap ${feedSpec(feed)}\` a frame of its video`,
				)
			photos.add(feed)
			// Half of the time left, as it was half of the whole.
			const patienceMs = Math.max(0, Math.round(asked.patienceMs - (performance.now() - startMs) / 2))
			return take({ ...asked, stream, patienceMs }).finally(() => photos.delete(feed))
		})
	},
})
