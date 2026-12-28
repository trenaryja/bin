import { expect, test } from 'bun:test'

import { parseFeed } from './core'
import { feedHub } from './hub'
import { serveFeeds } from './viewer'

const source = () => undefined

test('only its own page and players reach the feeds, never another site open in the browser', async () => {
	const stop = new AbortController()
	const { tsUrl, done } = serveFeeds({
		source,
		hub: feedHub(source),
		signal: stop.signal,
		log: () => undefined,
		pipe: () => Promise.resolve(new Blob(['ts']).stream()),
		hold: () => 0,
	})
	const address = tsUrl(parseFeed('desk-phone:back'), false)
	const { origin, port } = new URL(address)
	const status = async (headers: Record<string, string>) => (await fetch(address, { headers })).status

	expect(await status({})).toBe(200)
	expect(await status({ 'sec-fetch-site': 'none' })).toBe(200)
	expect(await status({ 'sec-fetch-site': 'same-origin', origin })).toBe(200)
	expect(await status({ origin: 'https://example.com' })).toBe(403)
	expect(await status({ 'sec-fetch-site': 'cross-site' })).toBe(403)
	expect(await status({ host: `example.com:${port}` })).toBe(403)

	stop.abort()
	await done
})
