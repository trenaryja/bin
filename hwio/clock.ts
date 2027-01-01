import { z } from 'zod'
import { endedWithin, STOP_GRACE_MS } from './driver'

const NS_PER_MS = 1_000_000
const US_PER_MS = 1000
const MS_PER_S = 1000

const nsOf = (ms: number) => Math.round(ms * NS_PER_MS)

/** The server's clock line (`HwioServer.clock`): stdin `clock <id>` -> stdout `clock <id> <boot ns> <monotonic ns>`, the phone's boot clock (`SystemClock.elapsedRealtimeNanos`) its streams' PTS are stamped on and its monotonic one (`System.nanoTime`), which a camera that misclaims its clock stamps on. `hwio cat --clock` answers the same for a computer, on stderr. */
export const CLOCK = {
	ask: (id: number) => `clock ${id}`,
	/** The reply to a line that asks, from a computer's clocks at `nowMs`; anything else -> undefined. */
	answer: (line: string, { offsetMs, monotonicOffsetMs }: ClockOffset, nowMs: number) => {
		const [, id] = /^clock (\d+)$/.exec(line) ?? []
		return id && `clock ${id} ${nsOf(nowMs - offsetMs)} ${nsOf(nowMs - monotonicOffsetMs)}`
	},
	/** A reply -> the ping it answers and the phone's clock in ms; anything else -> undefined. */
	reply: (line: string) => {
		const [, id, boot, monotonic] = /^clock (\d+) (\d+) (\d+)$/.exec(line) ?? []
		return id && boot && monotonic
			? { id: Number(id), phoneMs: Number(boot) / NS_PER_MS, monotonicMs: Number(monotonic) / NS_PER_MS }
			: undefined
	},
}

/** One ping: when it left and came back on this Mac's clock, and the phone's boot and monotonic clocks in between, all ms. */
export type ClockSample = { sentMs: number; receivedMs: number; phoneMs: number; monotonicMs: number }
/** The phone's clocks on this Mac's: Mac ms = boot ms + `offsetMs` = monotonic ms + `monotonicOffsetMs`, off by at most `errorMs` (half the round trip they rest on). */
export type ClockOffset = { offsetMs: number; monotonicOffsetMs: number; errorMs: number }

/** Pings per round: the shortest of 5 round trips stands, each one short stdin line and one stdout line; how far a sixth would tighten it is not measured (the phones' adb round-trip spread is unknown). */
export const CLOCK_PINGS = 5
/** How often a live server's clock is pinged again. */
export const CLOCK_EVERY_MS = 30_000
/** How far back samples count toward the offset: three rounds, so one slowed by a Wi-Fi burst leaves two; a ±50 ppm clock (the usual quartz spec; these phones' drift is not measured) moves 4.5 ms in it, under a 60 fps frame. */
const CLOCK_WINDOW_MS = 3 * CLOCK_EVERY_MS

/** The phone's clock on this Mac's from the ping with the shortest round trip among those `CLOCK_WINDOW_MS` before the newest: its midpoint is off by at most half its round trip, whichever way the delay fell. */
export const clockOffset = (samples: readonly ClockSample[]): ClockOffset | undefined => {
	const newest = Math.max(...samples.map(({ receivedMs }) => receivedMs))
	const rtt = ({ sentMs, receivedMs }: ClockSample) => receivedMs - sentMs
	const best = samples
		.filter(({ receivedMs }) => receivedMs >= newest - CLOCK_WINDOW_MS)
		.reduce<ClockSample | undefined>((kept, sample) => (kept && rtt(kept) <= rtt(sample) ? kept : sample), undefined)
	if (!best) return undefined
	const midpoint = (best.sentMs + best.receivedMs) / 2
	return { offsetMs: midpoint - best.phoneMs, monotonicOffsetMs: midpoint - best.monotonicMs, errorMs: rtt(best) / 2 }
}

/** A live server's clock pings: `round` sends `CLOCK_PINGS` one after another, each once the last is answered (a lost reply ends the round, the next starts afresh), so a reply is never paired with the wrong ping; `heard` takes each stdout line and says whether it was a reply. `send` writes a stdin line, `now` reads this Mac's clock in ms. */
export const clockPings = ({ send, now }: { send: (line: string) => void; now: () => number }) => {
	let samples: ClockSample[] = []
	let offset: ClockOffset | undefined
	let id = 0
	let waiting: { id: number; sentMs: number; left: number } | undefined
	const asking = new Set<() => void>()
	const ping = (left: number) => {
		id++
		waiting = { id, sentMs: now(), left }
		send(CLOCK.ask(id))
	}
	return {
		round: () => ping(CLOCK_PINGS),
		heard: (line: string) => {
			const reply = CLOCK.reply(line)
			if (!reply) return false
			for (const answered of asking) answered()
			const answered = waiting
			if (answered?.id !== reply.id) return true
			const sample = {
				sentMs: answered.sentMs,
				receivedMs: now(),
				phoneMs: reply.phoneMs,
				monotonicMs: reply.monotonicMs,
			}
			samples = [...samples.filter(({ receivedMs }) => receivedMs >= sample.receivedMs - CLOCK_WINDOW_MS), sample]
			offset = clockOffset(samples)
			waiting = undefined
			if (answered.left > 1) ping(answered.left - 1)
			return true
		},
		/** Whether the server answers a ping sent now within `withinMs`; a round under way starts afresh at the next `round`. */
		answers: (withinMs: number) =>
			new Promise<boolean>((done) => {
				const settle = (answered: boolean) => () => {
					clearTimeout(timer)
					asking.delete(heard)
					done(answered)
				}
				const [heard, timer] = [settle(true), setTimeout(settle(false), withinMs)]
				asking.add(heard)
				ping(1)
			}),
		/** Kept from the last reply, so reading it per frame costs nothing. */
		offset: () => offset,
	}
}

/** A child told by stdin lines, its clock pinged (`clockPings`) every `CLOCK_EVERY_MS` until it is closed or exits: `send` writes one line, none after that. */
export const clockedChild = (child: Pick<Bun.Subprocess<'pipe'>, 'stdin' | 'exited' | 'exitCode' | 'kill'>) => {
	let open = true
	const send = (line: string) => {
		if (!open || child.exitCode !== null) return
		void child.stdin.write(`${line}\n`)
		void child.stdin.flush()
	}
	const clock = clockPings({ send, now: () => performance.now() })
	const pinging = setInterval(clock.round, CLOCK_EVERY_MS)
	/** No line or ping from here on; stdin stays open. */
	const hush = () => {
		open = false
		clearInterval(pinging)
	}
	void child.exited.finally(hush)
	/** Closes stdin, which ends hwio's server on a phone and `hwio cat` on a computer. */
	const close = async () => {
		hush()
		await child.stdin.end()
	}
	/** `close`, then kills a child still running `STOP_GRACE_MS` later. */
	const stop = async () => {
		await close()
		await endedWithin(child, STOP_GRACE_MS)
		child.kill()
	}
	return { send, clock, hush, close, stop }
}

/** PTS is a 33-bit count of a 90 kHz clock: it wraps every 2^33 / 90 000 s, ~26.5 h. */
const PTS_WRAP_US = (2 ** 33 * 100) / 9

/** A frame's PTS (µs, wrapped) -> when it was captured on the phone's clock in ms: the unwrapping nearest `phoneNowMs`, which holds while frames arrive within 13 h of capture. */
export const captureMs = (ptsUs: number, phoneNowMs: number) =>
	(ptsUs + Math.round((phoneNowMs * US_PER_MS - ptsUs) / PTS_WRAP_US) * PTS_WRAP_US) / US_PER_MS

/** Glass to Mac: a frame's arrival on this Mac's clock less its capture time mapped onto it, ms. */
export const latencyMs = (ptsUs: number, arrivalMs: number, { offsetMs }: ClockOffset) =>
	arrivalMs - (captureMs(ptsUs, arrivalMs - offsetMs) + offsetMs)

/** Which phone clock a feed's frames are stamped on: the boot clock every Pixel claims, or the monotonic one a Pixel 4 XL's cameras really use (131 s behind, measured). */
type Domain = 'boot' | 'monotonic'

/** The longest a frame may take from glass to Mac for its clock to be taken as the one it is stamped on: measured 116 to 300 ms on the 7 Pro and 5a, against the 131 s the 4 XL's wrong clock reads. */
const PLAUSIBLE_LATENCY_MS = 1000

/** A feed's glass-to-Mac latency over its last frames, ms: median, 95th percentile, and how far the clock mapping under them may be off. `guessed`: which of its device's clocks stamps them is not known, so all of it may be off by the gap between the two. */
export const Latency = z.object({
	p50: z.number(),
	p95: z.number(),
	error: z.number(),
	guessed: z.boolean().optional(),
})
export type Latency = z.infer<typeof Latency>

/** The window latency percentiles are taken over: 300 frames at 30 fps, 150 at the 15 fps a hot Pixel 5a held (measured), 7 of them above its p95; long enough to ride out a Wi-Fi burst, short enough to show a change within seconds. */
const LATENCY_WINDOW_MS = 10_000

const DOMAINS: readonly Domain[] = ['boot', 'monotonic']

/** How a frame reads: on `domain`, `ms` late. `open`: counted on the clock from before its stream restarted. `guessed`: on the least late of two clocks, neither plausible, with none known before. */
type Read = { domain: Domain; ms: number; open: boolean; guessed: boolean }

/** Below zero within the clock error reads 0, as no frame lands before its capture. */
const readAs = (domain: Domain, ms: number, doubt: Partial<Pick<Read, 'open' | 'guessed'>> = {}): Read => ({
	domain,
	ms: Math.max(0, ms),
	open: false,
	guessed: false,
	...doubt,
})

/** Why a feed's readings can't be dated, or may be dated wrong, in the words its stream says it (`latencyBook`'s `doubt`). */
const DOUBTS = {
	unanswered:
		'its readings are held back: its device has answered no clock ping, so no moment in its picture is known for them; start the stream again to ping it afresh',
	ahead:
		'its readings are held back: its frames are stamped later than either of its device’s clocks reads as they arrive, so no moment in its picture is known for them; start the stream again',
	guessed: `its readings are dated by a guessed clock and may be out of step with its picture: no frame since its stream started has landed within ${PLAUSIBLE_LATENCY_MS} ms of its capture, which is what tells which of its device’s clocks stamps it; a steadier link settles it`,
}

const offsetIn = (domain: Domain, { offsetMs, monotonicOffsetMs }: ClockOffset) =>
	domain === 'boot' ? offsetMs : monotonicOffsetMs

const readIn = (domain: Domain, ptsUs: number, arrivalMs: number, clock: ClockOffset) =>
	latencyMs(ptsUs, arrivalMs, { ...clock, offsetMs: offsetIn(domain, clock) })

/** The clocks a frame reads no earlier than its capture on, least late first; one where the two agree within the clock error (a computer's), as there is nothing to tell apart. */
const sinceCapture = (ptsUs: number, arrivalMs: number, clock: ClockOffset) =>
	(Math.abs(clock.offsetMs - clock.monotonicOffsetMs) > clock.errorMs ? DOMAINS : DOMAINS.slice(0, 1))
		.map((domain) => ({ domain, ms: readIn(domain, ptsUs, arrivalMs, clock) }))
		.filter(({ ms }) => ms >= -clock.errorMs)
		.toSorted((a, b) => a.ms - b.ms)

/** Nearest-rank percentile `p` (0–1) of `sorted`, ascending and non-empty. */
const percentile = (sorted: readonly number[], p: number) => sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? 0

/**
 * Each feed's frame latencies (`latencyMs`) over `LATENCY_WINDOW_MS`, by feed name; `of` reads a feed's rolling `Latency`, undefined once none landed within the window.
 * - A feed's clock is decided by its first frame that reads plausibly, 0 to `PLAUSIBLE_LATENCY_MS`, under one of the phone's clocks: the camera's claimed clock can't be trusted, so that clock, the smaller latency when both fit, becomes the feed's
 * - Before that, a frame that reads after its capture on one clock only can't be on the other, which decides it too; on both, it is counted on the least late one as a guess, which a plausible frame replaces
 * - The clock outlasts the window: a feed's readings go on while its picture is gone
 * - A late frame on the feed's clock is counted at its lateness there, however it reads on the other: congestion delays a frame by any amount, so lateness alone never moves a feed
 * - A frame reading before its capture beyond the clock mapping's error can't be on the feed's clock: it moves the feed to the other clock when it fits there (a stream restarted from the monotonic clock onto the boot clock reads the gap below zero), else it is never counted; within that error it reads 0
 * - `restarted` says a feed's stream started afresh, where its clock may have changed (a camera straight to its encoder is stamped monotonic by default): until a frame fits a clock the feed's stays open, kept while it fits, else moved to the other where that fits or is the only one read after capture
 */
export const latencyBook = () => {
	const feeds = new Map<
		string,
		Omit<Read, 'ms'> & { restarted: boolean; frames: { atMs: number; ms: number }[]; errorMs: number }
	>()
	/** Feeds whose latest frames gave their readings no date, and since when. */
	const undated = new Map<string, { why: 'unanswered' | 'ahead'; sinceMs: number; atMs: number }>()
	const recent = (name: string, nowMs: number) => {
		const entry = feeds.get(name)
		const cut = entry?.frames.findIndex(({ atMs }) => atMs >= nowMs - LATENCY_WINDOW_MS) ?? -1
		entry?.frames.splice(0, cut === -1 ? entry.frames.length : cut)
		return entry
	}
	/** How a frame of `name` reads; undefined when its phone's clock is unknown or it fits no clock and reads before its capture. */
	const reading = (name: string, ptsUs: number, arrivalMs: number, clock: ClockOffset | undefined) => {
		if (!clock) return
		const entry = recent(name, arrivalMs)
		const readable = sinceCapture(ptsUs, arrivalMs, clock)
		const fits = readable.filter(({ ms }) => ms <= PLAUSIBLE_LATENCY_MS)
		const [least, more] = readable
		if (!entry || entry.guessed) {
			const [first] = fits
			if (first) return readAs(first.domain, first.ms)
			return least && readAs(least.domain, least.ms, { guessed: Boolean(more) })
		}
		const kept = fits.find(({ domain }) => domain === entry.domain)
		if (kept) return readAs(kept.domain, kept.ms)
		const keptMs = readIn(entry.domain, ptsUs, arrivalMs, clock)
		const other = fits.find(({ domain }) => domain !== entry.domain)
		if (other && (entry.open || keptMs < -clock.errorMs)) return readAs(other.domain, other.ms)
		if (entry.open && least && !more) return readAs(least.domain, least.ms)
		return keptMs > 0 ? readAs(entry.domain, keptMs, { open: entry.open }) : undefined
	}
	const noteUndated = (name: string, atMs: number, clock: ClockOffset | undefined) => {
		const entry = feeds.get(name)
		// A clock decided since the stream started still dates its readings, whatever one frame reads.
		if (clock && entry && !entry.restarted) return
		const why = clock ? 'ahead' : 'unanswered'
		const was = undated.get(name)
		undated.set(name, { why, sinceMs: was?.why === why ? was.sinceMs : atMs, atMs })
	}
	return {
		/** A frame's glass-to-Mac latency on the clock its feed is on (`reading`), the one mapping every capture-time reading goes through; undefined while its phone's clock is unknown, or when it fits no clock and reads before its capture. */
		age: (name: string, ptsUs: number, arrivalMs: number, clock: ClockOffset | undefined) =>
			reading(name, ptsUs, arrivalMs, clock)?.ms,
		heard: (name: string, ptsUs: number, arrivalMs: number, clock: ClockOffset | undefined) => {
			const read = reading(name, ptsUs, arrivalMs, clock)
			if (!read || !clock) return void noteUndated(name, arrivalMs, clock)
			undated.delete(name)
			const { ms, ...on } = read
			const entry = feeds.get(name)
			// A guess given up leaves nothing measured on its clock.
			const frames = !entry || (entry.guessed && entry.domain !== on.domain) ? [] : entry.frames
			frames.push({ atMs: arrivalMs, ms })
			feeds.set(name, { ...on, restarted: false, frames, errorMs: clock.errorMs })
		},
		/** What to take from this Mac's clock, ms, for the clock feed `name`'s frames are stamped on; undefined while its phone's clock is unknown or no frame since its stream started has been counted. */
		offsetMs: (name: string, clock: ClockOffset | undefined) => {
			const entry = feeds.get(name)
			return clock && entry && !entry.restarted ? offsetIn(entry.domain, clock) : undefined
		},
		/** Why feed `name`'s readings are held back or may be dated wrong; undefined while neither, and until frames have gone undated for `PLAUSIBLE_LATENCY_MS`, long past a ping's answer (50 ms over Wi-Fi, measured). */
		doubt: (name: string) => {
			const stuck = undated.get(name)
			if (stuck) return stuck.atMs - stuck.sinceMs > PLAUSIBLE_LATENCY_MS ? DOUBTS[stuck.why] : undefined
			const entry = feeds.get(name)
			return entry && !entry.restarted && (entry.guessed || entry.open) ? DOUBTS.guessed : undefined
		},
		/** Feed `name`'s stream started afresh (its phone connection dropped and came back): its next frames may sit on the other clock. Its window's frames still count. */
		restarted: (name: string) => {
			undated.delete(name)
			const entry = feeds.get(name)
			if (!entry) return
			entry.open = true
			entry.restarted = true
		},
		of: (name: string, nowMs: number): Latency | undefined => {
			const entry = recent(name, nowMs)
			if (!entry || entry.frames.length === 0) return
			const sorted = entry.frames.map(({ ms }) => ms).toSorted((a, b) => a - b)
			return {
				p50: Math.round(percentile(sorted, 0.5)),
				p95: Math.round(percentile(sorted, 0.95)),
				error: Math.round(entry.errorMs),
				...((entry.guessed || entry.open) && { guessed: true }),
			}
		},
	}
}

/** `ls`'s words for a feed's latency: `latency 150 ms (p95 190, ±4)`, ending `, on a guessed clock)` while `guessed`. */
export const describeLatency = ({ p50, p95, error, guessed }: Latency) =>
	`latency ${p50} ms (p95 ${p95}, ±${error}${guessed ? ', on a guessed clock' : ''})`

/** How often the shared delay is reconsidered: half `LATENCY_WINDOW_MS`, so each look at the feeds' p95 holds at least half new frames, and a delay that moved every frame would pump the picture. */
export const SYNC_EVERY_MS = LATENCY_WINDOW_MS / 2

/** The delay `aligned` feeds share: the slowest feed's p95 plus one frame (`frameMs`), the spread the bar allows. `current` stays unless `wanted` is more than a frame away, so jitter within a frame never moves it. */
export const nextTarget = ({ current, wanted, frameMs }: { current?: number; wanted: number; frameMs: number }) =>
	current === undefined || Math.abs(wanted - current) > frameMs ? wanted : current

/** What `--sync aligned` does: one shared delay, `nextTarget` of the live aligned feeds' p95 (`p95s` at `nowMs`), looked at every `SYNC_EVERY_MS`; `hold` says how long a frame waits to land at it. A frame already past it is shown at once and counted; each look logs the delay when it moved and the frames counted since. */
export const alignment = ({
	frameMs,
	p95s,
	log,
}: {
	frameMs: number
	p95s: (nowMs: number) => readonly number[]
	log: (line: string) => void
}) => {
	let target: number | undefined
	let lookedAt = -Infinity
	const late = new Map<string, number>()
	const look = (nowMs: number) => {
		const peers = p95s(nowMs)
		if (peers.length === 0) return
		const next = nextTarget({ current: target, wanted: Math.max(...peers) + frameMs, frameMs })
		lookedAt = nowMs
		if (next !== target) log(`sync: feeds aligned at ${Math.round(next)} ms glass to screen`)
		target = next
		for (const [name, count] of late) log(`sync: ${count} frames of ${name} came past it and showed at once`)
		late.clear()
	}
	return {
		/** Ms a frame of feed `name`, `ageMs` old on arrival at `nowMs`, waits so it lands at the shared delay: 0 while none is known or when it is past. */
		hold: (name: string, ageMs: number, nowMs: number) => {
			if (target === undefined || nowMs - lookedAt >= SYNC_EVERY_MS) look(nowMs)
			const wait = (target ?? ageMs) - ageMs
			if (wait < 0) late.set(name, (late.get(name) ?? 0) + 1)
			return Math.max(0, wait)
		},
	}
}

/** One frame at `fps`, ms: the spread `--sync aligned` aims within. */
export const frameMs = (fps: number) => MS_PER_S / fps

/** How long a frame of `name` waits under `shared`: its age from `book.age`, so the hold and `ls` read one clock decision; 0 (shown at once) while it reads on no clock. */
export const holdOf = (
	book: Pick<ReturnType<typeof latencyBook>, 'age'>,
	shared: Pick<ReturnType<typeof alignment>, 'hold'>,
	{ name, ptsUs, atMs, clock }: { name: string; ptsUs: number; atMs: number; clock: ClockOffset | undefined },
) => {
	const age = book.age(name, ptsUs, atMs, clock)
	return age === undefined ? 0 : shared.hold(name, age, atMs)
}

/** Whether a feed sets the shared delay of `--sync aligned`: a picture (not audio) of a phone set to `aligned` whose frames the hub times (`rate` known). */
export const isAligned = ({
	audio,
	sync,
	rate,
}: {
	audio: boolean
	sync: 'aligned' | 'fastest'
	rate: number | undefined
}) => !audio && isHeld({ sync, rate })

/** Whether a feed's frames wait for the shared delay: any feed of a phone set to `aligned` whose frames the hub times, so a mic lands with its picture instead of leading it. */
export const isHeld = ({ sync, rate }: { sync: 'aligned' | 'fastest'; rate: number | undefined }) =>
	sync === 'aligned' && rate !== undefined

/** The phone clock a viewer holds a feed's frames by: undefined (shown at once) unless the feed `isHeld` and its phone's clock is known. */
export const holdClock = (held: boolean, clock: ClockOffset | undefined) => (held ? clock : undefined)

/** `hold` answered once per frame of a feed (its `ptsUs`), however many viewers ask: the first answer stands, so a frame counts late once per feed and every viewer waits the same. Holds only the last frame of each feed. */
export const oncePerFrame = (hold: (name: string, ptsUs: number, atMs: number) => number) => {
	const last = new Map<string, { ptsUs: number; ms: number }>()
	return (name: string, ptsUs: number, atMs: number) => {
		const seen = last.get(name)
		if (seen?.ptsUs === ptsUs) return seen.ms
		const ms = hold(name, ptsUs, atMs)
		last.set(name, { ptsUs, ms })
		return ms
	}
}
