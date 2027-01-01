import { feedName, type Stream } from './core'
import type { Chosen, GroupState } from './driver'
import { wanted } from './recover'
import type { FeedStatus } from './status'

/** Marks `phone`'s feeds in `streams` with their group's new `state`; `chosen` keeps each camera's last size across restarts. */
export const applyGroupState = (
	{ feeds, chosen }: { feeds: Iterable<FeedStatus>; chosen: Map<string, Chosen> },
	phone: string,
	streams: readonly Stream[],
	state: GroupState,
) => {
	for (const status of feeds) {
		if (status.feed.phone !== phone || !streams.includes(status.feed.stream)) continue
		if (state.state === 'display') {
			status.displayOff = state.off || undefined
			continue
		}
		if (state.state === 'settled') {
			status.settled = true
			continue
		}
		// A run stopping leaves a feed it gave up on failed: the failure is the news, not the stop.
		if (state.state === 'stopped' && status.state === 'failed') continue
		status.state = state.state === 'stopped' ? (wanted(status) ? 'starting' : 'off') : state.state
		status.error = state.state === 'retrying' || state.state === 'failed' ? state.error : undefined
		if (state.state === 'starting') status.freed = state.freed
		else if (state.state !== 'live') status.freed = undefined
		status.beside = state.state === 'failed' ? state.beside : undefined
		const camera = state.state === 'live' ? state.chosen.get(status.feed.stream) : undefined
		if (camera) chosen.set(feedName(status.feed), camera)
		status.chosen = chosen.get(feedName(status.feed))
		if (state.state !== 'live') status.displayOff = status.settled = undefined
	}
}
