import { describe, expect, test } from 'bun:test'
import type { Feed } from './core'
import { failoverPlan, holdBackups, stoppable } from './failover'
import type { FeedState, FeedStatus } from './status'
import { obsView, slatesOf } from './tiles'

const feed = (spec: string): Feed => {
	const [phone = '', stream = ''] = spec.split(':', 2)
	return { phone, stream }
}
const name = (spec: string) => spec.replace(':', ' ')
/** Feeds by spec -> `[on, state]`. */
const states = (table: Record<string, [boolean, FeedState]>) =>
	new Map(Object.entries(table).map(([spec, [on, state]]) => [name(spec), { on, state }]))
const chains = new Map([[name('a:wide'), [feed('b:wide'), feed('c:wide')]]])
const plan = (table: Record<string, [boolean, FeedState]>) => failoverPlan(states(table), chains)
const shown = (table: Record<string, [boolean, FeedState]>) =>
	[...plan(table).shows].map(([tile, { phone, stream }]) => [tile, `${phone}:${stream}`])
const standing = (table: Record<string, [boolean, FeedState]>) =>
	plan(table).standby.map(({ phone, stream }) => `${phone}:${stream}`)

describe('failoverPlan', () => {
	test('a live feed shows itself and holds nothing', () =>
		expect(plan({ 'a:wide': [true, 'live'], 'b:wide': [false, 'off'] })).toEqual({ shows: new Map(), standby: [] }))
	test('a dead feed shows its first live backup', () =>
		expect(shown({ 'a:wide': [true, 'retrying'], 'b:wide': [true, 'live'], 'c:wide': [true, 'live'] })).toEqual([
			['a wide', 'b:wide'],
		]))
	test('a live backup is held while its tile is dead, and its chain stops there', () =>
		expect(standing({ 'a:wide': [true, 'failed'], 'b:wide': [true, 'live'], 'c:wide': [true, 'live'] })).toEqual([
			'b:wide',
		]))
	test('a backup off the wall stays held once live: held, going live and the plan agree step to step', () => {
		let table: Record<string, [boolean, FeedState]> = { 'a:wide': [true, 'retrying'] }
		const held = new Set<string>()
		const seen: string[][] = []
		for (let step = 0; step < 4; step++) {
			const { shows, standby } = plan(table)
			seen.push(
				shows
					.values()
					.map(({ phone, stream }) => `${phone}:${stream}`)
					.toArray(),
			)
			held.clear()
			for (const { phone, stream } of standby) held.add(`${phone}:${stream}`)
			// fake reconcile: a held backup streams live; an unheld one off the wall stops
			table = {
				'a:wide': [true, 'retrying'],
				'b:wide': [false, held.has('b:wide') ? 'live' : 'off'],
				'c:wide': [false, held.has('c:wide') ? 'live' : 'off'],
			}
		}
		expect(seen).toEqual([[], ['b:wide'], ['b:wide'], ['b:wide']])
	})
	test('a dead feed with no backup up holds its backups, a failed one skipped', () => {
		expect(standing({ 'a:wide': [true, 'retrying'] })).toEqual(['b:wide', 'c:wide'])
		expect(standing({ 'a:wide': [true, 'retrying'], 'b:wide': [false, 'failed'] })).toEqual(['c:wide'])
	})
	test('a later backup stands in while an earlier one is still starting', () =>
		expect(shown({ 'a:wide': [true, 'failed'], 'b:wide': [false, 'starting'], 'c:wide': [true, 'live'] })).toEqual([
			['a wide', 'c:wide'],
		]))
	test('swaps back: the feed live again shows itself and releases its backups', () =>
		expect(plan({ 'a:wide': [true, 'live'], 'b:wide': [false, 'live'] })).toEqual({ shows: new Map(), standby: [] }))
	test('a feed still starting shows a live backup but starts none', () => {
		expect(shown({ 'a:wide': [true, 'starting'], 'b:wide': [true, 'live'] })).toEqual([['a wide', 'b:wide']])
		expect(standing({ 'a:wide': [true, 'starting'] })).toEqual([])
	})
	test('a feed that is off in OBS has no tile to cover', () =>
		expect(plan({ 'a:wide': [false, 'off'], 'b:wide': [true, 'live'] })).toEqual({ shows: new Map(), standby: [] }))
	test('every backup down: no backup shows, so the slate does', () => {
		const table: Record<string, [boolean, FeedState]> = {
			'a:wide': [true, 'failed'],
			'b:wide': [true, 'failed'],
			'c:wide': [false, 'failed'],
		}
		expect(shown(table)).toEqual([])
		const feeds = Object.entries(table).map(([spec, [on, state]]) => ({ feed: feed(spec), on, state, error: 'x' }))
		expect(slatesOf(feeds, plan(table).shows).get('a wide')).toBe('offline')
	})
	test('with no chains, the slate shows as before, and never the error', () => {
		const feeds = [{ feed: feed('a:wide'), on: true, state: 'retrying' as const, error: 'x' }]
		expect(failoverPlan(states({ 'a:wide': [true, 'retrying'] }), new Map())).toEqual({ shows: new Map(), standby: [] })
		expect(slatesOf(feeds).get('a wide')).toBe('reconnecting…')
	})
	test('a live screen whose display is off says so on its tile; with it on, no slate', () => {
		const screen = { feed: feed('a:screen'), on: true, state: 'live' as const }
		expect(slatesOf([{ ...screen, displayOff: true }]).get('a screen')).toBe('display off')
		expect(slatesOf([screen]).size).toBe(0)
	})
	test('a tile covered by a backup has no slate', () => {
		const feeds = [{ feed: feed('a:wide'), on: true, state: 'retrying' as const, error: 'x' }]
		expect(slatesOf(feeds, new Map([['a wide', feed('b:wide')]])).size).toBe(0)
	})
})

const status = (spec: string, state: FeedState): [string, FeedStatus] => [
	name(spec),
	{ feed: feed(spec), on: true, state },
]
const view = (statuses: FeedStatus[]) =>
	obsView(statuses, {
		decode: 'browser',
		sizeOf: () => ({ width: 1, height: 1 }),
		urlOf: (f) => `u/${f.phone}`,
		portOf: () => undefined,
		fps: 30,
		shows: new Map([['a wide', feed('b:wide')]]),
	})

describe('obsView covers', () => {
	test('a backup on the wall fills the tile with its own source, so its first frame is a picture', () => {
		const { failovers } = view([
			{ feed: feed('a:wide'), on: true, state: 'retrying' },
			{ feed: feed('b:wide'), on: true, state: 'live' },
		])
		expect(failovers.get('a wide')).toEqual({ text: 'failover: b:wide', cover: 'b wide' })
	})
	test('a backup off the wall has no source to clone: the tile is repointed, labelled only', () => {
		const { failovers } = view([
			{ feed: feed('a:wide'), on: true, state: 'retrying' },
			{ feed: feed('b:wide'), on: false, state: 'live' },
		])
		expect(failovers.get('a wide')).toEqual({ text: 'failover: b:wide' })
	})
})

describe('holdBackups', () => {
	test('holds a backup, reconciles, and lets go of one it added when no longer asked for', async () => {
		const feeds = new Map<string, FeedStatus>([status('a:wide', 'retrying')])
		const seen: string[] = []
		const hold = holdBackups({
			feeds,
			enqueue: (_label, work) => work(),
			reconcile: () => Promise.resolve(void seen.push([...feeds].map(([n, f]) => `${n}:${f.standby ?? 0}`).join(','))),
			changed: () => undefined,
		})
		await hold([feed('b:wide')])
		expect(feeds.get('b wide')?.standby).toBe(1)
		expect(feeds.get('b wide')?.state).toBe('starting')
		await hold([feed('b:wide')])
		expect(seen).toHaveLength(2)
		await hold([])
		expect(seen.at(-1)).toBe('a wide:0,b wide:0')
		expect(feeds.has('b wide')).toBe(false)
	})
	test('a backup that is on the wall stays in the list when released', async () => {
		const feeds = new Map<string, FeedStatus>([status('a:wide', 'retrying'), status('b:wide', 'live')])
		const hold = holdBackups({
			feeds,
			enqueue: (_l, work) => work(),
			reconcile: () => Promise.resolve(),
			changed: () => undefined,
		})
		await hold([feed('b:wide')])
		await hold([])
		expect(feeds.get('b wide')).toMatchObject({ on: true, state: 'live' })
		expect(feeds.get('b wide')?.standby).toBeUndefined()
	})
})

describe('stopping the wall', () => {
	test('stoppable waits for a sync in flight, and runs none after stop', async () => {
		let runs = 0
		const gate = Promise.withResolvers<undefined>()
		const sync = stoppable(async () => {
			runs++
			if (runs === 1) await gate.promise
		})
		void sync.run()
		let stopped = false
		const stopping = sync.stop().then(() => (stopped = true))
		await Bun.sleep(5)
		expect(stopped).toBe(false)
		gate.resolve(undefined)
		await stopping
		await sync.run()
		expect(runs).toBe(1)
	})
})
