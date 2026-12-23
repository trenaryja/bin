import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import * as R from 'remeda'
import { z } from 'zod'
import { parseFeed, parseOrient } from './core'
import type { Session } from './session'
import { sessionEvents, SessionStatus } from './status'

/** A running `cams up`'s control socket, one per OBS scene: `cams on|off|ls|watch|cat|snap --scene` finds the session by it. */
export const controlPath = (scene: string) => join(homedir(), '.cache/cams', `${encodeURIComponent(scene)}.sock`)

const Change = z.object({ feeds: z.array(z.string()), to: z.union([z.boolean(), z.literal('toggle')]) })
const Turn = z.object({ phone: z.string(), orient: z.string() })
const Adjust = z.object({ feed: z.string(), settings: z.array(z.string()), ms: z.number().nonnegative() })

/**
 * The endpoints:
 * - `GET /feeds` -> the session's status; `POST /feeds` a change -> applies it, then the same.
 * - `POST /orient` `{ phone, orient }` -> points that phone's cameras another way, then the session's status.
 * - `POST /settings` `{ feed, settings: ['zoom=2x', …], ms }` -> sets that feed's camera (`CONTROLS`), numbers eased over
 *   `ms`, then the session's status.
 * - `GET /stream?feed=<feed>[&mic]` -> that feed as MPEG-TS, streaming while the response is read; `mic` (the query's spelling) adds the feed's
 *   sound: a camera's phone's mic, a screen's playback audio.
 * - `GET /url?feed=<feed>[&mic]` -> the address any player opens the same stream at.
 * - `GET /events` -> NDJSON `SessionEvent`s: everything now, then each change.
 */
const call = (scene: string, path: string, body?: unknown) =>
	fetch(`http://cams${path}`, {
		unix: controlPath(scene),
		method: body === undefined ? 'GET' : 'POST',
		body: body === undefined ? undefined : JSON.stringify(body),
	})

const noSession = (scene: string) =>
	new Error(`no \`cams up\` running for OBS scene "${scene}" — start one (\`cams up\`), or name its --scene`)

export const sessionRunning = async (scene: string) =>
	existsSync(controlPath(scene)) &&
	(await call(scene, '/feeds')
		.then(() => true)
		.catch(() => false))

const eventStream = (session: Session) => {
	let unwatch: () => void = R.doNothing()
	const encoder = new TextEncoder()
	return new ReadableStream<Uint8Array>({
		start: (controller) => {
			let last: SessionStatus | undefined
			const emit = () => {
				const now = session.status()
				for (const event of sessionEvents(last, now, new Date().toISOString()))
					controller.enqueue(encoder.encode(`${JSON.stringify(event)}\n`))
				last = now
			}
			unwatch = session.watch(emit)
			emit()
		},
		cancel: () => unwatch(),
	})
}

const failure = (error: unknown) =>
	new Response(error instanceof Error ? error.message : String(error), { status: 400 })

/** A stream or event watch stays open while its reader does, silent while a feed restarts: never cut for being idle. */
// TODO [engine:bun@>1.4.5]: inline `idleTimeout: 0` typed; 1.4.5 ignores `timeout(request, 0)` on a unix socket (oven-sh/bun#43816) and types `idleTimeout` port-only (oven-sh/bun#46138), both fixed on main
const NEVER_IDLE: object = { idleTimeout: 0 }

/** Serves `session` on its scene's socket until `stop`. Refuses when another live session holds the scene; a socket left by one that died is cleared. */
export const serveControl = async (scene: string, session: Session) => {
	const path = controlPath(scene)
	if (existsSync(path)) {
		if (await sessionRunning(scene))
			throw new Error(
				`a \`cams up\` already runs for OBS scene "${scene}" — change its feeds with \`cams on|off\`, or give this one another --scene`,
			)
		rmSync(path)
	}
	mkdirSync(join(path, '..'), { recursive: true })
	const server = Bun.serve({
		unix: path,
		...NEVER_IDLE,
		fetch: async (request) => {
			const url = new URL(request.url)
			const get = request.method === 'GET'
			try {
				if (url.pathname === '/feeds' && get) return Response.json(session.status())
				if (url.pathname === '/feeds' && request.method === 'POST') {
					const change = Change.safeParse(await request.json().catch(() => undefined))
					if (!change.success) return new Response(change.error.message, { status: 400 })
					return Response.json(await session.set(change.data.feeds.map(parseFeed), change.data.to))
				}
				if (url.pathname === '/orient' && request.method === 'POST') {
					const turn = Turn.safeParse(await request.json().catch(() => undefined))
					if (!turn.success) return new Response(turn.error.message, { status: 400 })
					return Response.json(await session.orient(turn.data.phone, parseOrient(turn.data.orient)))
				}
				if (url.pathname === '/settings' && request.method === 'POST') {
					const adjust = Adjust.safeParse(await request.json().catch(() => undefined))
					if (!adjust.success) return new Response(adjust.error.message, { status: 400 })
					const { feed, settings, ms } = adjust.data
					return Response.json(session.adjust(parseFeed(feed), settings, ms))
				}
				const feed = () => parseFeed(url.searchParams.get('feed') ?? '')
				const sound = url.searchParams.has('mic')
				if (url.pathname === '/stream' && get) {
					const body = await session.stream(feed(), { sound })
					return new Response(body, { headers: { 'content-type': 'video/mp2t' } })
				}
				if (url.pathname === '/url' && get) return new Response(session.url(feed(), { sound }))
				if (url.pathname === '/events' && get)
					return new Response(eventStream(session), { headers: { 'content-type': 'application/x-ndjson' } })
			} catch (error) {
				return failure(error)
			}
			return new Response('not found', { status: 404 })
		},
	})
	return {
		stop: async () => {
			await server.stop(true)
			rmSync(path, { force: true })
		},
	}
}

/** `path` on the session running for `scene`: its response, or an error naming the cause. */
const ask = async (scene: string, path: string, body?: unknown) => {
	const response = await call(scene, path, body).catch((error: unknown) => {
		// No socket, or nothing listening on it: no session. Anything else broke a session that answered.
		const code = R.isObjectType(error) && 'code' in error ? error.code : undefined
		if (!existsSync(controlPath(scene)) || code === 'ECONNREFUSED' || code === 'ENOENT') throw noSession(scene)
		throw new Error(`the \`cams up\` for OBS scene "${scene}" dropped ${path.split('?', 1)[0]}: ${String(error)}`, {
			cause: error,
		})
	})
	if (!response.ok) throw new Error(await response.text())
	return response
}

export const controlSession = async (
	scene: string,
	change?: { feeds: string[]; to: boolean | 'toggle' },
): Promise<SessionStatus> => SessionStatus.parse(await (await ask(scene, '/feeds', change)).json())

export const orientSession = async (scene: string, phone: string, orient: string) =>
	SessionStatus.parse(await (await ask(scene, '/orient', { phone, orient })).json())

export const adjustSession = async (scene: string, spec: string, settings: string[], ms: number) =>
	SessionStatus.parse(await (await ask(scene, '/settings', { feed: spec, settings, ms })).json())

const feedQuery = (spec: string, sound: boolean) => `feed=${encodeURIComponent(spec)}${sound ? '&mic' : ''}`

export const urlFromSession = async (scene: string, spec: string, sound: boolean) =>
	(await ask(scene, `/url?${feedQuery(spec, sound)}`)).text()

export const streamFromSession = async (scene: string, spec: string, sound: boolean) => {
	const { body } = await ask(scene, `/stream?${feedQuery(spec, sound)}`)
	if (!body) throw new Error('the session answered with no stream')
	return body
}

export const sessionEventText = async (scene: string) => {
	const { body } = await ask(scene, '/events')
	if (!body) throw new Error('the session answered with no events')
	return body.pipeThrough(new TextDecoderStream())
}
