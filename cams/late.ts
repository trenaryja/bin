/** How far past its quickest a feed's frame may land before its link counts as behind: the quarter second a phone's own queue holds before it halves the bitrate (`Client.QUEUE_SECONDS` in CamsServer.java), so a queue building past the phone in adb or Wi-Fi earns the same. */
export const LATE_MS = 250

/** How long a feed's quickest frame stands as its floor: long enough to outlast a congested spell (four phones at 4K on one Wi-Fi queued 6.5 s, measured), short enough that clock drift can't stand in for queueing. */
export const FLOOR_MS = 30_000

/**
 * Each feed's queueing past its phone's writer, from each frame's glass-to-Mac age: the age minus the feed's quickest of the last `floorMs`, so encoding and the clock mapping cancel and what's left is time spent waiting in adb and Wi-Fi.
 * A phone's own writer only notices a full link once its queue overflows, seconds after the Wi-Fi has buffered them; four phones at 4K on one Wi-Fi each kept their bitrate while frames landed 6.5 s late (measured).
 */
export const lateness = ({ lateMs = LATE_MS, floorMs = FLOOR_MS }: { lateMs?: number; floorMs?: number } = {}) => {
	const feeds = new Map<string, { quickest: { atMs: number; ms: number }[]; toldMs?: number; quietUntilMs: number }>()
	return {
		/** A frame of `name` landed at `atMs`, `ageMs` after its capture: true when its phone should be told it's late, once it queued past `lateMs` and was not told within the last told queue's span (a halved bitrate drains a queue at least as fast as it built). */
		heard: (name: string, ageMs: number, atMs: number) => {
			const feed = feeds.get(name) ?? { quickest: [], quietUntilMs: -Infinity }
			feeds.set(name, feed)
			const { quickest } = feed
			while ((quickest.at(-1)?.ms ?? -Infinity) >= ageMs) quickest.pop()
			quickest.push({ atMs, ms: ageMs })
			while ((quickest[0]?.atMs ?? atMs) < atMs - floorMs) quickest.shift()
			const queuedMs = ageMs - (quickest[0]?.ms ?? ageMs)
			if (queuedMs <= lateMs || atMs < feed.quietUntilMs) return false
			feed.toldMs = atMs
			feed.quietUntilMs = atMs + queuedMs
			return true
		},
		/** Whether `name`'s phone was told it's late within `withinMs` of `atMs`: its frames fell short for want of link, not camera. */
		congested: (name: string, atMs: number, withinMs: number) =>
			atMs - (feeds.get(name)?.toldMs ?? -Infinity) < withinMs,
		/** `name` restarted: its next frames may read on another clock, so its floor starts over. */
		forget: (name: string) => feeds.delete(name),
	}
}
