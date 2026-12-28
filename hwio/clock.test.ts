import { describe, expect, test } from 'bun:test'
import {
	alignment,
	captureMs,
	CLOCK,
	CLOCK_PINGS,
	clockOffset,
	clockPings,
	describeLatency,
	frameMs,
	holdClock,
	holdOf,
	isAligned,
	isHeld,
	latencyBook,
	latencyMs,
	nextTarget,
	oncePerFrame,
	SYNC_EVERY_MS,
} from './clock'

describe('CLOCK', () => {
	test('a reply names its ping and the phone boot and monotonic clocks in ms', () =>
		expect(CLOCK.reply('clock 7 123456789012345 99000000000')).toEqual({
			id: 7,
			phoneMs: 123_456_789.012345,
			monotonicMs: 99_000,
		}))
	test('any other line is no reply', () => {
		expect(CLOCK.reply('back 1920x1080 30fps 8Mbps rates=30')).toBeUndefined()
		expect(CLOCK.reply('clock 7 123456789012345')).toBeUndefined()
	})
	test('asks by id', () => expect(CLOCK.ask(3)).toBe('clock 3'))
})

describe('clockOffset', () => {
	test('none without a sample', () => expect(clockOffset([])).toBeUndefined())
	test('the shortest round trip wins; its midpoint maps the clocks, off by half its round trip', () =>
		expect(
			clockOffset([
				{ sentMs: 0, receivedMs: 40, phoneMs: 5000, monotonicMs: 4000 },
				{ sentMs: 100, receivedMs: 110, phoneMs: 5103, monotonicMs: 4103 },
				{ sentMs: 200, receivedMs: 260, phoneMs: 5220, monotonicMs: 4220 },
			]),
		).toEqual({ offsetMs: 105 - 5103, monotonicOffsetMs: 105 - 4103, errorMs: 5 }))
	test('a sample older than the window gives way, however short its round trip', () =>
		expect(
			clockOffset([
				{ sentMs: 0, receivedMs: 2, phoneMs: 1000, monotonicMs: 900 },
				{ sentMs: 100_000, receivedMs: 100_020, phoneMs: 101_000, monotonicMs: 100_900 },
			]),
		).toEqual({ offsetMs: 100_010 - 101_000, monotonicOffsetMs: 100_010 - 100_900, errorMs: 10 }))
})

const pinger = () => {
	const sent: string[] = []
	let time = 0
	const pings = clockPings({ send: (line) => void sent.push(line), now: () => time })
	return { sent, pings, at: (ms: number) => void (time = ms) }
}

describe('clockPings', () => {
	test('a round sends its pings one after another, each once the last is answered; the shortest round trip maps the clocks', () => {
		const { sent, pings, at } = pinger()
		// Each ping leaves as the last reply lands: round trips 10, 20, 1, 29, 40 ms; the 1 ms one saw the phone at 25.
		const received = [10, 30, 31, 60, 100]
		const phone = [0, 0, 25, 0, 0]
		pings.round()
		for (const [index, ms] of received.entries()) {
			at(ms)
			expect(pings.heard(`clock ${index + 1} ${(phone[index] ?? 0) * 1_000_000} 7000000`)).toBe(true)
		}
		expect(sent).toEqual(Array.from({ length: CLOCK_PINGS }, (_, index) => `clock ${index + 1}`))
		expect(pings.offset()).toEqual({ offsetMs: 30.5 - 25, monotonicOffsetMs: 30.5 - 7, errorMs: 0.5 })
	})
	test('a late reply to an earlier ping is never paired with the one waiting', () => {
		const { sent, pings, at } = pinger()
		pings.round()
		at(5000)
		pings.round()
		at(5001)
		expect(pings.heard('clock 1 999000000 5000000')).toBe(true)
		expect(pings.offset()).toBeUndefined()
		expect(sent).toEqual(['clock 1', 'clock 2'])
	})
	test('other stdout lines pass through', () => expect(pinger().pings.heard('ready')).toBe(false))
})

describe('latency', () => {
	const wrapUs = (2 ** 33 * 100) / 9
	test('capture time unwraps the 33-bit PTS against the phone clock', () => {
		expect(captureMs(1_000_000, 1100)).toBeCloseTo(1000)
		expect(captureMs(1_000_000, (wrapUs * 3 + 1_100_000) / 1000)).toBeCloseTo((wrapUs * 3 + 1_000_000) / 1000)
		// Captured just before a wrap, arriving just after it.
		expect(captureMs(wrapUs - 50_000, 100)).toBeCloseTo(-50)
	})
	test('glass to Mac is arrival less capture mapped onto the Mac clock', () =>
		expect(latencyMs(2_000_000, 7150, { offsetMs: 5000, monotonicOffsetMs: 0, errorMs: 3 })).toBeCloseTo(150))
	test('a rolling median and 95th percentile per feed, gone once frames stop', () => {
		const book = latencyBook()
		const clock = { offsetMs: 0, monotonicOffsetMs: -131_000, errorMs: 2.4 }
		for (let index = 0; index < 100; index++) book.heard('a back', 0, 50 + index / 10, clock)
		book.heard('a back', 0, 400, clock)
		expect(book.of('a back', 500)).toEqual({ p50: 55, p95: 60, error: 2 })
		expect(book.of('a back', 500 + 20_000)).toBeUndefined()
	})
	test('the 7 Pro reads on the boot clock', () => {
		const book = latencyBook()
		// 7 Pro: boot clock claimed and used; frame captured at 10 s boot, arriving 116 ms on, the monotonic clock 131 s behind.
		const clock = { offsetMs: 0, monotonicOffsetMs: 131_000, errorMs: 4 }
		book.heard('7 back', 10_000_000, 10_116, clock)
		expect(book.of('7 back', 10_200)).toEqual({ p50: 116, p95: 116, error: 4 })
	})
	test('the 4 XL claims the boot clock but stamps monotonic: its frames, 131 s off the boot clock, read on the monotonic one', () => {
		const book = latencyBook()
		const clock = { offsetMs: 0, monotonicOffsetMs: 131_000, errorMs: 4 }
		// Stamped 1 s on the monotonic clock, so captured at 132 s on the Mac's.
		book.heard('4xl wide', 1_000_000, 132_120, clock)
		book.heard('4xl wide', 1_030_000, 132_150, clock)
		expect(book.of('4xl wide', 132_200)).toEqual({ p50: 120, p95: 120, error: 4 })
	})
	test('a feed whose frames fit neither clock has no latency', () => {
		const book = latencyBook()
		book.heard('odd', 0, 50_000, { offsetMs: 0, monotonicOffsetMs: 10_000, errorMs: 4 })
		expect(book.of('odd', 50_000)).toBeUndefined()
	})
	test('once decided a feed stays on its clock through a slow frame', () => {
		const book = latencyBook()
		const clock = { offsetMs: 0, monotonicOffsetMs: 131_000, errorMs: 4 }
		book.heard('4xl', 1_000_000, 132_100, clock)
		book.heard('4xl', 1_100_000, 133_700, clock)
		expect(book.of('4xl', 133_800)).toEqual({ p50: 100, p95: 1600, error: 4 })
	})
	// 5a: the monotonic clock 37 737 s (deep sleep) behind the boot clock.
	const fiveA = { offsetMs: 0, monotonicOffsetMs: 37_737_000, errorMs: 4 }
	test('a feed decided on the monotonic clock that restarts onto the boot clock moves to it instead of reading hours negative', () => {
		const book = latencyBook()
		// Straight to its encoder: stamped 1 s on the monotonic clock, landing 300 ms after capture.
		book.heard('5a ultrawide', 1_000_000, 37_738_300, fiveA)
		// Restarted through the relay: stamped on the boot clock, 336 ms old on arrival.
		for (const atMs of [37_740_000, 37_740_033, 37_740_066]) book.heard('5a ultrawide', atMs * 1000, atMs + 336, fiveA)
		expect(book.of('5a ultrawide', 37_740_500)).toEqual({ p50: 336, p95: 336, error: 4 })
	})
	test('a feed decided on the boot clock whose stream restarts onto the monotonic clock moves to it instead of reading hours late', () => {
		const book = latencyBook()
		book.heard('5a ultrawide', 37_740_000_000, 37_740_336, fiveA)
		book.restarted('5a ultrawide')
		for (const ms of [5000, 5033, 5066]) book.heard('5a ultrawide', ms * 1000, ms + 37_737_000 + 300, fiveA)
		expect(book.of('5a ultrawide', 37_743_000)).toEqual({ p50: 300, p95: 336, error: 4 })
	})
	// A freshly rebooted phone: its boot clock 3 s ahead of its monotonic one, a gap a real lag can reach.
	const rebooted = { offsetMs: 0, monotonicOffsetMs: 3000, errorMs: 4 }
	test('a lag the size of the gap between the clocks is counted on the feed clock, not re-read on the other', () => {
		const book = latencyBook()
		book.heard('a back', 1_000_000, 1300, rebooted)
		// 3.2 s late on the boot clock reads 200 ms on the monotonic one.
		expect(book.age('a back', 2_000_000, 5200, rebooted)).toBe(3200)
		for (let index = 0; index < 30; index++)
			book.heard('a back', 2_000_000 + index * 33_000, 5200 + index * 33, rebooted)
		expect(book.of('a back', 6200)).toEqual({ p50: 3200, p95: 3200, error: 4 })
	})
	test('a stream restarted onto the monotonic clock moves to it at a gap a lag can reach', () => {
		const book = latencyBook()
		book.heard('a back', 1_000_000, 1300, rebooted)
		book.restarted('a back')
		// Stamped 2 s on the monotonic clock, 5 s on the boot clock: 300 ms old, 3.3 s on the boot clock.
		for (const ms of [2000, 2033]) book.heard('a back', ms * 1000, ms + 3000 + 300, rebooted)
		book.heard('a back', 2_066_000, 2066 + 3000 + 3500, rebooted)
		expect(book.of('a back', 8600)).toEqual({ p50: 300, p95: 3500, error: 4 })
	})
	test('a restarted stream whose first frames fit neither clock is counted late on the feed clock until one fits', () => {
		const book = latencyBook()
		const clock = { offsetMs: 0, monotonicOffsetMs: 20_000, errorMs: 4 }
		book.heard('a back', 1_000_000, 1300, clock)
		book.restarted('a back')
		book.heard('a back', 2_000_000, 3500, clock)
		book.heard('a back', 2_033_000, 2333, clock)
		book.heard('a back', 2_066_000, 2366, clock)
		expect(book.of('a back', 3600)).toEqual({ p50: 300, p95: 1500, error: 4 })
	})
	test('a frame reading before its capture beyond the clock error, on the feed clock and the other, is never counted', () => {
		const book = latencyBook()
		const clock = { offsetMs: 0, monotonicOffsetMs: 10_000, errorMs: 4 }
		book.heard('a back', 1_000_000, 1100, clock)
		expect(book.age('a back', 2_000_000, 1900, clock)).toBeUndefined()
		book.heard('a back', 2_000_000, 1900, clock)
		expect(book.of('a back', 2000)).toEqual({ p50: 100, p95: 100, error: 4 })
	})
	test('a frame reading below zero within the clock error reads 0', () => {
		const book = latencyBook()
		book.heard('a back', 1_000_000, 997, { offsetMs: 0, monotonicOffsetMs: 10_000, errorMs: 4 })
		expect(book.of('a back', 1000)).toEqual({ p50: 0, p95: 0, error: 4 })
	})
	test('frames before the phone clock is known are not counted', () => {
		const book = latencyBook()
		book.heard('a back', 0, 100, undefined)
		expect(book.of('a back', 100)).toBeUndefined()
	})
	test('ls words', () => expect(describeLatency({ p50: 150, p95: 190, error: 4 })).toBe('latency 150 ms (p95 190, ±4)'))
})

describe('nextTarget', () => {
	test('the first look takes what the feeds want', () => expect(nextTarget({ wanted: 180, frameMs: 16 })).toBe(180))
	test('a want within a frame of the delay leaves it', () =>
		expect(nextTarget({ current: 180, wanted: 195, frameMs: 16 })).toBe(180))
	test('a want more than a frame away moves it, either way', () => {
		expect(nextTarget({ current: 180, wanted: 197, frameMs: 16 })).toBe(197)
		expect(nextTarget({ current: 180, wanted: 100, frameMs: 16 })).toBe(100)
	})
})

const setup = (p95s: number[][]) => {
	const lines: string[] = []
	const looks = [...p95s]
	const shared = alignment({ frameMs: 20, p95s: () => looks.shift() ?? [], log: (line) => void lines.push(line) })
	return { lines, shared }
}

describe('alignment', () => {
	test('feeds of different latency wait so each lands at the slowest p95 plus a frame', () => {
		const { shared } = setup([[150, 220]])
		expect(shared.hold('a back', 100, 0)).toBe(140)
		expect(shared.hold('b back', 220, 1)).toBe(20)
	})
	test('no feed is held before any latency is known', () => expect(setup([]).shared.hold('a back', 100, 0)).toBe(0))
	test('a frame past the delay shows at once, and is counted at the next look', () => {
		const { shared, lines } = setup([[100], [100]])
		expect(shared.hold('a back', 100, 0)).toBe(20)
		expect(shared.hold('a back', 160, 1)).toBe(0)
		expect(shared.hold('a back', 100, SYNC_EVERY_MS)).toBe(20)
		expect(lines).toEqual([
			'sync: feeds aligned at 120 ms glass to screen',
			'sync: 1 frames of a back came past it and showed at once',
		])
	})
	test('the delay is looked at once per SYNC_EVERY_MS: a slower feed arriving waits for the next look', () => {
		const { shared } = setup([[100], [300]])
		expect(shared.hold('a back', 100, 0)).toBe(20)
		expect(shared.hold('a back', 100, SYNC_EVERY_MS - 1)).toBe(20)
		expect(shared.hold('a back', 100, SYNC_EVERY_MS)).toBe(320 - 100)
	})
})

describe('frameMs', () => {
	test('a frame at 60 fps is 1000/60 ms', () => expect(frameMs(60)).toBeCloseTo(16.67, 2))
})

describe('the hold of a feed on the other clock', () => {
	const four = { offsetMs: 0, monotonicOffsetMs: 131_000, errorMs: 4 }
	test('a 4 XL frame stamped monotonic waits to the shared delay, not past it', () => {
		const book = latencyBook()
		// A 7 Pro-like peer at 580 ms sets the shared delay: 580 + one 33 ms frame.
		const shared = alignment({ frameMs: 33, p95s: () => [580], log: () => undefined })
		// 136 ms old on the monotonic clock: 613 - 136 = 477 ms wait; read on boot it would be 131 s old and shown at once.
		expect(holdOf(book, shared, { name: '4xl tele', ptsUs: 1_000_000, atMs: 132_136, clock: four })).toBe(613 - 136)
	})
	test('an undecided feed is shown at once', () =>
		expect(
			holdOf(latencyBook(), alignment({ frameMs: 33, p95s: () => [], log: () => undefined }), {
				name: 'odd',
				ptsUs: 0,
				atMs: 50_000,
				clock: four,
			}),
		).toBe(0))
})

describe('which feeds are aligned', () => {
	const live = { audio: false, sync: 'aligned' as const, rate: 30 }
	test('a picture of an aligned phone with a hub rate is', () => expect(isAligned(live)).toBe(true))
	test('audio is not', () => expect(isAligned({ ...live, audio: true })).toBe(false))
	test('a phone set to fastest is not', () => expect(isAligned({ ...live, sync: 'fastest' })).toBe(false))
	test('a feed the hub has not timed (no rate) is not', () =>
		expect(isAligned({ ...live, rate: undefined })).toBe(false))
	const clock = { offsetMs: 0, monotonicOffsetMs: 0, errorMs: 1 }
	test('an aligned feed holds by its phone clock', () => expect(holdClock(true, clock)).toBe(clock))
	test('an aligned feed with no clock yet holds by none', () => expect(holdClock(true, undefined)).toBeUndefined())
	test('an unaligned feed holds by none even with a clock', () => expect(holdClock(false, clock)).toBeUndefined())
})

describe('which feeds wait for the shared delay', () => {
	test('a mic of an aligned phone with a hub rate does, though it sets no delay', () => {
		expect(isHeld({ sync: 'aligned', rate: 50 })).toBe(true)
		expect(isAligned({ audio: true, sync: 'aligned', rate: 50 })).toBe(false)
	})
	test('a phone set to fastest, or a feed the hub has not timed, does not', () => {
		expect(isHeld({ sync: 'fastest', rate: 50 })).toBe(false)
		expect(isHeld({ sync: 'aligned', rate: undefined })).toBe(false)
	})
	test('a mic is held by the same delay as its picture', () => {
		const book = latencyBook()
		const clock = { offsetMs: 0, monotonicOffsetMs: 0, errorMs: 1 }
		const shared = alignment({ frameMs: 20, p95s: () => [200], log: () => undefined })
		book.heard('a mic', 1_000_000, 1050, clock)
		// Picture 120 ms old and mic 50 ms old both land at 220 ms.
		expect(holdOf(book, shared, { name: 'a mic', ptsUs: 1_000_000, atMs: 1050, clock })).toBe(220 - 50)
	})
})

describe('oncePerFrame', () => {
	test('two viewers asking for one frame count it late once, and wait alike', () => {
		const lines: string[] = []
		const shared = alignment({ frameMs: 20, p95s: () => [100], log: (line) => void lines.push(line) })
		const once = oncePerFrame((name, _ptsUs, atMs) => shared.hold(name, 200, atMs))
		expect(once('a back', 1, 0)).toBe(0)
		expect(once('a back', 1, 0.1)).toBe(0)
		once('a back', 2, SYNC_EVERY_MS)
		expect(lines.filter((line) => line.includes('came past'))).toEqual([
			'sync: 1 frames of a back came past it and showed at once',
		])
	})
	test('each feed keeps its own last frame', () => {
		const once = oncePerFrame((name) => (name === 'a' ? 1 : 2))
		expect([once('a', 1, 0), once('b', 1, 0)]).toEqual([1, 2])
	})
})
