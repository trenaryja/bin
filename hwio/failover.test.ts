import { describe, expect, test } from 'bun:test'
import type { Feed } from './core'
import { failover, failoverPlan } from './failover'
import type { FeedState, FeedStatus } from './status'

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
	[...plan(table).shows].map(([down, { phone, stream }]) => [down, `${phone}:${stream}`])
const standing = (table: Record<string, [boolean, FeedState]>) =>
	plan(table).standby.map(({ phone, stream }) => `${phone}:${stream}`)

describe('failoverPlan', () => {
	test('a live feed shows itself and holds nothing', () =>
		expect(plan({ 'a:wide': [true, 'live'], 'b:wide': [false, 'off'] })).toEqual({ shows: new Map(), standby: [] }))
	test('a dead feed shows its first live backup', () =>
		expect(shown({ 'a:wide': [true, 'retrying'], 'b:wide': [true, 'live'], 'c:wide': [true, 'live'] })).toEqual([
			['a wide', 'b:wide'],
		]))
	test('a live backup is held while its feed is dead, and its chain stops there', () =>
		expect(standing({ 'a:wide': [true, 'failed'], 'b:wide': [true, 'live'], 'c:wide': [true, 'live'] })).toEqual([
			'b:wide',
		]))
	test('a backup nobody turned on stays held once live: held, going live and the plan agree step to step', () => {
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
			// fake reconcile: a held backup streams live; an unheld one stops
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
	test('a feed nothing wants gets no backup', () =>
		expect(plan({ 'a:wide': [false, 'off'], 'b:wide': [true, 'live'] })).toEqual({ shows: new Map(), standby: [] }))
	test('every backup down: none shows', () =>
		expect(shown({ 'a:wide': [true, 'failed'], 'b:wide': [true, 'failed'], 'c:wide': [false, 'failed'] })).toEqual([]))
})

const status = (spec: string, state: FeedState): [string, FeedStatus] => [
	name(spec),
	{ feed: feed(spec), on: true, state },
]
const nothing = () => undefined

/** A session of `statuses` with `chains`, whose reconcile drops what nothing wants, as the real one does. */
const session = (...statuses: [string, FeedStatus][]) => {
	const feeds = new Map(statuses)
	const taps: string[] = []
	const { check, follow } = failover({
		feeds,
		chains,
		tap: (from) => {
			taps.push(from)
			return nothing
		},
		enqueue: (_, work) => work(),
		reconcile: () => {
			for (const [feedName, { on, standby }] of feeds) if (!on && !standby) feeds.delete(feedName)
			return Promise.resolve()
		},
		log: nothing,
	})
	const move = (spec: string, state: FeedState) => {
		const moved = feeds.get(name(spec))
		if (moved) moved.state = state
		check()
	}
	return { feeds, taps, follow, move }
}

describe('failover', () => {
	test('a reader moves to the backup and back, and a backup nobody turned on goes again', () => {
		const { feeds, taps, follow, move } = session(status('a:wide', 'live'))
		follow('a wide', { frame: nothing })
		move('a:wide', 'retrying')
		expect(feeds.get('b wide')).toMatchObject({ on: false, standby: 1 })
		move('b:wide', 'live')
		expect(feeds.get('a wide')?.showing).toBe('b:wide')
		move('a:wide', 'live')
		expect(taps).toEqual(['a wide', 'b wide', 'a wide'])
		expect(feeds.get('a wide')?.showing).toBeUndefined()
		expect(feeds.keys().toArray()).toEqual(['a wide'])
	})
	test('a backup that is on stays once released', () => {
		const { feeds, move } = session(status('a:wide', 'retrying'), status('b:wide', 'live'))
		move('a:wide', 'retrying')
		move('a:wide', 'live')
		expect(feeds.get('b wide')).toMatchObject({ on: true, state: 'live' })
		expect(feeds.get('b wide')?.standby).toBeUndefined()
	})
})
