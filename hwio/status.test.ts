import { describe, expect, test } from 'bun:test'
import { parseSignals } from './phoneSignals'
import { describeFeed, formatSession, healthOf, healthWarnings, sessionEvents, SessionStatus } from './status'

describe('feed status', () => {
	const live = {
		feed: { phone: 'my-phone', stream: 'back' },
		on: true,
		state: 'live',
		chosen: { width: 1920, height: 1080, fps: 60 },
	} as const
	const failing = {
		feed: { phone: 'desk-phone', stream: 'mic' },
		on: true,
		state: 'retrying',
		error: 'phone asleep',
	} as const
	const hot = {
		battery: 79,
		charging: false,
		temperatureC: 38.8,
		thermal: 'serious',
		'thermal.native': 'severe',
	} as const
	test('ls lines up each feed with its state', () =>
		expect(formatSession({ feeds: [live, failing], phones: {}, orient: {} })).toBe(
			'my-phone back   live 1920x1080 60fps\ndesk-phone mic  retrying: phone asleep',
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
			'my-phone back   live 1920x1080 60fps (59.8 arriving) · latency 150 ms (p95 190, ±4)\ndesk-phone mic  live · latency 120 ms (p95 130, ±4)',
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
		expect(formatSession({ feeds: [live], phones: { 'my-phone': hot }, orient: {} })).toBe(
			[
				'my-phone back  live 1920x1080 60fps',
				'',
				'my-phone       79% unplugged · 38.8°C · thermal serious',
				'               ⚠ thermal serious: Android throttles the camera (fps drops) — cool it, plug it in, or turn a feed off',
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
	test('hwio ls says a live screen is dark', () => {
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

// A Pixel 4 XL's on its charger, trimmed; the battery's `status` (4: not charging, as one held below full reads) and `scale` lines as `dumpsys battery` prints them.
const HELD_ON_CHARGER = `Current Battery Service state:
  AC powered: true
  USB powered: false
  Wireless powered: false
  status: 4
  level: 79
  scale: 100
  temperature: 287
Thermal Status: 4`

test('any powered source counts as charging in a phone’s health, whatever its battery’s status', () =>
	expect(healthOf(new Map(parseSignals(HELD_ON_CHARGER).map(({ name, value }) => [name, value])))).toEqual({
		battery: 79,
		charging: true,
		temperatureC: 28.7,
		thermal: 'critical',
		'thermal.native': 'critical',
	}))

describe('healthWarnings', () => {
	const cool = { battery: 50, charging: false, temperatureC: 30, thermal: 'fair', 'thermal.native': 'light' } as const
	test('nothing to say about a cool, charged phone', () => expect(healthWarnings(cool)).toEqual([]))
	test('a low battery warns only while unplugged', () => {
		expect(healthWarnings({ ...cool, battery: 15 })).toEqual(['battery 15% and unplugged: plug it in'])
		expect(healthWarnings({ ...cool, battery: 15, charging: true })).toEqual([])
	})
	test('severe heat throttles; emergency shuts the cameras off', () => {
		expect(healthWarnings({ ...cool, thermal: 'fair', 'thermal.native': 'moderate' })).toEqual([])
		expect(healthWarnings({ ...cool, thermal: 'critical', 'thermal.native': 'critical' })[0]).toContain('throttles')
		expect(healthWarnings({ ...cool, thermal: 'critical', 'thermal.native': 'emergency' })[0]).toContain(
			'shutting the cameras off',
		)
	})
})
