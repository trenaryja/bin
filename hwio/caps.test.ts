import { describe, expect, test } from 'bun:test'
import { ceilingKey, stepDownOverloaded } from './caps'
import { parseStreamOptions } from './core'
import { recoverFeeds, tick } from './recover'
import { defaults, enqueue, rig } from './recover.rig'

describe('a set its hardware refused', () => {
	test('steps one of its own sizes down, remembered at once, and asks no more from then on, climbing included', () => {
		const { recovery, saved } = rig('auto', [30], 0)
		recovery.ceilings.clear()
		const camera = {
			width: 4032,
			height: 3024,
			fps: 30,
			rates: [30],
			sizes: [
				{ long: 4032, short: 3024 },
				{ long: 3264, short: 2448 },
			],
		}
		expect(
			stepDownOverloaded(recovery, {
				phone: 'p',
				streams: ['wide'],
				chosen: new Map([['wide', camera]]),
				why: 'encoder failed',
			}),
		).toBe(true)
		expect(saved.at(-1)?.refused).toEqual({ 'p:wide': { long: 3264, short: 2448 } })
		const recovered = recoverFeeds({
			...recovery,
			rate: () => undefined,
			congested: () => false,
			enqueue,
			remembered: { ...recovery.remembered, load: () => saved.at(-1) ?? { ceilings: {}, relays: {} } },
		})
		const asked = parseStreamOptions(defaults, { width: 4032, height: 3024, fps: 30 })
		expect(recovered.cap('p', ['wide'], asked)).toMatchObject({ width: 3264, height: 2448, fps: 30 })
		const fast = parseStreamOptions(defaults, { width: 1920, height: 1080, fps: 240 })
		expect(recovered.cap('p', ['wide'], fast)).toMatchObject({ width: 1920, height: 1080, fps: 240 })
		recovered.close()
	})
	test('refused at thermal severe or worse, holds only until the phone cools to none, then retries once', async () => {
		const { recovery, saved, restarts, logs } = rig('auto', [30], 0)
		recovery.ceilings.clear()
		let thermal: 'none' | 'critical' = 'critical'
		recovery.health = () => ({
			battery: 100,
			charging: true,
			temperatureC: 40,
			thermal: thermal === 'none' ? 'nominal' : 'critical',
			'thermal.native': thermal,
		})
		const camera = {
			width: 4032,
			height: 3024,
			fps: 30,
			rates: [30],
			sizes: [
				{ long: 4032, short: 3024 },
				{ long: 3264, short: 2448 },
			],
		}
		const refuse = () =>
			stepDownOverloaded(recovery, { phone: 'p', streams: ['wide'], chosen: new Map([['wide', camera]]), why: 'x' })
		expect(refuse()).toBe(true)
		expect(saved).toHaveLength(0)
		expect(logs.at(-1)).toContain('while thermal critical')
		tick(recovery, enqueue)
		expect(restarts).toHaveLength(0)
		thermal = 'none'
		tick(recovery, enqueue)
		await Promise.resolve()
		expect(restarts).toEqual([['wide']])
		expect(recovery.refusedHot.size).toBe(0)
		thermal = 'critical'
		expect(refuse()).toBe(true)
		expect(saved.at(-1)?.refused).toEqual({ 'p:wide': { long: 3264, short: 2448 } })
	})
	test('in a 10-bit dynamic range, steps its rate down first, learned apart from its 8-bit mode', () => {
		const { recovery, saved } = rig('auto', [60, 30], 0)
		recovery.ceilings.clear()
		recovery.dynamicRange = () => 'hlg'
		const camera = {
			width: 1280,
			height: 720,
			fps: 60,
			rates: [60, 30],
			sizes: [
				{ long: 1280, short: 720 },
				{ long: 640, short: 360 },
			],
		}
		expect(
			stepDownOverloaded(recovery, { phone: 'p', streams: ['wide'], chosen: new Map([['wide', camera]]), why: 'x' }),
		).toBe(true)
		expect(saved.at(-1)?.refused).toEqual({ 'p:wide#hlg': { fps: 30 } })
	})
	test('with nothing smaller on its ladder, refuses nothing', () => {
		const { recovery } = rig('auto', [30], 0)
		const camera = { width: 640, height: 480, fps: 30, rates: [30], sizes: [{ long: 640, short: 480 }] }
		expect(
			stepDownOverloaded(recovery, { phone: 'p', streams: ['wide'], chosen: new Map([['wide', camera]]), why: 'x' }),
		).toBe(false)
		expect(recovery.refused.size).toBe(0)
	})
})

describe('ceilingKey', () => {
	test('a side’s default camera and its 1× glass share what’s learned', () => {
		expect(ceilingKey('p', ['back'])).toBe(ceilingKey('p', ['wide']))
		expect(ceilingKey('p', ['front', 'tele'])).toBe('p:front-wide+tele')
	})
})
