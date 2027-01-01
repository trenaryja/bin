/** One access unit off the phone (H.264 or HEVC Annex B, or one ADTS AAC frame): its bytes, whether decoding can start at it, and its presentation time. */
export type Frame = { data: Uint8Array; key: boolean; ptsUs: number }

const PACKET = 188
const SYNC = 0x47
const PAT_PID = 0
const PMT_PID = 0x10_00
/** Where a program's data track goes: beside the phone's own two (`SERVER.pid`). */
const DATA_PID = 0x1_02
/** The elementary stream types a PMT names: those the phone's muxer writes (`TsMuxer`), and `data`, private data in PES: the only one ffmpeg 9.1 takes as data without a label of a format it isn't (KLV, ID3), which it can copy (measured). */
const STREAM_TYPE = { h264: 0x1b, hevc: 0x24, adtsAac: 0x0f, data: 0x06 } as const

/** Byte `i` of `bytes`, 0 past the end: the caller bounds every read, so this only satisfies the index type. */
const byte = (bytes: Uint8Array, i: number) => bytes[i] ?? 0

/** Whether a NAL header byte starts a picture decoding can start at: H.264's IDR (type 5); HEVC's IRAP (types 16–21: BLA, IDR, CRA), read off the first of its two header bytes. */
const STARTS = {
	[STREAM_TYPE.h264]: (header: number) => (header & 0x1f) === 5,
	[STREAM_TYPE.hevc]: (header: number) => ((header >> 1) & 0x3f) >= 16 && ((header >> 1) & 0x3f) <= 21,
}

const hasKey = (data: Uint8Array, streamType: keyof typeof STARTS) => {
	const starts = STARTS[streamType]
	for (let i = 0; i + 3 < data.length; i++)
		if (data[i] === 0 && data[i + 1] === 0 && data[i + 2] === 1 && starts(byte(data, i + 3))) return true
	return false
}

/** The stream type a PMT packet names first (pointer field and program info skipped). */
const firstTypeOf = (packet: Uint8Array) => {
	const section = 5 + byte(packet, 4)
	return byte(packet, section + 12 + (((byte(packet, section + 10) & 0x0f) << 8) | byte(packet, section + 11)))
}

/** The video codec a PMT packet names first; undefined for any other stream type. */
const videoTypeOf = (packet: Uint8Array) => {
	const named = firstTypeOf(packet)
	return named === STREAM_TYPE.h264 || named === STREAM_TYPE.hevc ? named : undefined
}

const ptsOf = (b: Uint8Array) =>
	((((byte(b, 0) >> 1) & 7) * 2 ** 30 +
		((byte(b, 1) << 7) | (byte(b, 2) >> 1)) * 2 ** 15 +
		((byte(b, 3) << 7) | (byte(b, 4) >> 1))) *
		100) /
	9

/** MPEG-TS from `HwioServer` -> one `Frame` per PES of `pid`: a bounded PES (the phone's muxer sets its length whenever it fits 16 bits) is emitted the moment its last byte lands, an unbounded one when the next PES starts; with `video` a frame is a key when it holds an IDR (H.264) or IRAP (HEVC), by the codec its PMT names, every audio frame is one. */
export const tsDemuxer = (pid: number, video: boolean, emit: (frame: Frame) => void) => {
	let carry = new Uint8Array(0)
	let parts: Uint8Array[] = []
	let have = 0
	let expected = -1
	let ptsUs = 0
	let streamType: keyof typeof STARTS = STREAM_TYPE.h264
	const flush = () => {
		if (parts.length === 0) return
		const data = new Uint8Array(have)
		let at = 0
		for (const part of parts) {
			data.set(part, at)
			at += part.length
		}
		parts = []
		have = 0
		expected = -1
		emit({ data, key: !video || hasKey(data, streamType), ptsUs })
	}
	return (chunk: Uint8Array) => {
		let data = chunk
		if (carry.length > 0) {
			data = new Uint8Array(carry.length + chunk.length)
			data.set(carry)
			data.set(chunk, carry.length)
		}
		let offset = 0
		for (; offset + PACKET <= data.length; offset += PACKET) {
			const packet = data.subarray(offset, offset + PACKET)
			if (video && packet[0] === SYNC && (((byte(packet, 1) & 0x1f) << 8) | byte(packet, 2)) === PMT_PID)
				streamType = videoTypeOf(packet) ?? streamType

			if (packet[0] !== SYNC || (((byte(packet, 1) & 0x1f) << 8) | byte(packet, 2)) !== pid) continue
			const control = (byte(packet, 3) >> 4) & 3
			const start = 4 + (control & 2 ? 1 + byte(packet, 4) : 0)
			if (!(control & 1) || start >= PACKET) continue
			// Copied: the socket may reuse its buffer once this chunk is handled.
			let payload = packet.slice(start)
			if (byte(packet, 1) & 0x40) {
				flush()
				const length = (byte(payload, 4) << 8) | byte(payload, 5)
				const headerLength = byte(payload, 8)
				ptsUs = ptsOf(payload.subarray(9))
				expected = length > 0 ? length - 3 - headerLength : -1
				payload = payload.subarray(9 + headerLength)
			}
			parts.push(payload)
			have += payload.length
			if (expected >= 0 && have >= expected) flush()
		}
		carry = data.slice(offset)
	}
}

/** Chunks off a socket -> runs of whole 188-byte packets, passed through as they arrive (a chunk's partial last packet waits for the next). The phone's stream starts packet-aligned, so no resync is needed. */
export const tsPackets = (emit: (packets: Uint8Array) => void) => {
	let carry = new Uint8Array(0)
	return (chunk: Uint8Array) => {
		let data = chunk
		if (carry.length > 0) {
			data = new Uint8Array(carry.length + chunk.length)
			data.set(carry)
			data.set(chunk, carry.length)
		}
		const whole = data.length - (data.length % PACKET)
		// Copied: the socket may reuse its buffer once this chunk is handled.
		if (whole > 0) emit(data.slice(0, whole))
		carry = data.slice(whole)
	}
}

/** The first PAT (PID 0) of a run, followed by its PMT, where a viewer can join: the phone sends one only right before a keyframe (video) or every 24th frame (audio); -1 when the run has none. */
export const joinOffset = (packets: Uint8Array) => {
	for (let at = 0; at + PACKET <= packets.length; at += PACKET)
		if (packets[at] === SYNC && (byte(packets, at + 1) & 0x1f) === 0 && byte(packets, at + 2) === 0) return at
	return -1
}

const pidAt = (packets: Uint8Array, at: number) => ((byte(packets, at + 1) & 0x1f) << 8) | byte(packets, at + 2)
const startsUnit = (packets: Uint8Array, at: number) => (byte(packets, at + 1) & 0x40) !== 0

/** CRC-32/MPEG-2's table (polynomial 0x04C11DB7, MSB first), computed at load: 256 entries, microseconds. */
const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, index) => {
	let crc = index << 24
	for (let bit = 0; bit < 8; bit++) crc = crc & 0x80_00_00_00 ? (crc << 1) ^ 0x04_c1_1d_b7 : crc << 1
	return crc >>> 0
})

export const crc32mpeg = (bytes: Uint8Array) => {
	let crc = 0xff_ff_ff_ff
	for (const value of bytes) crc = ((crc << 8) ^ (CRC_TABLE[((crc >>> 24) ^ value) & 0xff] ?? 0)) >>> 0
	return crc
}

/** One PSI packet on `pid`: table `tableId` with `body` (after the section length, before the CRC), padded to 188 bytes. */
const psiPacket = (pid: number, counter: number, tableId: number, body: number[]) => {
	const length = body.length + 4
	const section = Uint8Array.from([tableId, 0xb0 | (length >> 8), length & 0xff, ...body, 0, 0, 0, 0])
	new DataView(section.buffer).setUint32(section.length - 4, crc32mpeg(section.subarray(0, -4)))
	const packet = new Uint8Array(PACKET).fill(0xff)
	packet.set([SYNC, 0x40 | (pid >> 8), pid & 0xff, 0x10 | (counter & 0x0f), 0])
	packet.set(section, 5)
	return packet
}

const TICKS_PER_MS = 90
/** A PTS is a 33-bit count of a 90 kHz clock. */
const PTS_WRAP = 2 ** 33
/** `ticks`, wrapped or not, as the count nearest `to` that wraps to the same. */
const nearest = (ticks: number, to: number) => ticks + Math.round((to - ticks) / PTS_WRAP) * PTS_WRAP
/** A frame this long after the one before is past a gap ffmpeg closes up (its `-dts_delta_threshold`, 10 s). */
const JUMP = 10_000 * TICKS_PER_MS

/** `line` as one PES presented at `ticks`, its length given where 16 bits hold it (else it ends where the next starts). */
const linePes = (ticks: number, line: string) => {
	const text = new TextEncoder().encode(line)
	const pts = ticks % PTS_WRAP
	// Counted from past its own 2 bytes: 3 of flags, 5 of PTS, the line.
	const length = text.length + 8 > 0xff_ff ? 0 : text.length + 8
	return Uint8Array.from([
		0,
		0,
		1,
		0xbd,
		length >> 8,
		length & 0xff,
		0x84,
		0x80,
		5,
		0x21 | (Math.floor(pts / 2 ** 29) & 0x0e),
		(pts >> 22) & 0xff,
		((pts >> 14) & 0xfe) | 1,
		(pts >> 7) & 0xff,
		((pts << 1) & 0xfe) | 1,
		...text,
	])
}

/** A PMT's entry for a track. */
const track = (type: number, pid: number) => [type, 0xe0 | (pid >> 8), pid & 0xff, 0xf0, 0]

/** What a packet holds after its 4-byte header. */
const PAYLOAD = PACKET - 4

/** `pes` cut into packets on `DATA_PID`, counted on from `counter`, the last filled up by its adaptation field. */
const dataPackets = (counter: number, pes: Uint8Array) => {
	const out = new Uint8Array(Math.ceil(pes.length / PAYLOAD) * PACKET).fill(0xff)
	for (let index = 0; index * PAYLOAD < pes.length; index++) {
		const body = pes.subarray(index * PAYLOAD, (index + 1) * PAYLOAD)
		const fill = PAYLOAD - body.length
		const packet = out.subarray(index * PACKET, (index + 1) * PACKET)
		const start = index === 0 ? 0x40 : 0
		packet.set([SYNC, start | (DATA_PID >> 8), DATA_PID & 0xff, (fill ? 0x30 : 0x10) | ((counter + index) & 0x0f)])
		if (fill) packet.set([fill - 1, 0].slice(0, fill), 4)
		packet.set(body, 4 + fill)
	}
	return out
}

/** The PTS of the PES a packet starts, in ticks. */
const ticksAt = (packet: Uint8Array) => {
	const payload = 4 + (byte(packet, 3) & 0x20 ? 1 + byte(packet, 4) : 0)
	return Math.round((ptsOf(packet.subarray(payload + 9)) * TICKS_PER_MS) / 1000)
}

/**
 * Joins what a reader asked of a device into one MPEG-TS program: a feed (`main`, its PID), its mic (`audio`, its PID) and, with
 * `data`, lines of text. A phone stamps every stream on its boot clock (`HwioServer`), so its mic needs no offset. Work per
 * packet is a PID check and, at each join point, two 188-byte table writes: no PES is copied beyond what's dropped.
 * - `main`: the feed's packets, its PAT and PMT swapped for ones naming every track (its codec kept, PCR on its PID), so each
 *   join point still starts with a PAT and the run keeps its length.
 * - `audio`: the mic's packets minus its own tables, from its first PES start after a (re)join.
 * - `lines`: to go in a PES each, `ms` on the frames' clock, where it is `nowMs`; false, and none taken, before a frame has gone.
 * - `due`: the lines the picture has reached, each stamped its own `ms`. One waits for the frame of its moment, so none runs
 *   ahead of the picture; `gone`, and every line goes with the last frame. After a `JUMP` they go on from the frame past it.
 *   So stamps never fall back where ffmpeg closes up a gap: copying such a track, it gives up (measured).
 * - `rejoin`: a gap (a reconnect, a reader fallen behind): the mic waits for its next PES start.
 */
export const trackMuxer = ({ main, audio, data = false }: { main: number; audio?: number; data?: boolean }) => {
	let patCounter = 0
	let pmtCounter = 0
	let dataCounter = 0
	let audioStarted = false
	/** The newest frame's stamp, and the least the next line's can be: the last one's, or that of the frame past a `JUMP`. */
	let frame: number | undefined
	let least = 0
	let waiting: { ticks: number; line: string }[] = []
	const framed = (stamp: number) => {
		const at = nearest(stamp, frame ?? stamp)
		if (frame === undefined || at < frame || at - frame > JUMP) {
			least = at
			waiting = waiting.map(({ line }) => ({ ticks: at, line }))
		}
		frame = at
	}
	const pat = () =>
		psiPacket(PAT_PID, patCounter++, 0x00, [0x00, 0x01, 0xc1, 0, 0, 0x00, 0x01, 0xe0 | (PMT_PID >> 8), PMT_PID & 0xff])
	const pmt = (mainType: number) =>
		psiPacket(PMT_PID, pmtCounter++, 0x02, [
			0x00,
			0x01,
			0xc1,
			0,
			0,
			0xe0 | (main >> 8),
			main & 0xff,
			0xf0,
			0,
			...track(mainType, main),
			...(audio === undefined ? [] : track(STREAM_TYPE.adtsAac, audio)),
			...(data ? track(STREAM_TYPE.data, DATA_PID) : []),
		])
	return {
		main: (packets: Uint8Array) => {
			// Copied only when a table changes: other readers of the feed share `packets`.
			let out = packets
			for (let at = 0; at + PACKET <= packets.length; at += PACKET) {
				const pid = pidAt(packets, at)
				if (data && pid === main && startsUnit(packets, at)) framed(ticksAt(packets.subarray(at, at + PACKET)))
				if (pid !== PAT_PID && pid !== PMT_PID) continue
				if (out === packets) out = new Uint8Array(packets)
				out.set(pid === PAT_PID ? pat() : pmt(firstTypeOf(packets.subarray(at, at + PACKET))), at)
			}
			return out
		},
		audio: (packets: Uint8Array) => {
			const kept: number[] = []
			for (let at = 0; at + PACKET <= packets.length; at += PACKET) {
				if (pidAt(packets, at) !== audio) continue
				audioStarted ||= startsUnit(packets, at)
				if (audioStarted) kept.push(at)
			}
			if (kept.length * PACKET === packets.length) return packets
			const out = new Uint8Array(kept.length * PACKET)
			for (const [index, at] of kept.entries()) out.set(packets.subarray(at, at + PACKET), index * PACKET)
			return out
		},
		lines: (lines: readonly { ms: number; line: string }[], nowMs: number) => {
			if (frame === undefined) return false
			const now = Math.round(nowMs * TICKS_PER_MS)
			// A frame's stamp comes wrapped; `now` says how often it has.
			const wraps = nearest(frame, now) - frame
			frame += wraps
			least += wraps
			for (const one of waiting) one.ticks += wraps
			for (const { ms, line } of lines) waiting.push({ ticks: Math.min(Math.round(ms * TICKS_PER_MS), now), line })
			waiting.sort((a, b) => a.ticks - b.ticks)
			return true
		},
		due: (gone: boolean) => {
			const last = frame ?? 0
			const ahead = gone ? -1 : waiting.findIndex(({ ticks }) => ticks > last)
			const runs = waiting.splice(0, ahead === -1 ? waiting.length : ahead).map(({ ticks, line }) => {
				least = Math.max(Math.min(ticks, last), least)
				const run = dataPackets(dataCounter, linePes(least, line))
				dataCounter += run.length / PACKET
				return run
			})
			return new Uint8Array(Buffer.concat(runs))
		},
		rejoin: () => {
			audioStarted = false
		},
	}
}
