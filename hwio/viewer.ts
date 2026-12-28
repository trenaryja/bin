import type { ServerWebSocket } from 'bun'
import * as R from 'remeda'
import type { PhoneGroup } from './android'
import { alignment, holdClock, holdOf, isAligned, isHeld, latencyBook, oncePerFrame } from './clock'
import { type Feed, feedName, feedSpec, groupOf, isAudio, parseFeed, soundOf } from './core'
import { BACKLOG_MS, type FeedHub, feedHub, type FeedSource, rawStream, recentBytes } from './hub'
import { lateness } from './late'
import type { Log } from './log'
import { groupKey, markFeed, wanted } from './recover'
import type { FeedStatus } from './status'
import { SHORTFALL_MS } from './watchFeeds'

/**
 * The page OBS's Browser Source (Chromium 150 in OBS 33) loads for one feed, `?feed=<name>`, off a WebSocket where each
 * message is `[u8 key][f64 ptsUs][f64 holdMs][access unit]`. A dropped socket redials every 500 ms, which redials the phone; a feed
 * that is off refuses, so the page resumes by itself once it's on again. Errors POST to `/log`, which `hwio` prints.
 * - Camera: H.264 or HEVC decoded by WebCodecs with `optimizeForLatency`, painted on a canvas. The decoder is set up from the
 *   first keyframe's SPS (`avc1.PPCCLL`, or HEVC's `hev1.<profile>.<compat>.<tier><level>.<constraints>`) and waits for a
 *   keyframe after any error. No `desynchronized` canvas: OBS's offscreen
 *   capture of one is black (measured).
 * - Hold: a camera's chunk waits `holdMs` after it lands before it is decoded, so `--sync aligned` feeds reach the glass at
 *   one shared delay (the session computes it per frame: `alignment`); chunks leave in order, and 0 shows at once. Chunks
 *   are held, not decoded frames, since a decoder keeps only a few frames before it stalls.
 * - Mic (`&audio`): ADTS AAC decoded by WebCodecs (no description = ADTS) and scheduled on Web Audio `LEAD` s ahead, which
 *   OBS takes as the source's audio (`reroute_audio`). A chunk landing late restarts the schedule; queued audio past what
 *   the last second's jitter needed is shed a chunk a second (a burst had left 70–110 ms queued against the 30 ms aim,
 *   measured), and past `AHEAD` s at once, so a Wi-Fi stall never becomes lasting delay.
 */
const PAGE = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>hwio</title></head>
<body style="margin:0;background:#000;overflow:hidden">
<canvas style="width:100vw;height:100vh;object-fit:contain;display:block"></canvas>
<script>
const params = new URLSearchParams(location.search)
const canvas = document.querySelector('canvas')
// A mic's page shows nothing: transparent, so its source is invisible wherever it sits in the scene.
if (params.has('audio')) { document.body.style.background = 'transparent'; canvas.remove() }
const context = canvas.getContext('2d', { alpha: false })
const log = (line) => fetch('/log' + location.search, { method: 'POST', body: String(line) }).catch(() => {})
const hex = (byte) => byte.toString(16).padStart(2, '0')
// An SPS's bytes with emulation prevention (00 00 03) undone: HEVC's profile flags hold runs of zeros.
const unescape = (bytes) => {
  const out = []
  let zeros = 0
  for (const b of bytes) {
    if (zeros >= 2 && b === 3) { zeros = 0; continue }
    zeros = b === 0 ? zeros + 1 : 0
    out.push(b)
  }
  return out
}
// HEVC's codec string (ISO 14496-15 E.3) from its SPS's profile_tier_level, which follows the NAL header and one byte.
const hevcOf = (sps) => {
  const p = unescape(sps.subarray(0, 24)).slice(1)
  let compat = 0
  for (let bit = 0; bit < 32; bit++) if ((p[1 + (bit >> 3)] >> (7 - (bit & 7))) & 1) compat |= 1 << bit
  const constraints = p.slice(5, 11)
  while (constraints.length > 0 && constraints.at(-1) === 0) constraints.pop()
  return ['hev1', ['', 'A', 'B', 'C'][p[0] >> 6] + (p[0] & 31), (compat >>> 0).toString(16).toUpperCase(),
    (p[0] & 32 ? 'H' : 'L') + p[11], ...constraints.map((b) => hex(b).toUpperCase())].join('.')
}
const codecOf = (unit) => {
  for (let i = 0; i + 7 < unit.length; i++) {
    if (unit[i] !== 0 || unit[i + 1] !== 0 || unit[i + 2] !== 1) continue
    if ((unit[i + 3] & 31) === 7) return 'avc1.' + hex(unit[i + 4]) + hex(unit[i + 5]) + hex(unit[i + 6])
    if (((unit[i + 3] >> 1) & 63) === 33) return hevcOf(unit.subarray(i + 5))
  }
}
const LEAD = 0.03, AHEAD = 0.15
let decoder, codec, waitKey = true, audio, playAt = 0, slack = Infinity, since = 0
const paint = (frame) => {
  if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
    canvas.width = frame.displayWidth
    canvas.height = frame.displayHeight
  }
  context.drawImage(frame, 0, 0)
  frame.close()
}
const play = (data) => {
  audio ??= new AudioContext({ latencyHint: 'interactive', sampleRate: data.sampleRate })
  const now = audio.currentTime
  if (playAt < now) playAt = now + LEAD
  // Once a second: a schedule that never came within LEAD of the clock holds a burst that would never drain, so a chunk goes.
  slack = Math.min(slack, playAt - now)
  if (now - since > 1) {
    const excess = slack > LEAD
    since = now
    slack = Infinity
    if (excess) return data.close()
  }
  if (playAt > now + AHEAD) return data.close()
  const buffer = audio.createBuffer(data.numberOfChannels, data.numberOfFrames, data.sampleRate)
  for (let plane = 0; plane < data.numberOfChannels; plane++)
    data.copyTo(buffer.getChannelData(plane), { planeIndex: plane, format: 'f32-planar' })
  data.close()
  const node = audio.createBufferSource()
  node.buffer = buffer
  node.connect(audio.destination)
  node.start(playAt)
  playAt += buffer.duration
}
const fail = (error) => { log('decoder: ' + error.message); codec = undefined; waitKey = true; restart() }
const restart = () => {
  if (decoder && decoder.state !== 'closed') decoder.close()
  decoder = params.has('audio') ? new AudioDecoder({ output: play, error: fail }) : new VideoDecoder({ output: paint, error: fail })
}
restart()
let queue = [], timer, last = 0
const release = () => {
  timer = undefined
  const now = performance.now()
  while (queue.length > 0 && queue[0].due <= now) queue.shift().go()
  if (queue.length > 0) timer = setTimeout(release, queue[0].due - now)
}
const later = (holdMs, go) => {
  const now = performance.now()
  last = Math.max(now + holdMs, last)
  if (queue.length === 0 && last <= now) return go()
  queue.push({ due: last, go })
  timer ??= setTimeout(release, last - now)
}
const forget = () => { queue = []; clearTimeout(timer); timer = undefined; last = 0 }
const decode = (key, timestamp, unit) => {
  if (params.has('audio')) {
    if (!codec) decoder.configure({ codec: codec = 'mp4a.40.2', sampleRate: 48000, numberOfChannels: 1 })
    return decoder.decode(new EncodedAudioChunk({ type: 'key', timestamp, data: unit }))
  }
  if (waitKey && !key) return
  if (key) {
    const next = codecOf(unit)
    if (next && next !== codec) {
      codec = next
      decoder.configure({ codec, optimizeForLatency: true, hardwareAcceleration: 'prefer-hardware' })
    }
  }
  if (!codec) return
  waitKey = false
  decoder.decode(new EncodedVideoChunk({ type: key ? 'key' : 'delta', timestamp, data: unit }))
}
const open = () => {
  const socket = new WebSocket('ws://' + location.host + '/ws?feed=' + encodeURIComponent(params.get('feed')))
  socket.binaryType = 'arraybuffer'
  socket.onmessage = ({ data }) => {
    const view = new DataView(data)
    const key = view.getUint8(0) === 1, timestamp = view.getFloat64(1), unit = new Uint8Array(data, 17)
    later(view.getFloat64(9), () => decode(key, timestamp, unit))
  }
  socket.onclose = () => {
    forget()
    waitKey = true
    setTimeout(open, 500)
  }
}
open()
</script>
</body>
</html>
`

const HEADER_BYTES = 17

const message = (data: Uint8Array, { key, ptsUs, holdMs }: { key: boolean; ptsUs: number; holdMs: number }) => {
	const bytes = new Uint8Array(HEADER_BYTES + data.length)
	const view = new DataView(bytes.buffer)
	view.setUint8(0, key ? 1 : 0)
	view.setFloat64(1, ptsUs)
	view.setFloat64(9, holdMs)
	bytes.set(data, HEADER_BYTES)
	return bytes
}

/**
 * Whether a request comes from the served page or a player, not another site: any page open in a browser can dial
 * 127.0.0.1, and its WebSocket would read the video, since no same-origin rule covers one.
 * - `Host`: a site can point its own name here.
 * - `Origin`: what a browser sends with a WebSocket.
 * - `Sec-Fetch-Site`: a plain cross-site GET carries no `Origin`, and `/ts` opens a feed.
 */
const isOurs = ({ url, headers }: Request, port: number | undefined) => {
	const { host, origin } = new URL(url)
	return (
		host === `127.0.0.1:${port}` &&
		[null, origin].includes(headers.get('origin')) &&
		[null, 'none', 'same-origin'].includes(headers.get('sec-fetch-site'))
	)
}

/** Serves every feed to OBS as a web page decoding it with WebCodecs, until `signal` aborts: 0.15–0.3 s glass-to-OBS at 1080p, where OBS's Media Source took 0.6–1 s and froze for seconds when Wi-Fi jittered, since it paces by timestamps and buffers ahead (measured, OBS 33.0.3). A page's address never changes for the session, so OBS sources survive toggles; `/ts?feed=<feed>[&mic]` serves MPEG-TS for any player (`pipe` opens it) at `tsUrl`. */
export const serveFeeds = ({
	source,
	hub,
	signal,
	log,
	pipe,
	hold,
}: {
	source: FeedSource
	hub: FeedHub
	signal: AbortSignal
	log: Log
	pipe: (feed: Feed, sound: boolean) => Promise<ReadableStream<Uint8Array>>
	/** Ms a frame of feed `name` waits before the page decodes it, given its PTS and arrival on `performance.now()`'s clock. */
	hold: (name: string, ptsUs: number, atMs: number) => number
}) => {
	const untaps = new Map<ServerWebSocket<{ feed: string }>, () => void>()
	const server = Bun.serve<{ feed: string }>({
		port: 0,
		hostname: '127.0.0.1',
		// A player watches as long as it likes, silent while a feed restarts: never cut for being idle.
		idleTimeout: 0,
		fetch: async (request, http) => {
			if (!isOurs(request, http.port))
				return new Response('another site asked — open the address hwio prints itself', { status: 403 })
			const url = new URL(request.url)
			const feed = url.searchParams.get('feed') ?? ''
			if (url.pathname === '/ws') {
				// Off or restarting: refused, and the page redials.
				if (!source(feed)) return new Response(`${feed} is not streaming`, { status: 404 })
				return http.upgrade(request, { data: { feed } }) ? undefined : new Response('WebSocket only', { status: 400 })
			}
			if (url.pathname === '/ts') {
				const body = await Promise.try(() => pipe(parseFeed(feed), url.searchParams.has('mic'))).catch(
					(error: unknown) => new Response(String(error), { status: 400 }),
				)
				return body instanceof Response ? body : new Response(body, { headers: { 'content-type': 'video/mp2t' } })
			}
			if (url.pathname === '/log' && request.method === 'POST') {
				log(`${feed || 'viewer'} page: ${await request.text()}`)
				return new Response()
			}
			return new Response(PAGE, { headers: { 'content-type': 'text/html', 'cache-control': 'no-store' } })
		},
		websocket: {
			open: (viewer) => {
				if (!source(viewer.data.feed)) return void viewer.close()
				let skipping = false
				// A hidden Browser Source keeps reading, so only a stuck page falls behind.
				const backlog = recentBytes(BACKLOG_MS)
				const untap = hub.tap(viewer.data.feed, {
					frame: ({ data, key, ptsUs }) => {
						// Once behind, nothing goes until a keyframe finds the backlog drained: a delta frame needs every one before it.
						skipping = viewer.getBufferedAmount() > backlog(performance.now(), data.byteLength) || (skipping && !key)
						if (!skipping)
							viewer.send(message(data, { key, ptsUs, holdMs: hold(viewer.data.feed, ptsUs, performance.now()) }))
					},
					// The page redials, and its decoder starts over on the new stream's first keyframe.
					drop: () => viewer.close(),
				})
				untaps.set(viewer, untap)
			},
			message: () => {},
			close: (viewer) => {
				untaps.get(viewer)?.()
				untaps.delete(viewer)
			},
		},
	})
	const done = new Promise<void>((resolve) => {
		signal.addEventListener(
			'abort',
			() => {
				for (const untap of untaps.values()) untap()
				void server.stop(true).then(resolve)
			},
			{ once: true },
		)
	})
	return {
		url: (feed: Feed) =>
			`http://127.0.0.1:${server.port}/?feed=${encodeURIComponent(feedName(feed))}${isAudio(feed.stream) ? '&audio' : ''}`,
		/** The MPEG-TS address any player opens `feed` at; `sound` adds a picture's sound (`soundOf`), asked as `&mic`. */
		tsUrl: (feed: Feed, sound: boolean) =>
			`http://127.0.0.1:${server.port}/ts?feed=${encodeURIComponent(feedSpec(feed))}${sound ? '&mic' : ''}`,
		done,
	}
}

const feedSourceOf =
	(feeds: ReadonlyMap<string, FeedStatus>, portOf: (feed: Feed) => number | undefined): FeedSource =>
	(name) => {
		const status = feeds.get(name)
		const port = status && wanted(status) ? portOf(status.feed) : undefined
		return status && port !== undefined ? { port, stream: status.feed.stream } : undefined
	}

/** Where a session's feeds are read from: each feed's port on its phone's group, the hub that shares it, the viewer that serves it; each frame read lands in the `latencies` returned, against its phone's clock (each fresh phone connection `restarted`, as a restart may change it), and a viewer holds each picture frame of a feed its `aligned` (`syncOf`) so it lands at the delay the feeds share (`alignment`, one frame of `frameMs`). */
export const feedServing = ({
	feeds,
	groups,
	syncOf,
	frameMs,
	signal,
	log,
	pipe,
}: {
	feeds: ReadonlyMap<string, FeedStatus>
	groups: ReadonlyMap<string, { runner: PhoneGroup }>
	syncOf: (phone: string) => 'aligned' | 'fastest'
	frameMs: number
	signal: AbortSignal
	log: Log
	pipe: Parameters<typeof serveFeeds>[0]['pipe']
}) => {
	const latencies = latencyBook()
	const runnerOf = ({ phone, stream }: Feed) => groups.get(groupKey(phone, groupOf(stream)))?.runner
	const portOf = (feed: Feed) => runnerOf(feed)?.port(feed.stream)
	const source = feedSourceOf(feeds, portOf)
	const late = lateness()
	const hub = feedHub(source, (name, { ptsUs }, atMs, first) => {
		const status = feeds.get(name)
		const runner = status && runnerOf(status.feed)
		if (first) {
			latencies.restarted(name)
			late.forget(name)
		}
		latencies.heard(name, ptsUs, atMs, runner?.clock())
		const age = status && !isAudio(status.feed.stream) ? latencies.age(name, ptsUs, atMs, runner?.clock()) : undefined
		if (age !== undefined && late.heard(name, age, atMs)) runner?.control(`late ${status?.feed.stream}`)
	})
	const aligned = (status: FeedStatus) =>
		isAligned({
			audio: isAudio(status.feed.stream),
			sync: syncOf(status.feed.phone),
			rate: hub.rate(feedName(status.feed)),
		})
	const shared = alignment({
		frameMs,
		log: (line) => log(line),
		p95s: (nowMs) =>
			feeds
				.values()
				.filter(aligned)
				.map((status) => latencies.of(feedName(status.feed), nowMs)?.p95)
				.filter(R.isDefined)
				.toArray(),
	})
	const hold = oncePerFrame((name: string, ptsUs: number, atMs: number) => {
		const status = feeds.get(name)
		const clock =
			status &&
			holdClock(isHeld({ sync: syncOf(status.feed.phone), rate: hub.rate(name) }), runnerOf(status.feed)?.clock())
		return clock ? holdOf(latencies, shared, { name, ptsUs, atMs, clock }) : 0
	})
	/** Whether feed `name` arrived late lately (`lateness`): a shortfall then is its link's, which its phone's bitrate answers, not its camera's. */
	const congested = (name: string) => late.congested(name, performance.now(), SHORTFALL_MS)
	return {
		portOf,
		hub,
		latencies,
		/** What recovery reads of each feed's frames: how fast they arrive, and whether its link held them back. */
		links: { rate: hub.rate, congested },
		viewer: serveFeeds({ source, hub, signal, log, pipe, hold }),
	}
}

const countPipes = (feeds: Map<string, FeedStatus>, read: readonly Feed[], delta: number) => {
	for (const feed of read)
		markFeed(feeds, feed, (status) => {
			status.piped = (status.piped ?? 0) + delta || undefined
		})
}

/** The verbs that read a session's feeds out as pipes and URLs. */
export const pipeVerbs = ({
	feeds,
	hub,
	viewer,
	enqueue,
	changed,
	reconcile,
}: {
	feeds: Map<string, FeedStatus>
	hub: FeedHub
	viewer: Pick<ReturnType<typeof serveFeeds>, 'tsUrl'>
	enqueue: (label: string, work: () => Promise<void>) => Promise<void>
	changed: () => void
	reconcile: () => Promise<void>
}) => ({
	/** Feed `feed` as MPEG-TS from its first byte, until cancelled; it streams while read, on in OBS or not. With `sound`, a picture carries its sound too, in sync (`soundOf`). */
	stream: async (feed: Feed, { sound: wantSound = false }: { sound?: boolean } = {}) => {
		// A failed feed stays down until turned off and on (`wantedFeeds`): a pipe would wait on silence forever.
		const down = feeds.get(feedName(feed))
		if (down?.state === 'failed')
			throw new Error(`${feedName(feed)} failed: ${down.error} — \`hwio off\` and \`hwio on\` it to retry`)
		const heard = wantSound ? soundOf(feed.stream) : undefined
		const read = heard ? [feed, { phone: feed.phone, stream: heard }] : [feed]
		// Feeds only this pipe brought in: gone from the list once it closes, unless turned on meanwhile.
		const added = read.map(feedName).filter((name) => !feeds.has(name))
		const pipe = (delta: number) =>
			enqueue('opening or closing a pipe', async () => {
				countPipes(feeds, read, delta)
				changed()
				await reconcile()
				if (delta > 0) return
				for (const name of added) {
					const status = feeds.get(name)
					if (status && !wanted(status)) feeds.delete(name)
				}
				changed()
			})
		await pipe(1)
		const [, sound] = read
		return rawStream(hub, feedName(feed), {
			mic: sound && feedName(sound),
			onCancel: () => void pipe(-1),
		})
	},
	/** A URL any player opens `feed` at (IINA, VLC, ffmpeg, OBS's Media Source): MPEG-TS over HTTP, as `stream` gives it. */
	url: (feed: Feed, { sound = false }: { sound?: boolean } = {}) => viewer.tsUrl(feed, sound),
})
