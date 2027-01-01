import * as R from 'remeda'
import { parseSettings } from './controls'
import { feedSpec, type Feed, type PhotoArgs } from './core'
import { Offer } from './devices'
import { lines } from './lines'
import type { Log } from './log'
import { asksAny, parseRates, ReadingsEnd } from './signals'
import { AdjustedStatus, SessionEvent, SessionStatus } from './status'
import { PHOTO_NOTES } from './still'

/** The address of a `hwio up` on this computer. */
const base = (port: number) => `http://127.0.0.1:${port}`

const refused = (error: unknown) => R.isObjectType(error) && 'code' in error && error.code === 'ECONNREFUSED'

/** The first line a `hwio up` answers a route it has none of with. Every `up` still running says these words: changing them leaves it unrecognized. */
export const NO_ROUTE = 'hwio answers'

/** `path` on the session at `port` (`routesOf` in `serve.ts`): its response, or an error naming the cause; `heard` gets the headers of either. */
const ask = async (
	port: number,
	path: string,
	{ body, signal, heard }: { body?: unknown; signal?: AbortSignal; heard?: (headers: Headers) => void } = {},
) => {
	const [route] = path.split('?', 1)
	const response = await fetch(`${base(port)}${path}`, {
		method: body === undefined ? 'GET' : 'POST',
		body: body === undefined ? undefined : JSON.stringify(body),
		signal,
	}).catch((error: unknown) => {
		if (refused(error))
			throw new Error(`no \`hwio up\` running on port ${port} — start one (\`hwio up\`), or name its --port`)
		throw new Error(`port ${port} dropped ${route}: ${String(error)}`, { cause: error })
	})
	heard?.(response.headers)
	if (response.ok) return response
	const said = await response.text()
	if (response.status === 404 && said.startsWith(`${NO_ROUTE}\n`))
		throw new Error(`the \`hwio up\` on port ${port} is older than this hwio and has no ${route}: restart it`)
	throw new Error(said)
}

/** The status of the session at `port`, once `change` is applied when given. */
export const controlSession = async (port: number, change?: { feeds: string[]; to: boolean | 'toggle' }) => {
	const status = SessionStatus.safeParse(await (await ask(port, '/feeds', { body: change })).json())
	if (!status.success)
		throw new Error(`port ${port} answers, but not as this hwio's \`up\`: restart \`hwio up\`, or name its --port`)
	return status.data
}

export const sessionRunning = (port: number) =>
	controlSession(port)
		.then(() => true)
		.catch(() => false)

export const orientSession = async (port: number, phone: string, orient: string) =>
	SessionStatus.parse(await (await ask(port, '/orient', { body: { phone, orient } })).json())

/** What `hwio set` says of each of `words` whose setting a rule holds on `feed`: who holds it, and when an ask for another value applies. Where the camera refused the held value, the other took effect, so nothing is said of it. */
const heldNotes = ({ feeds, rules = [] }: SessionStatus, feed: Feed, words: readonly string[]) => {
	const now = feeds.find((status) => feedSpec(status.feed) === feedSpec(feed))?.settings ?? {}
	return parseSettings(words).flatMap(({ key, typed, wire }) => {
		const holding = rules.findLast(({ device, options }) => device === feed.phone && Object.hasOwn(options, key))
		if (!holding || now[key] === undefined) return []
		const held = `${key}=${holding.options[key]}`
		// The same value waits for nothing, and the camera may yet refuse it: only who holds it is known.
		if (parseSettings([held]).some((setting) => setting.wire === wire)) return `rule ${holding.rule} holds ${held} too`
		if (now[key] === typed) return []
		return `rule ${holding.rule} holds ${held}: ${key}=${typed} applies once no rule holds ${key}`
	})
}

/** Sets `feed`'s camera in the session at `port`, numbers eased over `ms`; each setting a rule holds instead, a phone that refused them all, and a camera that has not answered, go to `log`. */
export const adjustSession = async (
	port: number,
	feed: Feed,
	{ settings, ms, log }: { settings: string[]; ms: number; log: Log },
) => {
	const body = { feed: feedSpec(feed), settings, ms }
	const status = AdjustedStatus.parse(await (await ask(port, '/settings', { body })).json())
	if (status.refused !== undefined) {
		log(
			`nothing was set, the phone refused it: ${status.refused}. If the feed is off, \`hwio on ${feedSpec(feed)}\` first, then set it again`,
			{ ...feed, level: 'warning' },
		)
		return status
	}
	for (const note of heldNotes(status, feed, settings)) log(note, feed)
	if (status.unansweredMs !== undefined)
		log(
			`the camera has not answered within ${status.unansweredMs / 1000} s: it may yet refuse or clamp what was set, and \`hwio ls\` shows what it keeps`,
			{ ...feed, level: 'warning' },
		)
	return status
}

/** A photo from a lens the session at `port` streams, which streams on; what the phone says of it goes to `log`. */
export const photoFromSession = async (
	port: number,
	phone: string,
	{ stream, ...asked }: PhotoArgs,
	{ log, signal }: { log: Log; signal: AbortSignal },
) => {
	const heard = (headers: Headers) => {
		for (const note of PHOTO_NOTES.read(headers.get(PHOTO_NOTES.header))) log(note)
	}
	const answer = await ask(port, '/photo', { body: { feed: feedSpec({ phone, stream }), ...asked }, signal, heard })
	return answer.bytes()
}

export const offersOf = async (port: number) => Offer.array().parse(await (await ask(port, '/devices')).json())

/** What a feed's MPEG-TS brings along: with `sound` a picture's sound (`soundOf`), and the `readings` asked, as `--readings` writes them. */
export type Along = { sound: boolean; readings: string }

const tsPath = (feed: Feed, { sound, readings }: Along) =>
	`/ts?feed=${encodeURIComponent(feedSpec(feed))}${sound ? '&mic' : ''}${asksAny(parseRates(readings)) ? `&readings=${encodeURIComponent(readings)}` : ''}`

/** The page of `feed`, for a browser or an OBS Browser Source. */
export const pageUrl = (port: number, feed: Feed) => `${base(port)}/?feed=${encodeURIComponent(feedSpec(feed))}`
/** The MPEG-TS address any player opens `feed` at. */
export const tsUrl = (port: number, feed: Feed, along: Along) => base(port) + tsPath(feed, along)

/** `feed` as MPEG-TS, streaming while it is read. `signal` ends the wait for it too: nothing comes back until its first bytes do. */
export const streamFromSession = async (port: number, feed: Feed, along: Along, signal: AbortSignal) => {
	const { body } = await ask(port, tsPath(feed, along), { signal })
	if (!body) throw new Error('the session answered with no stream')
	return body
}

/** `device`'s readings from the session at `port`, a line of JSON each, at `every`; `once`, one pass. Throws what the session says ended them (`ReadingsEnd`). */
export async function* readingsFromSession(
	port: number,
	{ device, every, once }: { device: string; every: string; once: boolean },
	signal: AbortSignal,
) {
	const query = new URLSearchParams({
		device,
		every,
		as: `hwio ${once ? 'snap' : 'cat'}, pid ${process.pid}`,
		...(once && { once: '' }),
	})
	const { body } = await ask(port, `/sensors?${query.toString()}`, { signal })
	if (!body) throw new Error('the session answered with no readings')
	for await (const line of lines(body)) {
		if (line.startsWith('{"error"')) throw new Error(ReadingsEnd.parse(JSON.parse(line)).error)
		yield `${line}\n`
	}
}

/** Each event of the session at `port`, everything first, until `signal` aborts or it stops. */
export async function* sessionEventsFrom(port: number, signal: AbortSignal) {
	const answer = await ask(port, '/events', { signal }).catch((error: unknown) => {
		if (!signal.aborted) throw error
	})
	const body = answer?.body
	if (!body) return
	// A stream that fails has ended, as the session stopped or `signal` aborted; a line that doesn't parse still throws.
	const coming = lines(body, { tail: false })
	for (;;) {
		const { value } = await coming.next().catch(() => ({ value: undefined }))
		if (value === undefined) return
		if (value) yield SessionEvent.parse(JSON.parse(value))
	}
}
