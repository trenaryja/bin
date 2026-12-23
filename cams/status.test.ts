import { describe, expect, test } from 'bun:test'
import { describeFeed, formatSession, healthWarnings, parseHealth, sessionEvents, SessionStatus } from './status'

describe('feed status', () => {
	const live = {
		feed: { phone: 'pixel-5a', stream: 'back' },
		on: true,
		state: 'live',
		chosen: { width: 1920, height: 1080, fps: 60 },
	} as const
	const failing = {
		feed: { phone: 'pixel-4-xl', stream: 'mic' },
		on: true,
		state: 'retrying',
		error: 'phone asleep',
	} as const
	const hot = { battery: 79, charging: false, temperatureC: 38.8, thermal: 'severe' } as const
	test('ls lines up each feed with its state', () =>
		expect(formatSession({ feeds: [live, failing], phones: {}, orient: {} })).toBe(
			'pixel-5a back   live 1920x1080 60fps\npixel-4-xl mic  retrying: phone asleep',
		))
	test('ls shows a read feed’s glass-to-Mac latency, mic included', () =>
		expect(
			formatSession({
				feeds: [
					{ ...live, arriving: 59.8, latency: { p50: 150, p95: 190, error: 4 } },
					{ ...failing, state: 'live', error: undefined, latency: { p50: 120, p95: 130, error: 4 } },
				],
				phones: {},
				orient: {},
			}),
		).toBe(
			'pixel-5a back   live 1920x1080 60fps (59.8 arriving) · latency 150 ms (p95 190, ±4)\npixel-4-xl mic  live · latency 120 ms (p95 130, ±4)',
		))
	test('a latency change alone is no watch event, as it moves every frame', () => {
		const at = '2026-12-17T00:00:00.000Z'
		const before = { feeds: [{ ...live, latency: { p50: 150, p95: 190, error: 4 } }], phones: {}, orient: {} }
		const after = { feeds: [{ ...live, latency: { p50: 160, p95: 200, error: 3 } }], phones: {}, orient: {} }
		expect(sessionEvents(before, after, at)).toEqual([])
	})
	test('ls --json carries latency through the session schema', () => {
		const feed = { ...live, latency: { p50: 150, p95: 190, error: 4 } }
		expect(SessionStatus.parse({ feeds: [feed], phones: {}, orient: {} }).feeds[0]?.latency).toEqual(feed.latency)
	})
	test('ls follows the feeds with each phone’s health and warnings', () =>
		expect(formatSession({ feeds: [live], phones: { 'pixel-5a': hot }, orient: {} })).toBe(
			[
				'pixel-5a back  live 1920x1080 60fps',
				'',
				'pixel-5a       79% unplugged · 38.8°C · thermal severe',
				'               ⚠ thermal severe: Android throttles the camera (fps drops) — cool it, plug it in, or turn a feed off',
			].join('\n'),
		))
	test('a live feed says the path its frames took, and a learned relay the trade it made', () => {
		const camera = { width: 1920, height: 1080, fps: 30 }
		expect(describeFeed({ ...live, chosen: { ...camera, path: 'direct' } })).toBe('live 1920x1080 30fps direct')
		expect(
			describeFeed({
				...live,
				chosen: { ...camera, path: 'relay' },
				learned: ['relay off (memory over latency)'],
			}),
		).toBe('live 1920x1080 30fps via relay · learned relay off (memory over latency)')
		expect(describeFeed({ ...live, chosen: camera })).toBe('live 1920x1080 30fps')
	})
	test('cams ls says a live screen is dark', () => {
		const dark = { feed: { phone: 'a', stream: 'screen' }, on: true, state: 'live' as const }
		expect(describeFeed({ ...dark, displayOff: true })).toBe('live · display off')
		expect(describeFeed(dark)).toBe('live')
	})
})

test('a live feed below its floor says so in ls', () =>
	expect(
		formatSession({
			feeds: [
				{
					feed: { phone: 'p', stream: 'wide' },
					on: true,
					state: 'live',
					chosen: { width: 1280, height: 720, fps: 24 },
					below: ['24 fps is below its floor of 30'],
				},
			],
			phones: {},
			orient: {},
		}),
	).toBe('p wide  live 1280x720 24fps ⚠ 24 fps is below its floor of 30'))

describe('parseHealth', () => {
	// `dumpsys battery` + the `Thermal Status` line, trimmed: a Pixel 7 Pro unplugged, a Pixel 4 XL on its charger.
	const DUMPSYS_7_PRO = `Current Battery Service state:
  AC powered: false
  USB powered: false
  Wireless powered: false
  Dock powered: false
 Time when the latest updated value of the Max charging current was sent via battery changed broadcast: +46d4h38m53s945ms
  level: 15
  scale: 100
  temperature: 359
  Charging state: 1
Thermal Status: 0`
	const DUMPSYS_4_XL = `Current Battery Service state:
  AC powered: true
  USB powered: false
  Wireless powered: false
  level: 79
  temperature: 287
Thermal Status: 4`
	test('reads level, tenths of °C, power and thermal status', () =>
		expect(parseHealth(DUMPSYS_7_PRO)).toEqual({ battery: 15, charging: false, temperatureC: 35.9, thermal: 'none' }))
	test('any powered source counts as charging', () =>
		expect(parseHealth(DUMPSYS_4_XL)).toEqual({ battery: 79, charging: true, temperatureC: 28.7, thermal: 'critical' }))
	test('no thermal status (Android 9 and older) reads as unknown', () =>
		expect(parseHealth(DUMPSYS_7_PRO.replace(/Thermal.*/u, ''))).toBeUndefined())
})

describe('healthWarnings', () => {
	const cool = { battery: 50, charging: false, temperatureC: 30, thermal: 'light' } as const
	test('nothing to say about a cool, charged phone', () => expect(healthWarnings(cool)).toEqual([]))
	test('a low battery warns only while unplugged', () => {
		expect(healthWarnings({ ...cool, battery: 15 })).toEqual(['battery 15% and unplugged: plug it in'])
		expect(healthWarnings({ ...cool, battery: 15, charging: true })).toEqual([])
	})
	test('severe heat throttles; emergency shuts the cameras off', () => {
		expect(healthWarnings({ ...cool, thermal: 'moderate' })).toEqual([])
		expect(healthWarnings({ ...cool, thermal: 'critical' })[0]).toContain('throttles')
		expect(healthWarnings({ ...cool, thermal: 'emergency' })[0]).toContain('shutting the cameras off')
	})
})
