import { describe, expect, test } from 'bun:test'
import { avMuxer, crc32mpeg, type Frame, joinOffset, tsDemuxer, tsPackets } from './mpegts'

/** One PES of `unit` at `ptsUs`, cut into 188-byte packets on PID 0x100, padded with adaptation stuffing as the phone does. */
const mux = (unit: number[], ptsUs: number, bounded: boolean) => {
	const pts = Math.round((ptsUs * 9) / 100)
	const header = [0xe0, 0, 0, 0x80, 0x80, 5]
	const stamp = [
		0x21 | (Math.floor(pts / 2 ** 29) & 0x0e),
		(pts >> 22) & 0xff,
		((pts >> 14) & 0xfe) | 1,
		(pts >> 7) & 0xff,
		((pts << 1) & 0xfe) | 1,
	]
	const pes = [0, 0, 1, ...header, ...stamp, ...unit]
	if (bounded) pes.splice(4, 2, (pes.length - 6) >> 8, (pes.length - 6) & 0xff)
	const packets: number[] = []
	for (let offset = 0; offset < pes.length; offset += 183) {
		const body = pes.slice(offset, offset + 183)
		const stuffing = 183 - body.length
		packets.push(0x47, (offset === 0 ? 0x40 : 0) | 0x01, 0x00, 0x30, stuffing)
		if (stuffing > 0) packets.push(0, ...Array.from({ length: stuffing - 1 }, () => 0xff))
		packets.push(...body)
	}
	return new Uint8Array(packets)
}

const idr = [0, 0, 0, 1, 0x65, ...Array.from({ length: 300 }, () => 7)]
/** The phone's PMT naming video of `streamType` on PID 0x100, as `TsMuxer` writes it (CRC left zero: the demuxer doesn't check it). */
const pmtOf = (streamType: number) => {
	const bytes = new Uint8Array(188).fill(0xff)
	bytes.set([
		0x47,
		0x50,
		0x00,
		0x10,
		0,
		0x02,
		0xb0,
		18,
		0,
		1,
		0xc1,
		0,
		0,
		0xe1,
		0x00,
		0xf0,
		0,
		streamType,
		0xe1,
		0x00,
		0xf0,
		0,
	])
	return bytes
}
const delta = [0, 0, 0, 1, 0x41, 1, 2, 3]

describe('tsDemuxer', () => {
	test('a bounded PES is emitted on its last byte, across any chunking', () => {
		const frames: Frame[] = []
		const push = tsDemuxer(0x1_00, true, (frame) => void frames.push(frame))
		const stream = mux(idr, 1_000_000, true)
		for (let offset = 0; offset < stream.length; offset += 50) push(stream.subarray(offset, offset + 50))
		expect(frames).toEqual([{ data: new Uint8Array(idr), key: true, ptsUs: 1_000_000 }])
	})
	test('an unbounded PES waits for the next one to start', () => {
		const frames: Frame[] = []
		const push = tsDemuxer(0x1_00, true, (frame) => void frames.push(frame))
		push(mux(delta, 2_000_000, false))
		expect(frames).toEqual([])
		push(mux(delta, 2_016_000, true))
		expect(frames.map(({ key, ptsUs }) => ({ key, ptsUs }))).toEqual([
			{ key: false, ptsUs: 2_000_000 },
			{ key: false, ptsUs: 2_016_000 },
		])
	})
	test('an HEVC stream, named by its PMT, keys on IRAP pictures, not on what reads as an H.264 IDR', () => {
		const frames: Frame[] = []
		const push = tsDemuxer(0x1_00, true, (frame) => void frames.push(frame))
		push(pmtOf(0x24))
		push(mux([0, 0, 0, 1, 0x26, 0x01, 9], 0, true))
		push(mux([0, 0, 0, 1, 0x02, 0x01, 9], 33_000, true))
		push(mux([0, 0, 0, 1, 0x65, 9], 66_000, true))
		expect(frames.map(({ key }) => key)).toEqual([true, false, false])
	})
	test('only its own PID; outside video every frame is a key', () => {
		const frames: Frame[] = []
		tsDemuxer(0x1_01, false, (frame) => void frames.push(frame))(mux(delta, 0, true))
		expect(frames).toEqual([])
		tsDemuxer(0x1_00, false, (frame) => void frames.push(frame))(mux(delta, 0, true))
		expect(frames.map(({ key }) => key)).toEqual([true])
	})
	test('a PTS using all 33 bits, a tick before it wraps, reads back whole (clock.ts unwraps from there)', () => {
		const frames: Frame[] = []
		const lastTickUs = ((2 ** 33 - 1) * 100) / 9
		tsDemuxer(0x1_00, true, (frame) => void frames.push(frame))(mux(delta, lastTickUs, true))
		expect(frames[0]?.ptsUs).toBeCloseTo(lastTickUs)
	})
})

describe('tsPackets', () => {
	test('passes whole packets on, holding a partial one for the next chunk', () => {
		const runs: number[] = []
		const push = tsPackets((packets) => void runs.push(packets.length))
		const stream = mux(idr, 0, true)
		push(stream.subarray(0, 200))
		push(stream.subarray(200))
		expect(runs).toEqual([188, stream.length - 188])
	})
})

describe('joinOffset', () => {
	const pat = [0x47, 0x40, 0x00, 0x10, ...Array.from({ length: 184 }, () => 0xff)]
	test('finds the PAT a joining viewer starts at', () =>
		expect(joinOffset(new Uint8Array([...mux(delta, 0, true), ...pat, ...mux(idr, 0, true)]))).toBe(188))
	test('none in a run without one', () => expect(joinOffset(mux(idr, 0, true))).toBe(-1))
})

/** A bare 188-byte packet on `pid`, marked as a unit start when `start`. */
const packet = (pid: number, start = false) => {
	const bytes = new Uint8Array(188).fill(0xff)
	bytes.set([0x47, (start ? 0x40 : 0) | (pid >> 8), pid & 0xff, 0x10])
	return bytes
}
const run = (...packets: Uint8Array[]) => {
	const bytes = new Uint8Array(packets.length * 188)
	for (const [index, each] of packets.entries()) bytes.set(each, index * 188)
	return bytes
}
const pidOf = (bytes: Uint8Array, index: number) =>
	(((bytes[index * 188 + 1] ?? 0) & 0x1f) << 8) | (bytes[index * 188 + 2] ?? 0)

describe('avMuxer', () => {
	test('CRC-32/MPEG-2 matches its check value', () =>
		expect(crc32mpeg(new TextEncoder().encode('123456789'))).toBe(0x03_76_e6_e7))
	test("the camera's tables name both streams, in place, without touching the shared input", () => {
		const muxer = avMuxer({ video: 0x1_00, audio: 0x1_01 })
		const input = run(packet(0, true), packet(0x10_00, true), packet(0x1_00, true))
		const copy = new Uint8Array(input)
		const out = muxer.video(input)
		expect(input).toEqual(copy)
		expect(out.length).toBe(input.length)
		expect([0, 1, 2].map((index) => pidOf(out, index))).toEqual([0, 0x10_00, 0x1_00])
		// PMT: PCR on the camera, then H.264 on 0x100 and ADTS AAC on 0x101; its CRC covers the section.
		const pmt = out.subarray(188 + 5)
		const length = (((pmt[1] ?? 0) & 0x0f) << 8) | (pmt[2] ?? 0)
		expect([...pmt.subarray(12, 22)]).toEqual([0x1b, 0xe1, 0x00, 0xf0, 0, 0x0f, 0xe1, 0x01, 0xf0, 0])
		expect(crc32mpeg(pmt.subarray(0, 3 + length))).toBe(0)
	})
	test("the camera's codec rides into the joined PMT", () => {
		for (const streamType of [0x1b, 0x24]) {
			const out = avMuxer({ video: 0x1_00, audio: 0x1_01 }).video(run(packet(0, true), pmtOf(streamType)))
			expect(out[188 + 5 + 12]).toBe(streamType)
		}
	})
	test("the mic's tables drop, and it joins at its next PES start", () => {
		const muxer = avMuxer({ video: 0x1_00, audio: 0x1_01 })
		const out = muxer.audio(run(packet(0, true), packet(0x10_00, true), packet(0x1_01), packet(0x1_01, true)))
		expect(out.length).toBe(188)
		expect(pidOf(out, 0)).toBe(0x1_01)
		expect(muxer.audio(run(packet(0x1_01))).length).toBe(188)
		muxer.rejoin()
		expect(muxer.audio(run(packet(0x1_01))).length).toBe(0)
	})
})
