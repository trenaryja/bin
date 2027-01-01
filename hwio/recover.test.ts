import { afterEach, describe, expect, setSystemTime, test } from 'bun:test'
import { floorRate, retryCaps } from './caps'
import { groupOf, parseStreamOptions, type StreamOptions } from './core'
import { growsThroughRelay, GROWTH_KB_S, type MemorySample } from './growth'
import { afterDirectCollapse, holdableRate, mayLearnDirect, pickRate, recoverFeeds } from './recover'
import { defaults, enqueue, rig } from './recover.rig'
import type { Learned } from './remembered'
import { parseSteer } from './steer'

describe('holdableRate', () => {
	test('a feed short of its rate restarts at the slowest that carries what arrives', () => {
		expect(holdableRate([60, 30, 24, 15], 60, 27.5)).toBe(30)
		expect(holdableRate([60, 30, 24, 15], 60, 31)).toBe(30)
		expect(holdableRate([60, 30, 24, 15], 60, 8)).toBe(15)
		expect(holdableRate([30, 24, 15], 30, 20)).toBe(24)
	})
	test('a feed that slowing would cost frames stays', () => {
		expect(holdableRate([60, 30, 24, 15], 60, 50)).toBeUndefined()
		expect(holdableRate([24, 15], 24, 20.5)).toBeUndefined()
	})
})

describe('pickRate', () => {
	const rates = [60, 30, 24, 15]
	test('durable is holdableRate, as before prefer existed', () => {
		for (const arriving of [8, 20, 27.5, 31, 50])
			expect(pickRate('durable', rates, 60, arriving)).toBe(holdableRate(rates, 60, arriving))
	})
	test('quality keeps the fastest rate that carries 85% of what arrives, where durable takes the slowest that carries all', () => {
		expect(pickRate('durable', rates, 60, 22)).toBe(24)
		expect(pickRate('quality', rates, 60, 22)).toBe(30)
	})
	test('sync and latency step one rate below durable, and stop at the lowest', () => {
		expect(pickRate('sync', rates, 60, 27.5)).toBe(24)
		expect(pickRate('latency', rates, 60, 27.5)).toBe(24)
		expect(pickRate('latency', rates, 60, 8)).toBe(15)
	})
	test('a feed durable would leave stays under every prefer', () => {
		for (const prefer of ['quality', 'sync', 'latency'] as const)
			expect(pickRate(prefer, rates, 60, 50)).toBeUndefined()
	})
})

/** Sets the clock `seconds` into 2026. */
const at = (seconds: number) => setSystemTime(new Date(Date.UTC(2026, 0, 1, 0, 0, seconds)))

describe('climbing a cool cap', () => {
	afterEach(() => setSystemTime())
	test('a cap with no floor missed climbs one rate per wait, then lifts at what was asked, remembering nothing', () => {
		at(0)
		const { recovery, restarts, logs, saved } = rig('auto', [60, 30, 24], 0)
		retryCaps(recovery, enqueue)
		at(61)
		retryCaps(recovery, enqueue)
		expect(recovery.ceilings.get('p:wide')?.fps).toBe(30)
		expect(logs.at(-1)).toContain('held its 24 fps cap; trying 30 fps')
		at(122)
		retryCaps(recovery, enqueue)
		expect(recovery.ceilings.has('p:wide')).toBe(false)
		expect(logs.at(-1)).toContain('held its 30 fps cap; restarting without it')
		expect(restarts).toEqual([['wide'], ['wide']])
		expect(saved.every(({ ceilings }) => Object.keys(ceilings).length === 0)).toBe(true)
	})
	test('a cap at what was asked climbs nothing', () => {
		at(0)
		const { recovery, restarts } = rig('auto', [60, 30, 24], 0)
		recovery.asked.set('p:wide', { fps: 24, long: 1280, short: 720 })
		retryCaps(recovery, enqueue)
		at(61)
		retryCaps(recovery, enqueue)
		expect(restarts).toEqual([])
		expect(recovery.capRetries.size).toBe(0)
	})
	test("a cap at the rate asked but a smaller size climbs one of the lens's own sizes per wait, then lifts", () => {
		at(0)
		const { recovery, restarts, logs } = rig('auto', [24], 0)
		const sizes = [
			{ long: 1920, short: 1080 },
			{ long: 1600, short: 900 },
			{ long: 1280, short: 720 },
		]
		recovery.chosen = new Map([['p wide', { width: 1280, height: 720, fps: 24, rates: [24], sizes }]])
		recovery.asked.set('p:wide', { fps: 24, long: 1920, short: 1080 })
		retryCaps(recovery, enqueue)
		at(61)
		retryCaps(recovery, enqueue)
		expect(recovery.ceilings.get('p:wide')).toMatchObject({ fps: 24, long: 1600, short: 900 })
		expect(logs.at(-1)).toContain('held its 24 fps cap; trying 24 fps, 1600x900')
		at(122)
		retryCaps(recovery, enqueue)
		expect(recovery.ceilings.has('p:wide')).toBe(false)
		expect(restarts).toEqual([['wide'], ['wide']])
	})
})

const LADDER = [
	{ long: 3840, short: 2160 },
	{ long: 2688, short: 1512 },
	{ long: 1920, short: 1080 },
]

/** One phone streaming `wide` as `camera`, cool, arriving at 11 fps past a shortfall: its restarts, saves and the cap it learned. */
const fallShort = async (
	camera: { width: number; height: number; fps: number },
	steer: Record<string, unknown> = {},
) => {
	const restarts: string[][] = []
	const saves: Learned[] = []
	const runner = { set: (streams: readonly string[]) => Promise.resolve(void restarts.push([...streams])) }
	const feed = { phone: 'p', stream: 'wide' }
	const chosen = { ...camera, rates: [60, 30, 15], sizes: LADDER }
	const recovery = recoverFeeds({
		feeds: new Map([['p wide', { feed, on: true, state: 'live', chosen }]]),
		groups: new Map([['p\0camera', { phone: 'p', streams: ['wide'], runner }]]),
		chosen: new Map([['p wide', chosen]]),
		rate: () => 11,
		congested: () => false,
		enqueue,
		health: () => ({ battery: 80, charging: true, temperatureC: 30, thermal: 'nominal', 'thermal.native': 'none' }),
		steer: () => parseSteer({ ...defaults, ...steer }),
		relay: () => 'auto',
		dynamicRange: () => 'sdr',
		remembered: { load: () => ({ ceilings: {}, relays: {} }), save: (learned) => void saves.push(learned), where: 'x' },
		log: () => {},
		changed: () => {},
	})
	await Bun.sleep(1100)
	setSystemTime(new Date(Date.now() + 11_000))
	await Bun.sleep(1100)
	recovery.close()
	const capped = recovery.cap('p', ['wide'], parseStreamOptions(defaults, { width: 3840, height: 2160, fps: 60 }))
	return { restarts, saves, capped }
}

describe('a feed that falls short while cool', () => {
	afterEach(() => setSystemTime())
	test('restarts slower but remembers nothing: one shortfall may be a Wi-Fi burst', async () => {
		const { restarts, saves, capped } = await fallShort({ width: 1920, height: 1080, fps: 60 })
		expect(restarts).toEqual([['wide']])
		expect(capped.fps).toBe(15)
		expect(saves.every(({ ceilings }) => Object.keys(ceilings).length === 0)).toBe(true)
	})
	test('a rate below its fps floor gives up a size instead, at the rate asked', async () => {
		const { restarts, capped } = await fallShort({ width: 3840, height: 2160, fps: 30 }, { fps: '30..' })
		expect(restarts).toEqual([['wide']])
		expect([capped.fps, capped.width, capped.height]).toEqual([30, 2688, 1512])
	})
})

describe('retryCaps', () => {
	afterEach(() => setSystemTime())
	test('a floor missed waits, then raises the learned cap to the floor, not the top rate, each wait doubling', () => {
		setSystemTime(new Date('2026-01-01T00:00:00Z'))
		const { recovery, restarts, logs } = rig('30..')
		retryCaps(recovery, enqueue)
		expect(restarts).toEqual([])
		setSystemTime(new Date('2026-01-01T00:01:01Z'))
		retryCaps(recovery, enqueue)
		expect(restarts).toEqual([['wide']])
		expect(recovery.ceilings.get('p:wide')?.fps).toBe(30)
		expect(logs[0]).toContain('24 fps is below its floor of 30; retrying at 30 fps, not its learned 24 fps cap')
		expect(recovery.capRetries.get('p:wide')?.wait).toBe(120_000)
	})
	test('a floor above the next rate up asks for that rate: the recorded 60 floor on a 24 hold asks 30', () => {
		setSystemTime(new Date('2026-01-01T00:00:00Z'))
		const { recovery } = rig('60..')
		retryCaps(recovery, enqueue)
		setSystemTime(new Date('2026-01-01T00:01:01Z'))
		retryCaps(recovery, enqueue)
		expect(recovery.ceilings.get('p:wide')?.fps).toBe(30)
	})
	test('floorRate: the floor when below the next rate up, else the next rate up, never above the top', () => {
		expect(floorRate({ fps: 24, rates: [60, 30, 24] }, 28)).toBe(28)
		expect(floorRate({ fps: 24, rates: [60, 30, 24] }, undefined)).toBe(30)
		expect(floorRate({ fps: 60, rates: [60, 30] }, 60)).toBe(60)
	})
	test('a floor missed with no rate above the held cap restarts nothing and logs nothing', () => {
		setSystemTime(new Date('2026-01-01T00:00:00Z'))
		const { recovery, restarts, logs } = rig('30..', [24, 15])
		retryCaps(recovery, enqueue)
		setSystemTime(new Date('2026-01-01T00:01:01Z'))
		retryCaps(recovery, enqueue)
		expect(restarts).toEqual([])
		expect(logs).toEqual([])
		expect(recovery.ceilings.get('p:wide')?.fps).toBe(24)
		expect(recovery.capRetries.get('p:wide')?.wait).toBe(120_000)
	})
	test('a floor met, or no floor, retries nothing and forgets its wait', () => {
		setSystemTime(new Date('2026-01-01T00:00:00Z'))
		for (const fps of ['24..', 'auto']) {
			const { recovery, restarts } = rig(fps)
			recovery.capRetries.set('p:wide', { at: 0, wait: 60_000 })
			retryCaps(recovery, enqueue)
			expect(restarts).toEqual([])
			expect(recovery.capRetries.size).toBe(0)
		}
	})
})

/** Readings a minute apart from `kb`, growing `perSecond` kB each second. */
const readings = (perSecond: number, count: number): MemorySample[] =>
	Array.from({ length: count }, (_, minute) => ({ kb: 400_000 + perSecond * 60 * minute, at: minute * 60_000 }))

describe('growsThroughRelay', () => {
	test('the recorded relay growth reads as a leak once three minutes are in', () => {
		// Pixel 4 XL, wide+tele 60 fps through the relay: +193 kB/s.
		expect(growsThroughRelay(readings(193, 3))).toBe(false)
		expect(growsThroughRelay(readings(193, 4))).toBe(true)
		expect(growsThroughRelay(readings(245, 4))).toBe(true)
	})
	test('the recorded direct drift, and a camera service holding still, are not', () => {
		expect(growsThroughRelay(readings(-17, 6))).toBe(false)
		expect(growsThroughRelay(readings(0, 6))).toBe(false)
		expect(GROWTH_KB_S).toBeGreaterThan(0)
	})
	test('one allocation as the cameras open, then flat, is not', () => {
		const opened = readings(0, 5).map((sample, index) => ({ ...sample, kb: sample.kb + (index > 0 ? 40_000 : 0) }))
		expect(growsThroughRelay(opened)).toBe(false)
	})
})

describe('afterDirectCollapse', () => {
	test('durable and quality go back through the relay; sync and latency slow down', () => {
		expect(afterDirectCollapse('durable')).toBe('relay')
		expect(afterDirectCollapse('quality')).toBe('relay')
		expect(afterDirectCollapse('sync')).toBe('slower')
		expect(afterDirectCollapse('latency')).toBe('slower')
	})
})

describe('learning a relay path', () => {
	const options = { ...parseStreamOptions(defaults, { width: 1920, height: 1080, fps: 60 }) }
	const via = {
		width: 1920,
		height: 1080,
		fps: 60,
		rates: [60],
		sizes: [{ long: 1920, short: 1080 }],
		path: 'relay' as const,
	}
	const start = (
		relay: StreamOptions['relay'],
		{
			prefer = 'durable',
			routes = {},
		}: { prefer?: string; routes?: Partial<typeof via & { needs: 'turn' | 'clock' }> } = {},
	) => {
		const restarts: string[][] = []
		const saves: Learned[] = []
		const runner = { set: (streams: readonly string[]) => Promise.resolve(void restarts.push([...streams])) }
		const recovery = recoverFeeds({
			feeds: new Map(),
			groups: new Map([['p\0camera', { phone: 'p', streams: ['tele', 'wide'], runner }]]),
			chosen: new Map([
				['p tele', { ...via, ...routes }],
				['p wide', { ...via, ...routes }],
			]),
			rate: () => undefined,
			congested: () => false,
			enqueue,
			health: () => undefined,
			steer: () => parseSteer({ ...defaults, prefer }),
			relay: () => relay,
			dynamicRange: () => 'sdr',
			remembered: {
				load: () => ({ ceilings: {}, relays: {} }),
				save: (learned) => void saves.push(learned),
				where: 'x',
			},
			log: () => {},
			changed: () => {},
		})
		// As a session does before each start: what the set asks.
		recovery.cap('p', ['tele', 'wide'], options)
		return { recovery, restarts, saves }
	}
	afterEach(() => setSystemTime())
	const listen = (recovery: ReturnType<typeof start>['recovery'], perSecond: number) => {
		for (const [minute, { kb }] of readings(perSecond, 4).entries()) {
			setSystemTime(new Date(2026, 0, 1, 0, minute))
			recovery.heard('p', kb)
		}
	}
	test('a relay=auto set whose camera service keeps growing runs straight to the encoder from then on, remembered', () => {
		const { recovery, restarts, saves } = start('auto')
		expect(recovery.route('p', ['tele', 'wide'], options).relay).toBe('auto')
		listen(recovery, 193)
		expect(restarts).toEqual([['tele', 'wide']])
		expect(saves.at(-1)?.relays).toEqual({ 'p:tele+wide@60': 'off' })
		expect(recovery.route('p', ['wide', 'tele'], options).relay).toBe('off')
		expect(recovery.learnedOf('p', 'tele')).toEqual(['relay off (memory over latency)'])
		recovery.close()
	})
	test('a relay path learned at one rate leaves the set at another rate to its own pick', () => {
		const { recovery } = start('auto')
		listen(recovery, 193)
		recovery.cap('p', ['tele', 'wide'], { ...options, fps: 240 })
		expect(recovery.route('p', ['tele', 'wide'], { ...options, fps: 240 }).relay).toBe('auto')
		recovery.cap('p', ['tele', 'wide'], options)
		expect(recovery.route('p', ['tele', 'wide'], options).relay).toBe('off')
		recovery.close()
	})
	test('a set a stream of which needs turning upright or a clock move keeps the relay, however its memory grows', () => {
		for (const needs of ['turn', 'clock'] as const) {
			const { recovery, restarts } = start('auto', { routes: { needs } })
			listen(recovery, 193)
			expect(restarts).toEqual([])
			expect(recovery.route('p', ['tele', 'wide'], options).relay).toBe('auto')
			recovery.close()
		}
	})
	test('sync and latency keep the relay, whose latency was lower; durable and quality leave it', () => {
		const learned: Record<string, boolean> = {}
		for (const prefer of ['sync', 'latency', 'durable', 'quality']) {
			const { recovery, restarts } = start('auto', { prefer })
			listen(recovery, 193)
			recovery.close()
			learned[prefer] = restarts.length > 0
		}
		expect(learned).toEqual({ sync: false, latency: false, durable: true, quality: true })
	})
	test('a stream whose route is unreported is not learned off the relay', () =>
		expect(mayLearnDirect('durable', [{ path: 'relay' }, undefined])).toBe(false))
	test('a set that holds still learns nothing', () => {
		const { recovery, restarts } = start('auto')
		listen(recovery, -17)
		expect(restarts).toEqual([])
		recovery.close()
	})
	test('a relay the user set (flag or config) is never learned over', () => {
		for (const relay of ['on', 'off'] as const) {
			const { recovery, restarts } = start(relay)
			listen(recovery, 193)
			expect(restarts).toEqual([])
			expect(recovery.route('p', ['tele', 'wide'], { ...options, relay }).relay).toBe(relay)
			recovery.close()
		}
	})
})

describe('a stall under thermal severe', () => {
	afterEach(() => setSystemTime())
	const options = parseStreamOptions(defaults, { width: 1920, height: 1080, fps: 60 })
	const run = async (prefer: string, stream = 'wide') => {
		const restarts: string[][] = []
		const saves: Learned[] = []
		const runner = { set: (streams: readonly string[]) => Promise.resolve(void restarts.push([...streams])) }
		const feed = { phone: 'p', stream }
		const recovery = recoverFeeds({
			feeds: new Map([[`p ${stream}`, { feed, on: true, state: 'live' }]]),
			groups: new Map([[`p\0${groupOf(stream)}`, { phone: 'p', streams: [stream], runner }]]),
			chosen: new Map([
				['p wide', { width: 1920, height: 1080, fps: 60, rates: [60, 30, 15], sizes: [{ long: 1920, short: 1080 }] }],
			]),
			rate: () => 0,
			congested: () => false,
			enqueue,
			health: () => ({ battery: 80, charging: true, temperatureC: 45, thermal: 'serious', 'thermal.native': 'severe' }),
			steer: () => parseSteer({ ...defaults, prefer }),
			relay: () => 'auto',
			dynamicRange: () => 'sdr',
			remembered: {
				load: () => ({ ceilings: {}, relays: {} }),
				save: (learned) => void saves.push(learned),
				where: 'x',
			},
			log: () => {},
			changed: () => {},
		})
		// The watcher notes the stall's start on one tick and acts once five seconds have passed on a later one.
		await Bun.sleep(1100)
		setSystemTime(new Date(Date.now() + 6000))
		await Bun.sleep(1100)
		recovery.close()
		return { recovery, restarts, saves }
	}
	test('restarts the group one rate down and stays live, remembering nothing', async () => {
		const { recovery, restarts, saves } = await run('durable')
		expect(restarts).toEqual([['wide']])
		expect(recovery.cap('p', ['wide'], options).fps).toBe(30)
		expect(saves).toEqual([])
	})
	test('prefer=quality restarts the same way as before, at full rate', async () => {
		const { recovery, restarts } = await run('quality')
		expect(restarts).toEqual([['wide']])
		expect(recovery.cap('p', ['wide'], options).fps).toBe(60)
	})
	test('a quiet sound submix is not stall-checked like video', async () => {
		const { restarts } = await run('durable', 'sound')
		expect(restarts).toEqual([])
	})
})

describe('a set refused straight to the encoder', () => {
	const camera = { width: 3264, height: 2448, fps: 30, rates: [30], sizes: [{ long: 3264, short: 2448 }] }
	test('learns the relay first, remembered, before any size', () => {
		const saves: Learned[] = []
		const recovery = recoverFeeds({
			feeds: new Map(),
			groups: new Map(),
			chosen: new Map(),
			rate: () => undefined,
			congested: () => false,
			enqueue,
			health: () => undefined,
			steer: () => parseSteer(defaults),
			relay: () => 'auto',
			dynamicRange: () => 'sdr',
			remembered: {
				load: () => ({ ceilings: {}, relays: {} }),
				save: (learned) => void saves.push(learned),
				where: 'x',
			},
			log: () => {},
			changed: () => {},
		})
		const direct = new Map([['wide', { ...camera, path: 'direct' as const }]])
		expect(recovery.overloaded('p', ['wide'], direct, 'device error')).toBe(true)
		expect(saves.at(-1)).toMatchObject({ relays: { 'p:wide': 'on' }, refused: {} })
		// Through the relay now, a refusal steps the size: nothing smaller here, so it fails.
		expect(recovery.overloaded('p', ['wide'], new Map([['wide', { ...camera, path: 'relay' as const }]]), 'x')).toBe(
			false,
		)
		recovery.close()
	})
})
