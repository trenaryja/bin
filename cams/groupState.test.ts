import { describe, expect, test } from 'bun:test'
import { feedName } from './core'
import { applyGroupState } from './groupState'
import { markFeed } from './recover'
import type { FeedStatus } from './status'

const screenFeed = (): FeedStatus => ({ feed: { phone: 'a', stream: 'screen' }, on: true, state: 'live' })
const applyToScreen = (status: FeedStatus, state: Parameters<typeof applyGroupState>[3]) =>
	applyGroupState({ feeds: [status], chosen: new Map() }, 'a', ['screen'], state)

describe('a refused screen', () => {
	test("the feed fails with the phone's cause, and keeps it", () => {
		const status = screenFeed()
		applyToScreen(status, { state: 'failed', error: "can't stream this phone's screen: no SurfaceControl" })
		expect(status).toMatchObject({ state: 'failed', error: "can't stream this phone's screen: no SurfaceControl" })
		applyToScreen(status, { state: 'stopped' })
		expect(status.state).toBe('failed')
	})
	test('a refusal beside other encoders keeps the streams it named until the feed leaves failed', () => {
		const status = screenFeed()
		applyToScreen(status, { state: 'failed', error: 'refused', beside: ['back', 'tele'] })
		expect(status.beside).toEqual(['back', 'tele'])
		applyToScreen(status, { state: 'stopped' })
		expect(status.beside).toEqual(['back', 'tele'])
		applyToScreen(status, { state: 'starting' })
		expect(status.beside).toBeUndefined()
		applyToScreen(status, { state: 'failed', error: 'no SurfaceControl' })
		expect(status.beside).toBeUndefined()
	})
	test('turning a refused feed off drops its failure, so `cams ls --json` shows no beside on an off or starting feed', () => {
		const feed = { phone: 'a', stream: 'screen' } as const
		const status: FeedStatus = { feed, on: false, state: 'off' }
		const feeds = new Map([[feedName(feed), status]])
		markFeed(feeds, feed, (entry) => void (entry.on = true))
		applyToScreen(status, { state: 'failed', error: 'refused', beside: ['back'] })
		markFeed(feeds, feed, (entry) => void (entry.on = false))
		expect(status).toEqual({ feed, on: false, state: 'off' })
		markFeed(feeds, feed, (entry) => void (entry.on = true))
		expect(status).toEqual({ feed, on: true, state: 'starting' })
	})
	test('display off is set while live, cleared by on, and dropped once the feed leaves live', () => {
		const status = screenFeed()
		applyToScreen(status, { state: 'display', off: true })
		expect(status.displayOff).toBe(true)
		applyToScreen(status, { state: 'display', off: false })
		expect(status.displayOff).toBeUndefined()
		applyToScreen(status, { state: 'display', off: true })
		applyToScreen(status, { state: 'retrying', error: 'x', retryInMs: 1 })
		expect(status.displayOff).toBeUndefined()
	})
})
