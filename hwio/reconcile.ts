import { messageOf } from '@trenaryja/config'
import * as R from 'remeda'
import { type Feed, feedName, type Group, groupOf, startsAfter, type Stream } from './core'
import type { DeviceGroup } from './driver'
import type { Log } from './log'
import { SETTLE_MS } from './queue'
import { groupKey, wantedFeeds } from './recover'
import type { FeedStatus } from './status'

/** Resolves once none of `names` is still starting, or after `SETTLE_MS`; `listeners` hears every status change. */
export const settled = (feeds: ReadonlyMap<string, FeedStatus>, listeners: Set<() => void>, names: string[]) =>
	new Promise<void>((done) => {
		const finish = () => {
			listeners.delete(check)
			clearTimeout(timer)
			done()
		}
		const check = () => {
			if (names.every((name) => feeds.get(name)?.state !== 'starting')) finish()
		}
		const timer = setTimeout(finish, SETTLE_MS)
		listeners.add(check)
		check()
	})

/** Resolves once the group `group` starts after on `phone` (`startsAfter`) stopped starting, or after `SETTLE_MS`; `restarting`, that group's restart in the same reconcile, is waited out first, so its feeds read as starting. */
const startTurn = async (
	{ feeds, listeners }: { feeds: ReadonlyMap<string, FeedStatus>; listeners: Set<() => void> },
	{ phone, group }: { phone: string; group: Group },
	restarting: Promise<void> | undefined,
) => {
	await restarting
	const first = startsAfter(group)
	const names = feeds
		.values()
		.filter(({ feed }) => feed.phone === phone && groupOf(feed.stream) === first)
		.map(({ feed }) => feedName(feed))
		.toArray()
	return settled(feeds, listeners, names)
}

/** Each (phone, group) whose wanted streams in `on` differ from those it runs per `groups`, with the streams it should run. */
const restartPlan = (
	on: Feed[],
	groups: ReadonlyMap<string, { phone: string; group: Group; streams: readonly Stream[] }>,
) => {
	const targets = new Map<string, { phone: string; group: Group }>(
		groups.entries().map(([key, { phone, group }]) => [key, { phone, group }]),
	)
	for (const { phone, stream } of on) targets.set(groupKey(phone, groupOf(stream)), { phone, group: groupOf(stream) })
	return targets
		.entries()
		.map(([key, { phone, group }]): { key: string; phone: string; group: Group; streams: Stream[] } => ({
			key,
			phone,
			group,
			// Sorted, so the same set never restarts for being named in another order.
			streams: R.unique(
				on.filter((feed) => feed.phone === phone && groupOf(feed.stream) === group).map(({ stream }) => stream),
			).toSorted(),
		}))
		.filter(({ key, streams }) => !R.isDeepEqual(groups.get(key)?.streams, streams))
		.toArray()
}

/** Restarts each group whose wanted streams changed (`restartPlan`); a group that starts after another (`startsAfter`) waits for it off the queue, so it launches counting what that one chose and other changes proceed meanwhile. Resolves once every last run stopped, and every group stopping or starting first. */
export const reconciler =
	({
		feeds,
		groups,
		listeners,
		runnerFor,
		log,
	}: {
		log: Log
		feeds: ReadonlyMap<string, FeedStatus>
		groups: Map<string, { phone: string; group: Group; runner: Pick<DeviceGroup, 'set'>; streams: readonly Stream[] }>
		listeners: Set<() => void>
		runnerFor: (phone: string, group: Group) => Pick<DeviceGroup, 'set'>
	}) =>
	async () => {
		const restart = async ({ key, phone, group, streams }: ReturnType<typeof restartPlan>[number]) => {
			const runner = groups.get(key)?.runner ?? runnerFor(phone, group)
			groups.set(key, { phone, group, runner, streams })
			await runner.set(streams)
		}
		const plan = restartPlan(wantedFeeds(feeds), groups)
		const leading = new Map(
			plan.filter(({ group }) => startsAfter(group) === undefined).map((entry) => [entry.key, restart(entry)]),
		)
		const following = plan
			.filter(({ group }) => startsAfter(group) !== undefined)
			.map(async (entry) => {
				const first = startsAfter(entry.group)
				const restarting = first && leading.get(groupKey(entry.phone, first))
				if (entry.streams.length === 0) return restart(entry)
				// Replanned once its turn comes: what was asked since (turned off, started by a later change) is not started twice.
				void startTurn({ feeds, listeners }, entry, restarting)
					.then(async () => {
						const due = restartPlan(wantedFeeds(feeds), groups).find(({ key }) => key === entry.key)
						if (due && due.streams.length > 0) await restart(due)
					})
					.catch((error: unknown) => log(messageOf(error)))
			})
		await Promise.all([...leading.values(), ...following])
	}
