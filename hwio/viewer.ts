import type { ViewFrame } from './reading'

/** Bytes before a message's access unit. */
const HEADER_BYTES = 17
/** One access unit as a page takes it: `[u8 key][f64 ptsUs][f64 holdMs][access unit]`; an empty message says a new stream starts. */
export const viewMessage = ({ data, key, ptsUs, holdMs }: ViewFrame) => {
	const bytes = new Uint8Array(HEADER_BYTES + data.length)
	const view = new DataView(bytes.buffer)
	view.setUint8(0, key ? 1 : 0)
	view.setFloat64(1, ptsUs)
	view.setFloat64(9, holdMs)
	bytes.set(data, HEADER_BYTES)
	return bytes
}

/** A page's `codecOf`: the codec string a keyframe's SPS asks a decoder for; none in an access unit without one. */
const CODEC_SCRIPT = `const hex = (byte) => byte.toString(16).padStart(2, '0')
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
`

/**
 * One feed as a page for a browser or OBS's Browser Source, off a WebSocket of `viewMessage`s that redials every 500 ms, so
 * it resumes by itself once `hwio up` is back. Errors POST to `/log`, which `hwio` prints.
 * - 0.15–0.3 s glass-to-OBS at 1080p, where a Media Source took 0.6–1 s and froze for seconds when Wi-Fi jittered, since it
 *   paces by timestamps and buffers ahead (measured, OBS 33.0.3).
 * - Picture: H.264 or HEVC decoded by WebCodecs with `optimizeForLatency`, painted on a canvas. The decoder is set up from the
 *   first keyframe's SPS (`avc1.PPCCLL`, or HEVC's `hev1.<profile>.<compat>.<tier><level>.<constraints>`) and waits for a
 *   keyframe after any error. No `desynchronized` canvas: OBS's offscreen capture of one is black (measured).
 * - A picture `GONE_MS` old with nothing newer goes, leaving the page transparent: a frozen one would pass for live, and
 *   whatever sits under it in OBS shows instead.
 * - Hold: a chunk waits `holdMs` after it lands before it is decoded, so `--sync aligned` feeds reach the glass at one shared
 *   delay; chunks leave in order, and 0 shows at once. Chunks are held, not decoded frames, since a decoder keeps only a few
 *   frames before it stalls.
 * - `sound`: ADTS AAC decoded by WebCodecs (no description = ADTS) and scheduled on Web Audio `LEAD` s ahead, which OBS takes
 *   as the source's audio (`reroute_audio`). A chunk landing late restarts the schedule; queued audio past what the last
 *   second's jitter needed is shed a chunk a second (a burst had left 70–110 ms queued against the 30 ms aim, measured), and
 *   past `AHEAD` s at once, so a Wi-Fi stall never becomes lasting delay. A browser plays none before a click.
 * - `echoes`: what this computer plays; a browser on it playing that again would be heard again, and so on. OBS takes it unheard.
 */
export const feedPage = ({ sound, echoes }: { sound: boolean; echoes: boolean }) => `<!doctype html>
<html>
<head>
<meta charset="utf-8"><meta name="color-scheme" content="dark"><title>hwio</title><link rel="icon" href="data:,">
<style>
body { margin: 0; overflow: hidden }
canvas { width: 100vw; height: 100vh; object-fit: contain; display: block }
[hidden] { display: none }
button { position: fixed; inset: 0; border: 0; background: none; font: 14px system-ui; cursor: pointer }
</style>
</head>
<body>
<canvas hidden></canvas>
<button hidden>click to hear</button>
<script>
const SOUND = ${sound}, ECHOES = ${echoes} && !('obsstudio' in window), LEAD = 0.03, AHEAD = 0.15, GONE_MS = 3000
document.title = new URLSearchParams(location.search).get('feed')
const canvas = document.querySelector('canvas'), button = document.querySelector('button')
const context = canvas.getContext('2d', { alpha: false })
const log = (line) => fetch('/log' + location.search, { method: 'POST', body: String(line) }).catch(() => {})
${CODEC_SCRIPT}let decoder, codec, waitKey = true, audio, playAt = 0, slack = Infinity, since = 0, gone
const paint = (frame) => {
  if (canvas.width !== frame.displayWidth || canvas.height !== frame.displayHeight) {
    canvas.width = frame.displayWidth
    canvas.height = frame.displayHeight
  }
  context.drawImage(frame, 0, 0)
  frame.close()
  canvas.hidden = false
  clearTimeout(gone)
  gone = undefined
}
const hear = () => {
  audio = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 })
  audio.onstatechange = () => { button.hidden = audio.state === 'running' }
  audio.onstatechange()
}
if (ECHOES) {
  button.textContent = 'this computer already plays it: playing it here too would echo'
  button.disabled = true
  button.hidden = false
} else if (SOUND) hear()
button.onclick = () => audio.resume()
const play = (data) => {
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
const start = () => {
  if (decoder && decoder.state !== 'closed') decoder.close()
  codec = undefined
  waitKey = true
  decoder = new (SOUND ? AudioDecoder : VideoDecoder)({
    output: SOUND ? play : paint,
    error: (error) => { log('decoder: ' + error.message); start() },
  })
}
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
const reset = () => {
  queue = []
  clearTimeout(timer)
  timer = undefined
  last = 0
  gone ??= setTimeout(() => { canvas.hidden = true }, GONE_MS)
  start()
}
const decode = (key, timestamp, unit) => {
  if (SOUND) {
    // An ADTS header's channel count.
    if (!codec) decoder.configure({ codec: codec = 'mp4a.40.2', sampleRate: 48000, numberOfChannels: (unit[2] & 1) << 2 | unit[3] >> 6 })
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
let socket
// Off show, in any of its owner's scenes, a page reads nothing: its device stops, and no copy of a feed is decoded unseen. A browser's hidden tab still plays its sound.
const away = () => ECHOES || (document.hidden && (!SOUND || 'obsstudio' in window))
const open = () => {
  if (socket || away()) return
  socket = new WebSocket('ws://' + location.host + '/ws' + location.search)
  socket.binaryType = 'arraybuffer'
  socket.onmessage = ({ data }) => {
    if (data.byteLength === 0) return reset()
    const view = new DataView(data)
    const key = view.getUint8(0) === 1, timestamp = view.getFloat64(1), unit = new Uint8Array(data, ${HEADER_BYTES})
    later(view.getFloat64(9), () => decode(key, timestamp, unit))
  }
  socket.onclose = () => { socket = undefined; reset(); setTimeout(open, 500) }
}
start()
open()
document.onvisibilitychange = () => { if (away()) socket?.close(); else open() }
</script>
</body>
</html>
`

/** Every feed of a running `hwio up` in one page (`/wall`, once a second), and what each device offers (`/devices`), a click turning any on or off. Its tiles are `passive`: watching the wall starts nothing. */
export const WALL_PAGE = `<!doctype html>
<html>
<head>
<meta charset="utf-8"><meta name="color-scheme" content="dark"><meta name="viewport" content="width=device-width"><title>hwio</title><link rel="icon" href="data:,">
<style>
body { margin: 1rem; font: 14px system-ui }
main { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fit, minmax(min(100%, 22rem), 1fr)) }
figure { margin: 0 }
iframe { width: 100%; aspect-ratio: 16 / 9; border: 0; border-radius: 6px; background: #8882 }
figcaption { margin-top: 0.3rem; overflow-wrap: anywhere }
section { margin-top: 1.5rem; display: grid; gap: 0.5rem }
section div { display: flex; flex-wrap: wrap; gap: 0.4rem; align-items: baseline }
button { font: inherit; padding: 0.2rem 0.7rem; border: 1px solid #8886; border-radius: 99px; background: none; cursor: pointer }
button[aria-pressed=true] { background: #2a7 ; color: #000 }
a { color: inherit }
small { opacity: 0.7 }
</style>
</head>
<body>
<main></main>
<section></section>
<small id="note"></small>
<script>
const main = document.querySelector('main'), section = document.querySelector('section'), note = document.querySelector('#note')
const el = (tag, props, ...children) => { const node = Object.assign(document.createElement(tag), props); node.append(...children); return node }
const at = (spec) => '/?feed=' + encodeURIComponent(spec)
const ask = async (path, body) => {
  const answer = await fetch(path, body && { method: 'POST', body: JSON.stringify(body) })
  if (!answer.ok) throw new Error(await answer.text())
  return answer.json()
}
const say = (error) => { note.textContent = error ? error.message : '' }
const tiles = new Map(), buttons = new Map()
const tileOf = (spec) => {
  const text = el('small')
  const tile = el('figure', {}, el('iframe', { src: at(spec) + '&passive', title: spec }),
    el('figcaption', {}, el('a', { href: at(spec), textContent: spec }), ' ', text))
  tiles.set(spec, { tile, text })
  main.append(tile)
  return tiles.get(spec)
}
const buttonOf = (spec, stream) => {
  const button = el('button', { textContent: stream, onclick: () => ask('/feeds', { feeds: [spec], to: button.ariaPressed !== 'true' }).then(() => say(), say) })
  button.ariaPressed = 'false'
  buttons.set(spec, button)
  return button
}
const look = async () => {
  const feeds = await ask('/wall')
  const showing = new Set(feeds.filter(({ state }) => state !== 'off').map(({ spec }) => spec))
  for (const [spec, { tile }] of tiles) if (!showing.has(spec)) { tile.remove(); tiles.delete(spec) }
  for (const { spec, text } of feeds) if (showing.has(spec)) (tiles.get(spec) ?? tileOf(spec)).text.textContent = text
  const on = new Set(feeds.filter((feed) => feed.on).map(({ spec }) => spec))
  for (const [spec, button] of buttons) button.ariaPressed = String(on.has(spec))
}
let down = false
const watch = async () => {
  const lost = await look().then(() => false, () => true)
  if (lost !== down) say(lost && new Error('hwio up is not answering'))
  down = lost
  setTimeout(watch, 1000)
}
watch()
ask('/devices').then((devices) => section.replaceChildren(...devices.map(({ device, streams }) =>
  el('div', {}, device, ...streams.map((stream) => buttonOf(device + ':' + stream, stream))))), say)
</script>
</body>
</html>
`
