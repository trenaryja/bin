import { connect, type Socket } from 'node:net'
import * as R from 'remeda'
import { isAudio, MIC, SERVER, type Stream } from './core'
import { avMuxer, type Frame, joinOffset, tsDemuxer, tsPackets } from './mpegts'

/** Where a feed streams from right now: its local port and which stream it is; undefined while it's off or restarting. */
export type FeedSource = (name: string) => { port: number; stream: Stream } | undefined

/** A phone stream silent this long (its server restarting, a dead forward) is dropped and dialed again. */
const STALL_MS = 3000
/** How often a feed with readers but no phone connection checks for one again: a phone server restart takes ~1.5 s (measured, `hwio on`), so this adds at most a third of that. */
const REDIAL_MS = 500
/** The window a feed's arriving frame rate is counted over: long enough to smooth Wi-Fi bursts, short enough to show a stall. */
const RATE_WINDOW_MS = 2000

/** One reader of a feed. `frame` gets each access unit, demuxed; `packets` gets the raw MPEG-TS as it arrives; each also hears which feed it came from, a backup's while failover stands in; `drop` hears that the phone connection ended (a restart, a stall) or the feed changed, after which a fresh stream starts. */
export type Tap = {
	frame?: (frame: Frame, from: string) => void
	packets?: (packets: Uint8Array, from: string) => void
	drop?: () => void
}

/** `arrivals` cut to the last `RATE_WINDOW_MS`, in place. */
const recent = (arrivals: number[]) => {
	const cut = arrivals.findIndex((time) => time >= performance.now() - RATE_WINDOW_MS)
	arrivals.splice(0, cut === -1 ? arrivals.length : cut)
	return arrivals
}

/** Each feed read once from its phone, however many readers it has: each dial is another copy over adb's Wi-Fi link, which carries 9–28 Mbit/s in all. `landed` hears each frame of a feed being read, with its arrival on `performance.now()`'s clock and whether it is the first of a fresh phone connection (a restart, a redial); it is no reader. */
export const feedHub = (
	source: FeedSource,
	landed?: (name: string, frame: Frame, atMs: number, first: boolean) => void,
) => {
	const feeds = new Map<string, { taps: Set<Tap>; socket?: Socket; timer?: Timer; arrivals: number[] }>()
	const dial = (name: string) => {
		const entry = feeds.get(name)
		if (!entry || entry.socket || entry.taps.size === 0) return
		const from = source(name)
		if (!from) {
			entry.timer = setTimeout(() => dial(name), REDIAL_MS)
			return
		}
		const socket = connect(from.port, '127.0.0.1')
		socket.setNoDelay(true)
		socket.setTimeout(STALL_MS, () => socket.destroy())
		entry.socket = socket
		entry.arrivals = []
		let first = true
		const demux = tsDemuxer(SERVER.pid(from.stream), !isAudio(from.stream), (frame) => {
			const atMs = performance.now()
			recent(entry.arrivals).push(atMs)
			landed?.(name, frame, atMs, first)
			first = false
			for (const tap of entry.taps) tap.frame?.(frame, name)
		})
		const split = tsPackets((packets) => {
			for (const tap of entry.taps) tap.packets?.(packets, name)
		})
		socket.on('data', (chunk: Buffer) => {
			demux(chunk)
			split(chunk)
		})
		socket.on('error', () => socket.destroy())
		socket.on('close', () => {
			entry.socket = undefined
			for (const tap of entry.taps) tap.drop?.()
			if (entry.taps.size > 0) entry.timer = setTimeout(() => dial(name), REDIAL_MS)
		})
	}
	return {
		tap: (name: string, tap: Tap) => {
			const entry = feeds.get(name) ?? { taps: new Set<Tap>(), arrivals: [] }
			feeds.set(name, entry)
			entry.taps.add(tap)
			dial(name)
			return () => {
				entry.taps.delete(tap)
				if (entry.taps.size > 0) return
				clearTimeout(entry.timer)
				entry.socket?.destroy()
				feeds.delete(name)
			}
		},
		readers: (name: string) => feeds.get(name)?.taps.size ?? 0,
		/** Frames per second arriving for feed `name`, over the last `RATE_WINDOW_MS`; undefined while nothing reads it. */
		rate: (name: string) => {
			const entry = feeds.get(name)
			return entry?.socket ? recent(entry.arrivals).length / (RATE_WINDOW_MS / 1000) : undefined
		},
		close: () => {
			for (const entry of feeds.values()) {
				clearTimeout(entry.timer)
				entry.taps.clear()
				entry.socket?.destroy()
			}
			feeds.clear()
		},
	}
}
export type FeedHub = ReturnType<typeof feedHub>

/** How far behind a reader (`rawStream`, a viewer page) may fall before it skips ahead to where it can start again, in time so every bitrate gets the same lag: a slow consumer resumes current rather than falling ever further behind. */
export const BACKLOG_MS = 1000

/** Bytes added within the last `windowMs`, kept as each run arrives: the backlog `BACKLOG_MS` allows at the feed's own bitrate. Within the first window it's everything sent, so a reader is never behind before it has had a window's worth. */
export const recentBytes = (windowMs: number) => {
	const runs: { atMs: number; bytes: number }[] = []
	let total = 0
	return (atMs: number, bytes: number) => {
		runs.push({ atMs, bytes })
		total += bytes
		while (runs[0] && runs[0].atMs <= atMs - windowMs) total -= runs.shift()?.bytes ?? 0
		return total
	}
}

/** Feed `name` as MPEG-TS that plays from its first byte, rejoining at a join point after each phone reconnect or once the reader falls `BACKLOG_MS` behind; with `mic`, the camera's picture and that mic's sound come as one program (`avMuxer`) and the picture never waits on the mic. */
export const rawStream = (
	tap: FeedHub['tap'],
	name: string,
	{ mic, onCancel = R.doNothing() }: { mic?: string; onCancel?: () => void } = {},
) => {
	const untaps: (() => void)[] = []
	return new ReadableStream<Uint8Array>(
		{
			start: (controller) => {
				let joined = false
				let own = true
				const backlog = recentBytes(BACKLOG_MS)
				const muxer = mic ? avMuxer({ video: SERVER.pid('back'), audio: SERVER.pid(MIC) }) : undefined
				const leave = () => {
					joined = false
					muxer?.rejoin()
				}
				untaps.push(
					tap(name, {
						packets: (packets, from) => {
							own = from === name
							if ((controller.desiredSize ?? 0) < -backlog(performance.now(), packets.byteLength)) leave()
							const run = muxer ? muxer.video(packets) : packets
							const at = joined ? 0 : joinOffset(run)
							if (at < 0) return
							joined = true
							controller.enqueue(at === 0 ? run : run.subarray(at))
						},
						drop: leave,
					}),
				)
				if (mic && muxer)
					untaps.push(
						tap(mic, {
							packets: (packets) => {
								// A backup's picture is on another device's clock, so this mic would play out of step beside it.
								const run = joined && own ? muxer.audio(packets) : undefined
								if (run?.length) controller.enqueue(run)
							},
							drop: muxer.rejoin,
						}),
					)
			},
			cancel: () => {
				for (const untap of untaps) untap()
				onCancel()
			},
		},
		{ highWaterMark: 0, size: (chunk) => chunk?.byteLength ?? 0 },
	)
}
