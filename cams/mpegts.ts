/** One access unit off the phone (H.264 or HEVC Annex B, or one ADTS AAC frame): its bytes, whether decoding can start at it, and its presentation time. */
export type Frame = { data: Uint8Array; key: boolean; ptsUs: number }

const PACKET = 188
const SYNC = 0x47
const PAT_PID = 0
const PMT_PID = 0x10_00
/** The elementary stream types the phone's muxer writes (`TsMuxer`), in its PMT. */
const STREAM_TYPE = { h264: 0x1b, hevc: 0x24, adtsAac: 0x0f } as const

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

/** The video codec a PMT packet names first (pointer field and program info skipped); undefined for any other stream type. */
const videoTypeOf = (packet: Uint8Array) => {
	const section = 5 + byte(packet, 4)
	const named = byte(packet, section + 12 + (((byte(packet, section + 10) & 0x0f) << 8) | byte(packet, section + 11)))
	return named === STREAM_TYPE.h264 || named === STREAM_TYPE.hevc ? named : undefined
}

const ptsOf = (b: Uint8Array) =>
	((((byte(b, 0) >> 1) & 7) * 2 ** 30 +
		((byte(b, 1) << 7) | (byte(b, 2) >> 1)) * 2 ** 15 +
		((byte(b, 3) << 7) | (byte(b, 4) >> 1))) *
		100) /
	9

/** MPEG-TS from `CamsServer` -> one `Frame` per PES of `pid`: a bounded PES (the phone's muxer sets its length whenever it fits 16 bits) is emitted the moment its last byte lands, an unbounded one when the next PES starts; with `video` a frame is a key when it holds an IDR (H.264) or IRAP (HEVC), by the codec its PMT names, every audio frame is one. */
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

/**
 * Joins a phone's camera and mic MPEG-TS into one program, so a player hears the mic in sync with the picture: both
 * streams stamp the phone's boot clock (`CamsServer`), so no offset is needed. Work per packet is a PID check and, at each
 * keyframe, two 188-byte table writes: no PES is parsed or copied beyond what's dropped.
 * - `video`: the camera's packets, its PAT and PMT swapped for ones naming both streams (its codec kept, PCR on its PID), so each
 *   join point still starts with a PAT and the run keeps its length.
 * - `audio`: the mic's packets minus its own tables, from its first PES start after a (re)join.
 * - `rejoin`: a gap (a reconnect, a reader fallen behind): the mic waits for its next PES start.
 */
export const avMuxer = ({ video, audio }: { video: number; audio: number }) => {
	let patCounter = 0
	let pmtCounter = 0
	let audioStarted = false
	let videoType: keyof typeof STARTS = STREAM_TYPE.h264
	const pat = () =>
		psiPacket(PAT_PID, patCounter++, 0x00, [0x00, 0x01, 0xc1, 0, 0, 0x00, 0x01, 0xe0 | (PMT_PID >> 8), PMT_PID & 0xff])
	const pmt = () =>
		psiPacket(PMT_PID, pmtCounter++, 0x02, [
			0x00,
			0x01,
			0xc1,
			0,
			0,
			0xe0 | (video >> 8),
			video & 0xff,
			0xf0,
			0,
			videoType,
			0xe0 | (video >> 8),
			video & 0xff,
			0xf0,
			0,
			STREAM_TYPE.adtsAac,
			0xe0 | (audio >> 8),
			audio & 0xff,
			0xf0,
			0,
		])
	return {
		video: (packets: Uint8Array) => {
			// Copied only when a table changes: other readers of the feed share `packets`.
			let out = packets
			for (let at = 0; at + PACKET <= packets.length; at += PACKET) {
				const pid = pidAt(packets, at)
				if (pid !== PAT_PID && pid !== PMT_PID) continue
				if (pid === PMT_PID) videoType = videoTypeOf(packets.subarray(at, at + PACKET)) ?? videoType
				if (out === packets) out = new Uint8Array(packets)
				out.set(pid === PAT_PID ? pat() : pmt(), at)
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
		rejoin: () => {
			audioStarted = false
		},
	}
}
