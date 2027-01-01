import { expect, test } from 'bun:test'
import * as R from 'remeda'
import { deviceReadings } from './computed'
import { AUTO, parseStreamOptions, UP_OPTIONS } from './core'
import { openDevices } from './devices'
import { serveSession } from './serve'
import { startSession } from './session'

const log = () => undefined

test('only its own page and programs here reach the feeds, never another site open in the browser', async () => {
	const options = parseStreamOptions(R.mapValues(UP_OPTIONS, R.prop('default')), AUTO)
	const devices = openDevices({}, { resolve: '', 'location-lift': 'off' })
	const session = startSession({ devices, options: () => options, log })
	const { url, stop } = await serveSession({
		session,
		port: 0,
		devices,
		readings: deviceReadings(devices, 'none'),
		log,
	})
	const { origin, port } = new URL(url)
	const status = async (headers: Record<string, string>) => (await fetch(`${url}/feeds`, { headers })).status

	expect(await status({})).toBe(200)
	expect(await status({ 'sec-fetch-site': 'none' })).toBe(200)
	expect(await status({ 'sec-fetch-site': 'same-origin', origin })).toBe(200)
	expect(await status({ origin: 'https://example.com' })).toBe(403)
	expect(await status({ 'sec-fetch-site': 'cross-site' })).toBe(403)
	expect(await status({ host: `example.com:${port}` })).toBe(403)

	await stop()
	await session.close()
})
