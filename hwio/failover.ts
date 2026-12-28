import { type Feed, feedName, isAudio } from './core'
import { markFeed, wanted } from './recover'
import type { FeedStatus } from './status'

/** What a tile's feed needs from its backups: `shows` maps a tile to the backup it shows, `standby` lists the backups to keep streaming. */
export type FailoverPlan = { shows: Map<string, Feed>; standby: Feed[] }

/**
 * Decides, from each feed's state and its declared backups (`chains`, by tile feed name), what every tile shows.
 * - A picture feed that is on and not live shows its first live backup; with none live, its slate.
 * - Backups are held streaming only for a tile that is retrying or failed, up to and including its first live backup, which stays held while it is shown: one still starting at launch is not dead.
 * - A failed backup is skipped, and a backup's own chain is never followed, so config refuses one.
 */
export const failoverPlan = (
	feeds: ReadonlyMap<string, Pick<FeedStatus, 'on' | 'state'>>,
	chains: ReadonlyMap<string, readonly Feed[]>,
): FailoverPlan => {
	const shows = new Map<string, Feed>()
	const standby = new Map<string, Feed>()
	for (const [tile, backups] of chains) {
		const status = feeds.get(tile)
		if (!status?.on || status.state === 'live' || status.state === 'off') continue
		const dead = status.state === 'retrying' || status.state === 'failed'
		for (const backup of backups) {
			if (isAudio(backup.stream)) continue
			const name = feedName(backup)
			const state = feeds.get(name)?.state
			if (state === 'live') {
				shows.set(tile, backup)
				if (dead) standby.set(name, backup)
				break
			}
			if (dead && state !== 'failed') standby.set(name, backup)
		}
	}
	return { shows, standby: standby.values().toArray() }
}

/**
 * Holds the backups `failoverPlan` asks for streaming, and lets go of those no longer asked for; one that no tile or pipe wants any more leaves the list if it came in only for this.
 * Returns the function that applies a plan's `standby`, queued.
 */
export const holdBackups = ({
	feeds,
	enqueue,
	reconcile,
	changed,
}: {
	feeds: Map<string, FeedStatus>
	enqueue: (label: string, work: () => Promise<void>) => Promise<void>
	reconcile: () => Promise<void>
	changed: () => void
}) => {
	const held = new Map<string, { feed: Feed; added: boolean }>()
	return (standby: readonly Feed[]) =>
		enqueue('holding failover backups', async () => {
			const wantedNow = new Map(standby.map((feed) => [feedName(feed), feed]))
			const released = [...held].filter(([name]) => !wantedNow.has(name))
			for (const [name, { feed }] of released) {
				markFeed(feeds, feed, (status) => void delete status.standby)
				held.delete(name)
			}
			for (const [name, feed] of wantedNow) {
				if (held.has(name)) continue
				held.set(name, { feed, added: !feeds.has(name) })
				markFeed(feeds, feed, (status) => void (status.standby = 1))
			}
			changed()
			await reconcile()
			for (const [name, { added }] of released) {
				const status = feeds.get(name)
				if (added && status && !wanted(status)) feeds.delete(name)
			}
			changed()
		})
}

/**
 * Wraps `run` so that `stop()` ends it for good: later calls do nothing, and `stop()` resolves once every call already running has finished.
 * A session stops its OBS sync this way before removing OBS's sources.
 */
export const stoppable = (run: () => Promise<void>) => {
	let stopped = false
	let running: Promise<unknown> = Promise.resolve()
	return {
		run: () => {
			if (stopped) return Promise.resolve()
			const call = run()
			running = Promise.allSettled([running, call])
			return call
		},
		stop: async () => {
			stopped = true
			await running
		},
	}
}
