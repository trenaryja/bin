import { describe, expect, test } from 'bun:test'
import { parseSteer } from './steer'
import { climbOne, climbs, COOL_HOLD_MS, directCollapsed, nextStep, screenCap, type Stepped, stepTo } from './thermal'

const steer = (options: Record<string, string> = {}) =>
	parseSteer({ prefer: 'durable', fps: 'auto', size: 'auto', bitrate: 'auto', ...options })
/** The Pixel 7 Pro's lens at 1080p60 (soak 05:41, offered rates 60, 30, 15), with 16:9 and VGA sizes below it. */
const sizes = [
	{ long: 1920, short: 1080 },
	{ long: 1280, short: 720 },
	{ long: 640, short: 480 },
]
const lens = { width: 1920, height: 1080, fps: 60, rates: [60, 30, 15], sizes }

describe('nextStep', () => {
	test('the recorded soak steps rate down first, then size, then has nothing left (the lens is dropped)', () => {
		const first = nextStep(lens, steer())
		expect(first).toEqual({ fps: 30, long: 1920, short: 1080 })
		const second = nextStep({ ...lens, fps: 30 }, steer())
		expect(second).toEqual({ fps: 15, long: 1920, short: 1080 })
		const size = nextStep({ ...lens, fps: 15 }, steer())
		expect(size).toEqual({ fps: 15, long: 1280, short: 720 })
		expect(nextStep({ width: 1280, height: 720, fps: 15, rates: lens.rates, sizes }, steer())).toEqual({
			fps: 15,
			long: 640,
			short: 480,
		})
		expect(nextStep({ width: 640, height: 480, fps: 15, rates: lens.rates, sizes }, steer())).toBeUndefined()
	})
	test('prefer=quality keeps waiting at full rate, unless the hardware refused outright', () => {
		expect(nextStep(lens, steer({ prefer: 'quality' }))).toBeUndefined()
		expect(nextStep(lens, steer({ prefer: 'quality' }), true)).toEqual({ fps: 30, long: 1920, short: 1080 })
	})
	test("sizes step through the camera's own, not a fixed ladder: the Pixel 10's 4K falls to 2688x1512", () => {
		const ladder = [
			{ long: 3840, short: 2160 },
			{ long: 2688, short: 1512 },
			{ long: 1920, short: 1080 },
		]
		expect(nextStep({ width: 3840, height: 2160, fps: 30, rates: [30], sizes: ladder }, steer())).toEqual({
			fps: 30,
			long: 2688,
			short: 1512,
		})
	})
	test('floors stop a step that would cross them, sizes included', () => {
		expect(nextStep({ ...lens, fps: 30 }, steer({ fps: '30..' }))).toEqual({ fps: 30, long: 1280, short: 720 })
		expect(nextStep({ ...lens, fps: 30 }, steer({ fps: '30..', size: '1920x1080..' }))).toBeUndefined()
	})
})

describe('climbs', () => {
	test('a set climbs once its phone reads below severe for the whole hold, and heat starts the hold over', () => {
		const stepped: Stepped = { caps: [] }
		expect(climbs(stepped, false, 0)).toBe(false)
		expect(climbs(stepped, true, 30_000)).toBe(false)
		expect(climbs(stepped, false, 40_000)).toBe(false)
		expect(climbs(stepped, false, 40_000 + COOL_HOLD_MS - 1)).toBe(false)
		expect(climbs(stepped, false, 40_000 + COOL_HOLD_MS)).toBe(true)
		expect(stepped.cool).toBeUndefined()
	})
})

test('steps stack and unwind one at a time', () => {
	const stepped = new Map<string, Stepped>()
	stepTo(stepped, 'p:wide', { fps: 30, long: 1920, short: 1080 })
	stepTo(stepped, 'p:wide', { fps: 15, long: 1920, short: 1080 })
	climbOne(stepped, 'p:wide')
	expect(stepped.get('p:wide')?.caps).toEqual([{ fps: 30, long: 1920, short: 1080 }])
	climbOne(stepped, 'p:wide')
	expect(stepped.size).toBe(0)
})

test('a hold asked again at or above the newest step stacks nothing, and one below it stacks', () => {
	const stepped = new Map<string, Stepped>()
	stepTo(stepped, 'p:screen', { fps: 15, long: 1280, short: 720 })
	stepTo(stepped, 'p:screen', { fps: 15, long: 1280, short: 720 })
	stepTo(stepped, 'p:screen', { fps: 30, long: 1280, short: 720 })
	expect(stepped.get('p:screen')?.caps).toEqual([{ fps: 15, long: 1280, short: 720 }])
	stepTo(stepped, 'p:screen', { fps: 30, long: 640, short: 480 })
	expect(stepped.get('p:screen')?.caps).toEqual([
		{ fps: 15, long: 1280, short: 720 },
		{ fps: 15, long: 640, short: 480 },
	])
})

test('a hold lower on one axis and higher on another tightens the newest step instead of loosening it', () => {
	const stepped = new Map<string, Stepped>()
	stepTo(stepped, 'p:screen', { fps: 15, long: 1920, short: 864 })
	stepTo(stepped, 'p:screen', { fps: 24, long: 1280, short: 720 })
	expect(stepped.get('p:screen')?.caps.at(-1)).toEqual({ fps: 15, long: 1280, short: 720 })
})

describe('screenCap', () => {
	/** The Pixel 5a's two lenses at thermal severe when its 864x1920 60 fps screen stalled both (12:16, measured). */
	const lenses = [
		{ stream: 'ultrawide', width: 1280, height: 720, fps: 15 },
		{ stream: 'wide', width: 1280, height: 720, fps: 15 },
	]
	test('the recorded screen beside two 720p15 lenses at severe asks no more than they hold, not its 60 fps', () => {
		expect(screenCap(lenses, true, steer())).toEqual({ fps: 15, long: 1280, short: 720 })
	})
	test('cool, beside no camera, or prefer=quality, the screen asks what it would', () => {
		expect(screenCap(lenses, false, steer())).toBeUndefined()
		expect(screenCap([], true, steer())).toBeUndefined()
		expect(screenCap(lenses, true, steer({ prefer: 'quality' }))).toBeUndefined()
	})
	test('the fastest and largest camera sets it, upright or not, and floors raise it', () => {
		const mixed = [
			{ width: 720, height: 1280, fps: 15 },
			{ width: 1920, height: 1080, fps: 10 },
		]
		expect(screenCap(mixed, true, steer())).toEqual({ fps: 15, long: 1920, short: 1080 })
		expect(screenCap(lenses, true, steer({ fps: '24..' }))).toEqual({ fps: 24, long: 1280, short: 720 })
	})
})

describe('directCollapsed', () => {
	test('the recorded 60-to-2.5 fps collapse is the direct path, a throttled or at-capacity phone is not', () => {
		expect(directCollapsed({ asked: 60, arriving: 2.5, hot: false })).toBe(true)
		expect(directCollapsed({ asked: 60, arriving: 27.5, hot: false })).toBe(false)
		expect(directCollapsed({ asked: 30, arriving: 20, hot: false })).toBe(false)
		expect(directCollapsed({ asked: 60, arriving: 2.5, hot: true })).toBe(false)
	})
})
