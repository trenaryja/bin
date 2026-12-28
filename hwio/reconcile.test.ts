import { describe, expect, test } from 'bun:test'
import { type Feed, feedName, type Group, type Stream } from './core'
import { reconciler } from './reconcile'
import type { FeedStatus } from './status'

const status = (phone: string, stream: string): FeedStatus => ({
	feed: { phone, stream },
	on: true,
	state: 'starting',
})

describe('reconciler', () => {
	test('a screen waiting for its phone cameras does not hold another phone back', async () => {
		const wanted: Feed[] = [
			{ phone: 'a', stream: 'wide' },
			{ phone: 'a', stream: 'screen' },
			{ phone: 'b', stream: 'wide' },
		]
		const feeds = new Map(wanted.map((feed) => [feedName(feed), status(feed.phone, feed.stream)]))
		const listeners = new Set<() => void>()
		const started: string[] = []
		const reconcile = reconciler({
			feeds,
			groups: new Map(),
			listeners,
			log: () => undefined,
			runnerFor: (phone: string, group: Group) => ({
				set: (streams: readonly Stream[]) => {
					if (streams.length > 0) started.push(`${phone}:${group}`)
					return Promise.resolve()
				},
			}),
		})
		const returned = await Promise.race([reconcile().then(() => true), Bun.sleep(200).then(() => false)])
		expect(returned).toBe(true)
		expect(started.toSorted()).toEqual(['a:camera', 'b:camera'])
		const wide = feeds.get('a wide')
		if (wide) wide.state = 'live'
		for (const listener of listeners) listener()
		await Bun.sleep(0)
		expect(started.toSorted()).toEqual(['a:camera', 'a:screen', 'b:camera'])
	})
})
