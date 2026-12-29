import * as R from 'remeda'
import { type Feed, feedName, feedSpec, isAudio } from './core'
import type { FeedHub, Tap } from './hub'
import type { Log } from './log'
import { markFeed, wanted } from './recover'
import type { FeedStatus } from './status'

/** What the feeds with backups need: `shows` maps a feed to the backup its readers get, `standby` lists the backups to keep streaming. */
export type FailoverPlan = { shows: Map<string, Feed>; standby: Feed[] }

/**
 * Decides, from each feed's state and its declared backups (`chains`, by feed name), what every feed's readers get.
 * - A wanted feed that is not live shows its first live backup; with none live, nothing.
 * - Backups are held streaming only for a feed that is retrying or failed, up to and including its first live backup, which stays held while it is shown: one still starting at launch is not dead.
 * - A failed backup is skipped, and a backup's own chain is never followed, so config refuses one.
 */
export const failoverPlan = (
	feeds: ReadonlyMap<string, Pick<FeedStatus, 'on' | 'readers' | 'standby' | 'state'>>,
	chains: ReadonlyMap<string, readonly Feed[]>,
): FailoverPlan => {
	const shows = new Map<string, Feed>()
	const standby = new Map<string, Feed>()
	for (const [name, backups] of chains) {
		const status = feeds.get(name)
		if (!status || !wanted(status) || status.state === 'live' || status.state === 'off') continue
		const dead = status.state === 'retrying' || status.state === 'failed'
		for (const backup of backups) {
			if (isAudio(backup.stream)) continue
			const state = feeds.get(feedName(backup))?.state
			if (state === 'live') {
				shows.set(name, backup)
				if (dead) standby.set(feedName(backup), backup)
				break
			}
			if (dead && state !== 'failed') standby.set(feedName(backup), backup)
		}
	}
	return { shows, standby: standby.values().toArray() }
}

/** Holds the backups a plan's `standby` asks for streaming, queued, and lets go of those no longer asked for. */
const holdBackups = ({ feeds, enqueue, reconcile }: Pick<Failover, 'feeds' | 'enqueue' | 'reconcile'>) => {
	const held = new Map<string, Feed>()
	return (standby: readonly Feed[]) =>
		enqueue('holding failover backups', async () => {
			const asked = new Map(standby.map((feed) => [feedName(feed), feed]))
			for (const [name, feed] of held)
				if (!asked.has(name)) {
					markFeed(feeds, feed, (status) => void delete status.standby)
					held.delete(name)
				}
			for (const [name, feed] of asked)
				if (!held.has(name)) {
					held.set(name, feed)
					markFeed(feeds, feed, (status) => void (status.standby = 1))
				}
			await reconcile()
		})
}

type Failover = {
	feeds: Map<string, FeedStatus>
	/** Each feed's backups in order, by feed name (`failoverChains`). */
	chains: ReadonlyMap<string, readonly Feed[]>
	tap: FeedHub['tap']
	enqueue: (label: string, work: () => Promise<void>) => Promise<void>
	reconcile: () => Promise<void>
	log: Log
}

/** Gives every reader of a feed that is down its backup, and the feed again once it is live. */
export const failover = ({ chains, tap, log, ...session }: Failover) => {
	const { feeds } = session
	const hold = holdBackups(session)
	const followers = new Set<() => void>()
	let shows: FailoverPlan['shows'] = new Map()
	let standing: string[] = []
	const announce = (name: string, backup: Feed | undefined) => {
		const status = feeds.get(name)
		if (!status) return
		status.showing = backup && feedSpec(backup)
		if (backup) log(`is down: its readers get ${feedSpec(backup)}`, { ...status.feed, level: 'warning' })
		else if (status.state === 'live') log('is back', status.feed)
	}
	return {
		/** Applies each feed's present state; call it on every change, before anything reads the status. */
		check: () => {
			const plan = failoverPlan(feeds, chains)
			const standby = plan.standby.map(feedName)
			if (!R.isDeepEqual(standby, standing)) {
				standing = standby
				void hold(plan.standby)
			}
			const moved = chains
				.keys()
				.filter((name) => !R.isDeepEqual(shows.get(name), plan.shows.get(name)))
				.toArray()
			if (moved.length === 0) return
			shows = plan.shows
			for (const name of moved) announce(name, shows.get(name))
			for (const retap of followers) retap()
		},
		/** `tap`, moved to the feed's backup and back; `reader.drop` hears each move. */
		follow: (name: string, reader: Tap) => {
			const target = () => {
				const backup = shows.get(name)
				return backup ? feedName(backup) : name
			}
			let from = target()
			let untap = tap(from, reader)
			const retap = () => {
				if (target() === from) return
				from = target()
				untap()
				reader.drop?.()
				untap = tap(from, reader)
			}
			followers.add(retap)
			return () => {
				followers.delete(retap)
				untap()
			}
		},
	}
}
