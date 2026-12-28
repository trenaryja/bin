import { describe, expect, test } from 'bun:test'
import * as R from 'remeda'
import { UP_OPTIONS } from './core'
import { bitsOf, floorMisses, floorWarner, parseSteer, STEER_KEYS, STEER_OPTIONS, steered } from './steer'

const defaults = R.mapValues(UP_OPTIONS, ({ default: value }) => value)
const asked = { width: 1920, height: 1080, fps: 60, bitrate: 0 }

describe('parseSteer', () => {
	test('a floor spelled with a leading zero is refused, as its pattern refuses it', () => {
		expect(() => parseSteer({ ...defaults, fps: '030..60' })).toThrow('bad --fps "030..60"')
		expect(() => parseSteer({ ...defaults, size: '01280x720..' })).toThrow('bad --size "01280x720.."')
	})
	test('the defaults steer nothing: durable, no range', () =>
		expect(parseSteer(defaults)).toEqual({ prefer: 'durable', floors: {}, ceilings: {} }))
	test("a range's ends read as numbers, size as its long and short side, either end open", () =>
		expect(parseSteer({ ...defaults, fps: '30..', size: '..720x1280', bitrate: '2M..8M' })).toEqual({
			prefer: 'durable',
			floors: { fps: 30, bitrate: 2_000_000 },
			ceilings: { long: 1280, short: 720, bitrate: 8_000_000 },
		}))
	test('a value with no `..` has no range', () =>
		expect(parseSteer({ ...defaults, fps: '30', size: '1280x720', bitrate: '8M' })).toMatchObject({
			floors: {},
			ceilings: {},
		}))
	test('a bare `..` and a range ending in auto or max are refused: a range already means auto', () => {
		for (const fps of ['..', '30..auto', '30..max', 'auto..60'])
			expect(() => parseSteer({ ...defaults, fps })).toThrow()
	})
	test('a bad value names its flag and what it takes', () => {
		expect(() => parseSteer({ ...defaults, fps: 'fast..60' })).toThrow(
			'bad --fps "fast..60": expected a whole number, auto or max, or a range auto is held within',
		)
		expect(() => parseSteer({ ...defaults, bitrate: '0..' })).toThrow('bad --bitrate "0..": expected bits/s')
		expect(() => parseSteer({ ...defaults, size: '720p..' })).toThrow('bad --size "720p..": expected WxH')
		expect(() => parseSteer({ ...defaults, prefer: 'fast' })).toThrow('bad --prefer "fast": expected durable, quality')
	})
	test('a floor above its ceiling is refused, naming both', () => {
		expect(() => parseSteer({ ...defaults, size: '1920x1080..1280x720' })).toThrow(
			'bad --size "1920x1080..1280x720": its floor 1920x1080 is above its ceiling 1280x720',
		)
		expect(() => parseSteer({ ...defaults, bitrate: '8M..2M' })).toThrow('its floor 8M is above its ceiling 2M')
	})
})

describe('steered', () => {
	const none = parseSteer(defaults)
	test('no floors leave what was asked, the bitrate left to the phone', () =>
		expect(steered(asked, none)).toEqual(asked))
	test('a floor raises what was asked below it, either way round', () => {
		const steer = parseSteer({ ...defaults, fps: '30..', size: '1920x1080..' })
		expect(steered({ ...asked, width: 1280, height: 720, fps: 24 }, steer)).toMatchObject({
			width: 1920,
			height: 1080,
			fps: 30,
		})
		expect(steered({ ...asked, width: 720, height: 1280, fps: 24 }, steer)).toMatchObject({ width: 1080, height: 1920 })
	})
	test('a ceiling lowers what was asked above it, either way round', () => {
		const steer = parseSteer({ ...defaults, fps: '..15', size: '..1280x720' })
		expect(steered(asked, steer)).toMatchObject({ width: 1280, height: 720, fps: 15 })
		expect(steered({ ...asked, width: 1080, height: 1920 }, steer)).toMatchObject({ width: 720, height: 1280 })
	})
	test('an auto bitrate is pinned only where scaling would leave its range', () => {
		// 1080p60 scales to ~5.7 Mbit/s.
		expect(steered(asked, parseSteer({ ...defaults, bitrate: '2M..8M' })).bitrate).toBe(0)
		expect(steered(asked, parseSteer({ ...defaults, bitrate: '20M..' })).bitrate).toBe(20_000_000)
		expect(steered(asked, parseSteer({ ...defaults, bitrate: '..2M' })).bitrate).toBe(2_000_000)
	})
})

describe('floorMisses', () => {
	const { floors } = parseSteer({ ...defaults, fps: '30..', size: '1920x1080..' })
	test('a camera at or above its floors misses none', () =>
		expect(floorMisses({ width: 1080, height: 1920, fps: 30 }, floors)).toEqual([]))
	test('each floor missed is one sentence', () =>
		expect(floorMisses({ width: 1280, height: 720, fps: 24 }, floors)).toEqual([
			'24 fps is below its floor of 30',
			'1280x720 is below its floor of 1920x1080',
		]))
	test('no floors miss nothing', () => expect(floorMisses({ width: 1, height: 1, fps: 1 }, {})).toEqual([]))
})

test('bitsOf reads k and M', () => {
	expect(bitsOf('2500k')).toBe(2_500_000)
	expect(bitsOf('2.5M')).toBe(2_500_000)
	expect(bitsOf('x')).toBeUndefined()
})

test('STEER_KEYS lists every steering option', () => expect([...STEER_KEYS]).toEqual(R.keys(STEER_OPTIONS)))

const warnerRig = () => {
	const lines: { line: string; level?: string }[] = []
	let misses: string[] = ['24 fps is below its floor of 30']
	const warn = floorWarner(
		(line, meta) => void lines.push({ line, level: meta?.level }),
		() => misses,
	)
	return { lines, warn, set: (next: string[]) => void (misses = next) }
}

describe('floorWarner', () => {
	test('warns once while the same floors stay missed, again when they change', () => {
		const { lines, warn, set } = warnerRig()
		warn('p', ['wide'])
		warn('p', ['wide'])
		expect(lines).toHaveLength(1)
		expect(lines[0]).toEqual({
			line: 'wide 24 fps is below its floor of 30: streaming the best it holds, retrying the floor',
			level: 'warning',
		})
		set(['15 fps is below its floor of 30'])
		warn('p', ['wide'])
		expect(lines).toHaveLength(2)
	})
	test('a floor met says nothing, and missing it again after meeting it warns again', () => {
		const { lines, warn, set } = warnerRig()
		set([])
		warn('p', ['wide'])
		expect(lines).toEqual([])
		set(['24 fps is below its floor of 30'])
		warn('p', ['wide'])
		set([])
		warn('p', ['wide'])
		set(['24 fps is below its floor of 30'])
		warn('p', ['wide'])
		expect(lines).toHaveLength(2)
	})
})
