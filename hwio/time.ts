import { createSocket } from 'node:dgram'
import { lookup } from 'node:dns/promises'
import * as R from 'remeda'
import type { OptionShape } from './steer'

const MS_PER_S = 1000
/** Seconds from NTP's year 1900 to Unix's 1970. */
const NTP_TO_UNIX_S = 2_208_988_800
const NTP_PORT = 123
/** How long a time server has to answer: ten of the round trip measured to time.nist.gov (108 ms). */
const ANSWER_MS = 1000
/** An NTP packet (RFC 5905, figure 8): the bytes each field starts at. */
const AT = { stratum: 1, rootDelay: 4, rootDispersion: 8, origin: 24, received: 32, sent: 40, end: 48 }

/** `--time`: where true time is asked. */
export const TIME_OPTION = {
	default: 'time.nist.gov,time.cloudflare.com',
	pattern: /^[\w.-]+(?::\d+)?(?:,[\w.-]+(?::\d+)?)*$/,
	expected: 'time servers as host[:port], comma-separated, or none',
	help: "the NTP servers true time (UTC) is checked against, the surest answer standing; none = this computer's own clock, unchecked, as when no server answers",
} as const satisfies OptionShape

/** How far true UTC is from this computer's clock (UTC = clock + `offsetMs`), how far off that can be, and who said so. */
export type TimeCheck = { offsetMs: number; errorMs: number; source: string }

/** This computer's clock, ms since 1970, finer than `Date.now()`'s whole ms. */
export const systemMs = () => performance.timeOrigin + performance.now()

/** The question an NTP client asks (version 4, mode 3), stamped `sentMs` so its answer can be told from another's. */
export const timeRequest = (sentMs: number) => {
	const packet = new DataView(new ArrayBuffer(AT.end))
	packet.setUint8(0, 0x23)
	packet.setUint32(AT.sent, Math.floor(sentMs / MS_PER_S) + NTP_TO_UNIX_S)
	packet.setUint32(AT.sent + 4, ((sentMs % MS_PER_S) / MS_PER_S) * 2 ** 32)
	return new Uint8Array(packet.buffer, packet.byteOffset, packet.byteLength)
}

/**
 * What a server's answer to `request` says of this computer's clock, the answer landing at `receivedMs` on it; undefined for anything but an answer to it from a server that knows the time.
 * - `errorMs` is the most the offset can be off: half the round trip, plus half the server's own path to its reference and how far that has drifted (RFC 5905, root distance).
 */
export const readTime = (reply: Uint8Array, request: Uint8Array, receivedMs: number) => {
	if (reply.byteLength < AT.end) return
	const [asked, packet] = [request, reply].map(
		(bytes) => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength),
	)
	if (!asked || !packet) return
	const isAnswer = [0, 4].every((byte) => packet.getUint32(AT.origin + byte) === asked.getUint32(AT.sent + byte))
	// Stratum 0 is a server refusing: it has no time, or wants fewer questions.
	if (!isAnswer || packet.getUint8(AT.stratum) === 0) return
	const ms = (at: number) => (packet.getUint32(at) - NTP_TO_UNIX_S + packet.getUint32(at + 4) / 2 ** 32) * MS_PER_S
	const short = (at: number) => (packet.getUint32(at) / 2 ** 16) * MS_PER_S
	const sentMs = (asked.getUint32(AT.sent) - NTP_TO_UNIX_S + asked.getUint32(AT.sent + 4) / 2 ** 32) * MS_PER_S
	const [serverGotMs, serverSentMs] = [ms(AT.received), ms(AT.sent)]
	const roundTripMs = receivedMs - sentMs - (serverSentMs - serverGotMs)
	return {
		offsetMs: (serverGotMs - sentMs + (serverSentMs - receivedMs)) / 2,
		errorMs: roundTripMs / 2 + short(AT.rootDelay) / 2 + short(AT.rootDispersion),
	}
}

/** One asking of several servers: the surest answer so far, and each server still out, told when a surer one comes. */
type Round = { best?: TimeCheck; out: Set<() => void> }

/** One server asked once, its answer kept in `round` when the surest. Its address is found first, so the search never counts as the question's trip there. */
const ask = async (server: string, round: Round) => {
	const [host = server, port] = server.split(':', 2)
	const found = await lookup(host, 4).catch(R.doNothing())
	if (!found) return
	return new Promise<void>((resolve) => {
		const socket = createSocket('udp4')
		const sentMs = systemMs()
		const request = timeRequest(sentMs)
		const waiting: { timer?: Timer } = {}
		const done = () => {
			clearTimeout(waiting.timer)
			round.out.delete(wait)
			socket.close()
			resolve()
		}
		// An answer's error is at least half its trip: a server still out after twice the surest answer's error can't better it (a silent time.nist.gov made one reading take 1140 ms, now 160, measured).
		const wait = () => {
			clearTimeout(waiting.timer)
			const longestMs = Math.min(ANSWER_MS, 2 * (round.best?.errorMs ?? Infinity))
			waiting.timer = setTimeout(done, longestMs - (systemMs() - sentMs))
		}
		round.out.add(wait)
		wait()
		socket.on('error', done)
		socket.on('message', (reply) => {
			const read = readTime(reply, request, systemMs())
			if (!read) return
			done()
			if (read.errorMs >= (round.best?.errorMs ?? Infinity)) return
			round.best = { ...read, source: server }
			for (const other of round.out) other()
		})
		socket.send(request, Number(port ?? NTP_PORT), found.address)
	})
}

/** What the surest of `servers` (`host[:port]`, NTP) says of this computer's clock; undefined when none is asked or none answers, which leaves that clock unchecked. */
export const checkTime = async (servers: readonly string[]) => {
	const round: Round = { out: new Set() }
	await Promise.all(servers.map(async (server) => ask(server, round)))
	return round.best
}

/** `--time`'s value as the servers it names. */
export const timeServers = (option: string) => (option === 'none' ? [] : option.split(','))

/** How fast a clock may run off true time, 15 parts in a million: by that much an answer's error grows as it ages (RFC 5905, PHI). */
const DRIFT = 15e-6
/** The longest a clock goes unasked: NTP's own default ceiling between two questions (RFC 5905, 2^10 s). */
const ASK_AGAIN_MS = 1_024_000

/** True time for as long as a program runs: `--time`'s servers asked now and every `ASK_AGAIN_MS`, a silent or failed round leaving the last answer to age. Until `close`. */
export const trueClock = (option: string) => {
	const servers = timeServers(option)
	const round = async () => ({ check: await checkTime(servers), askedMs: performance.now() })
	let last: Awaited<ReturnType<typeof round>> = { check: undefined, askedMs: 0 }
	const asked = round().then((first) => {
		last = first
	})
	// Handled here, so that failing before a reader awaits it is no unhandled rejection; that reader still gets it.
	void asked.catch(R.doNothing())
	const asking = setInterval(() => {
		void round()
			.then((next) => {
				if (next.check) last = next
			})
			.catch(R.doNothing())
	}, ASK_AGAIN_MS)
	return {
		/** `--time`, for a program on another computer to ask the same. */
		option,
		/** Settles once the servers have first answered, or not; `at` before then is unchecked. */
		asked,
		/** `ms` on this computer's clock (`systemMs`), itself known within `withinMs`, as true time: `errorMs` is how far off it can be, absent while unchecked. */
		at: (ms: number, withinMs = 0) => {
			const { check, askedMs } = last
			const errorMs = check && check.errorMs + (performance.now() - askedMs) * DRIFT + withinMs
			return {
				at: new Date(ms + (check?.offsetMs ?? 0)).toISOString(),
				...(errorMs !== undefined && { errorMs: Math.round(errorMs * 10) / 10 }),
			}
		},
		/** `at`'s way back: when a moment it dated was, on `performance.now()`'s clock, ms. */
		whenMs: (at: string) => Date.parse(at) - (last.check?.offsetMs ?? 0) - performance.timeOrigin,
		close: () => clearInterval(asking),
	}
}
export type TrueClock = ReturnType<typeof trueClock>

/** `hwio time`'s words: true UTC, and how sure. */
export const formatTime = (check: TimeCheck | undefined, nowMs: number) =>
	check
		? `${new Date(nowMs + check.offsetMs).toISOString()} ±${check.errorMs.toFixed(1)} ms (${check.source}); this computer's clock is ${Math.abs(check.offsetMs).toFixed(1)} ms ${check.offsetMs < 0 ? 'ahead' : 'behind'}`
		: `${new Date(nowMs).toISOString()}, unchecked: this computer's own clock, with no time server's answer`
