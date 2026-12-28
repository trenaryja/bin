import * as R from 'remeda'
import { type Decoder, type Feed, feedName, feedSpec, isAudio } from './core'
import { failoverPlan, type FailoverPlan, holdBackups } from './failover'
import type { Failover } from './obs'
import type { FeedStatus } from './status'

/** How a feed reaches OBS: `viewer` is a web page that decodes it (`viewer.ts`), shown by a Browser Source at the camera's size and OBS's frame rate; `media` is the phone's MPEG-TS port, played by a Media Source. An `audio` feed is heard, not seen. */
export type ObsFeed = { name: string; audio: boolean } & (
	{ kind: 'viewer'; url: string; width: number; height: number; fps: number } | { kind: 'media'; port: number }
)

/** A Media Source's demuxer options (why: `inputOf`); they also tell a Media Source hwio made from the user's own. */
const MEDIA_PROBE = 'fflags=nobuffer probesize=32 analyzeduration=0'

/** The OBS input for a feed. Media Source: a small probe, since the stream opens on a keyframe with its parameters inline and ffmpeg's default probe held the first frame back 5–6 s (measured; 0.2–1 s with these); they reach only OBS's demuxer. Browser Source: kept running while hidden, so a scene switch shows the current frame, not a reload; a mic's page plays into OBS's mixer as the source's own audio. */
export const inputOf = (
	source: ObsFeed,
): { inputKind: string; inputSettings: Record<string, string | number | boolean> } =>
	source.kind === 'viewer'
		? {
				inputKind: 'browser_source',
				inputSettings: {
					url: source.url,
					width: source.width,
					height: source.height,
					fps_custom: true,
					fps: source.fps,
					shutdown: false,
					restart_when_active: false,
					reroute_audio: source.audio,
				},
			}
		: {
				inputKind: 'ffmpeg_source',
				inputSettings: {
					is_local_file: false,
					input: `tcp://127.0.0.1:${source.port}`,
					input_format: 'mpegts',
					ffmpeg_options: MEDIA_PROBE,
					reconnect_delay_sec: 1,
					buffering_mb: 0,
					hw_decode: true,
					close_when_inactive: false,
					restart_on_activate: false,
					clear_on_media_end: false,
				},
			}

/** Whether an input is one `inputOf` made: a Media Source with hwio's probe, or a Browser Source on hwio's local viewer page (`?feed=`). */
export const isFeedInput = ({
	inputKind,
	inputSettings,
}: {
	inputKind: string
	inputSettings: Record<string, unknown>
}) => {
	const { url, ffmpeg_options: probe } = inputSettings
	if (inputKind === 'ffmpeg_source') return probe === MEDIA_PROBE
	if (inputKind !== 'browser_source' || typeof url !== 'string' || !URL.canParse(url)) return false
	const parsed = new URL(url)
	return parsed.hostname === '127.0.0.1' && parsed.searchParams.has('feed')
}

/** An audio feed's Browser Source: it shows nothing (its page is transparent), so any size; this one keeps it out of the way. */
const AUDIO_SIZE = { width: 16, height: 16 }

/** What the stream reads on each picture-less tile, as a word per state: the error (paths, IPs, adb text) stays in the terminal and `hwio ls`, never on stream. */
const SLATE = { starting: 'starting…', retrying: 'reconnecting…', failed: 'offline', off: 'off' } as const

/** Why each feed that's on shows no picture: every one not live, or live on a display that's off, that no backup stands in for (`shows`: tile -> backup). */
export const slatesOf = (feeds: readonly FeedStatus[], shows: ReadonlyMap<string, Feed> = new Map()) =>
	new Map(
		feeds
			.filter(
				({ on, state, feed, displayOff }) =>
					on && (state !== 'live' || displayOff) && !isAudio(feed.stream) && !shows.has(feedName(feed)),
			)
			.map(({ feed, state }) => [feedName(feed), state === 'live' ? 'display off' : SLATE[state]]),
	)

/** What OBS should show for a session's feeds: each one on as a source (a Media Source only once its port exists), each one off by name, to hide; a tile with a backup live points at the backup's stream and says so in `failovers`, with a `cover` of the backup's own source when that is on the wall too, so its live frames fill the tile at once. */
export const obsView = (
	feeds: readonly FeedStatus[],
	{
		decode,
		sizeOf,
		urlOf,
		portOf,
		fps,
		shows,
	}: {
		decode: Decoder
		/** The size a feed's source renders at: what its camera chose, else the canvas, never what was asked, which is a bound (`max` asks none, and a 2147483647-wide Browser Source crashed OBS at every launch, measured). */
		sizeOf: (feed: Feed) => { width: number; height: number }
		urlOf: (feed: Feed) => string
		portOf: (feed: Feed) => number | undefined
		fps: number
		shows: ReadonlyMap<string, Feed>
	},
) => {
	const shown = feeds.flatMap(({ feed: tile, on }): ObsFeed[] => {
		if (!on) return []
		const name = feedName(tile)
		const audio = isAudio(tile.stream)
		const feed = shows.get(name) ?? tile
		if (decode === 'browser')
			return [{ name, audio, kind: 'viewer', url: urlOf(feed), ...(audio ? AUDIO_SIZE : sizeOf(feed)), fps }]
		const port = portOf(feed)
		return port === undefined ? [] : [{ name, audio, kind: 'media', port }]
	})
	const hidden = feeds.filter(({ on }) => !on).map(({ feed }) => feedName(feed))
	const onWall = new Set(shown.map(({ name }) => name))
	const failovers = new Map<string, Failover>(
		[...shows].map(([tile, backup]) => [
			tile,
			{ text: `failover: ${feedSpec(backup)}`, ...(onWall.has(feedName(backup)) && { cover: feedName(backup) }) },
		]),
	)
	return { shown, hidden, slates: slatesOf(feeds, shows), failovers }
}

/** A listener that runs `sync` when a tile's slate or backup changes, and `hold` when the backups to keep streaming do: OBS catches up then, not on every health read. */
export const tileListener = (
	feeds: Map<string, FeedStatus>,
	chains: ReadonlyMap<string, readonly Feed[]>,
	{
		sync,
		...session
	}: {
		enqueue: (label: string, work: () => Promise<void>) => Promise<void>
		sync: () => Promise<void>
		reconcile: () => Promise<void>
		changed: () => void
	},
) => {
	const { enqueue } = session
	const hold = holdBackups({ feeds, ...session })
	let tiled = ''
	let holding = '[]'
	return () => {
		const plan: FailoverPlan = failoverPlan(feeds, chains)
		const tiling = JSON.stringify([[...slatesOf(feeds.values().toArray(), plan.shows)], [...plan.shows]])
		const standing = JSON.stringify(R.map(plan.standby, feedName))
		if (standing !== holding) {
			holding = standing
			void hold(plan.standby)
		}
		if (tiling === tiled) return
		tiled = tiling
		void enqueue('updating OBS', sync)
	}
}
