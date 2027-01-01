import { type Feed, isAudio } from './core'
import type { FeedStatus } from './status'

/** The share of its chosen rate a healthy feed arrives at: measured 0.93–0.99 (Pixel 4 XL 56/60 even at thermal critical, Pixel 7 Pro 59.5/60), where a phone that can't hold the rate sent 0.42–0.55 (Pixel 5a, two lenses at 60 fps: ~25–32, with a blurred frame about once a second). */
export const HOLDS_RATE = 0.85

/** How long a live camera feed may go without a frame before it counts as stalled: a cold start measured 2–5 s to its first frame. */
export const FEED_STALL_MS = 5000

/** How long a device may take to answer before a frameless feed counts as its link's doing, and a camera's answer to `hwio set` is waited for unless the session's host says otherwise (`answerMs`): a phone's answer took 50 ms over Wi-Fi (measured), and one that comes later comes with the frames the link held. */
export const ANSWER_MS = 1000

/** Calls `onStall` for each live camera feed that's read but has had no frame for `FEED_STALL_MS`. A phone can keep a stream "live" yet send nothing: the Pixel 7 Pro at thermal severe fed one of two lenses and not the other (measured, either lens, each fine alone). Until `close`. */
export const watchStalls = ({
	feeds,
	rate,
	onStall,
}: {
	feeds: ReadonlyMap<string, FeedStatus>
	rate: (name: string) => number | undefined
	onStall: (feed: Feed) => void
}) => {
	const since = new Map<string, number>()
	const timer = setInterval(() => {
		const now = Date.now()
		for (const [name, status] of feeds) {
			const fps = status.state === 'live' && !isAudio(status.feed.stream) ? rate(name) : undefined
			if (fps === undefined || fps > 0) {
				since.delete(name)
				continue
			}
			const start = since.get(name) ?? now
			since.set(name, start)
			if (now - start < FEED_STALL_MS) continue
			since.delete(name)
			onStall(status.feed)
		}
	}, FEED_STALL_MS / 5)
	return { close: () => clearInterval(timer) }
}

/** How long a feed must arrive short of its rate before it restarts slower: a restart costs ~1.5 s of picture, so a Wi-Fi burst (seconds) shouldn't buy one, and five of the hub's 2 s rate windows outlast one. */
export const SHORTFALL_MS = 10_000

/** Calls `onShortfall` for each live camera feed that's read and not `congested`, and has arrived under `HOLDS_RATE` of its chosen rate for `SHORTFALL_MS`, with the rate it arrives at. The Pixel 5a runs two lenses at 60 fps "live" yet sends ~30, with a blurred frame about once a second; at 30 it sends 30, sharp (measured). Until `close`. */
export const watchShortfall = ({
	feeds,
	rate,
	congested,
	onShortfall,
}: {
	feeds: ReadonlyMap<string, FeedStatus>
	rate: (name: string) => number | undefined
	/** Whether a feed's link, not its camera, held it short: its phone's bitrate answers that, so it never restarts slower for it. */
	congested: (name: string) => boolean
	onShortfall: (feed: Feed, arriving: number) => void
}) => {
	const since = new Map<string, number>()
	const timer = setInterval(() => {
		const now = Date.now()
		for (const [name, status] of feeds) {
			const fps = status.state === 'live' && !isAudio(status.feed.stream) ? rate(name) : undefined
			const asked = status.chosen?.fps
			// No reading, a stall (`watchStalls`' to handle), or keeping up.
			if (fps === undefined || fps === 0 || asked === undefined || fps >= asked * HOLDS_RATE || congested(name)) {
				since.delete(name)
				continue
			}
			const start = since.get(name) ?? now
			since.set(name, start)
			if (now - start < SHORTFALL_MS) continue
			since.delete(name)
			onShortfall(status.feed, fps)
		}
	}, SHORTFALL_MS / 10)
	return { close: () => clearInterval(timer) }
}
