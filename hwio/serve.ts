import { messageOf } from '@trenaryja/config'
import type { ServerWebSocket } from 'bun'
import * as R from 'remeda'
import { z } from 'zod'
import { COMPUTER } from './computerName'
import { NO_ROUTE, sessionRunning } from './control'
import { deviceOf, type Feed, feedSpec, groupOf, isAudio, parseFeed, parseOrient, SNAP_FORMATS, SOUND } from './core'
import type { Devices } from './devices'
import { BACKLOG_MS, recentBytes } from './hub'
import type { Log } from './log'
import type { ReadingsHub } from './readingsHub'
import type { Session } from './session'
import { EVERY_OPTION, parseRates, type Reading, READINGS_OPTION } from './signals'
import { describeFeed, sessionEvents, type SessionStatus } from './status'
import type { OptionShape } from './steer'
import { PHOTO_NOTES } from './still'
import { feedPage, viewMessage, WALL_PAGE } from './viewer'

const Change = z.object({ feeds: z.array(z.string()), to: z.union([z.boolean(), z.literal('toggle')]) })
const Turn = z.object({ phone: z.string(), orient: z.string() })
const Photo = z.object({
	feed: z.string(),
	format: z.enum(SNAP_FORMATS.photo),
	orient: z.string(),
	patienceMs: z.int().positive(),
})
const PHOTO_TYPES = { jpg: 'image/jpeg', dng: 'image/x-adobe-dng' } as const
const Adjust = z.object({ feed: z.string(), settings: z.array(z.string()), ms: z.number().nonnegative() })

const refusal = (error: unknown, headers?: Record<string, string>) =>
	new Response(error instanceof z.ZodError ? z.prettifyError(error) : messageOf(error), { status: 400, headers })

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

/**
 * Whether a request comes from the served pages, a player or a program here, not another site: any page open in a browser
 * can dial 127.0.0.1, and its WebSocket would read the video, since no same-origin rule covers one.
 * - `Host`: a site can point its own name here.
 * - `Origin`: what a browser sends with a WebSocket and a POST.
 * - `Sec-Fetch-Site`: a plain cross-site GET carries no `Origin`, and `/ts` opens a feed.
 */
const isOurs = ({ url, headers }: Request, port: number | undefined) => {
	const { host, origin } = new URL(url)
	return (
		[`127.0.0.1:${port}`, `localhost:${port}`].includes(host) &&
		[null, origin].includes(headers.get('origin')) &&
		[null, 'none', 'same-origin'].includes(headers.get('sec-fetch-site'))
	)
}

const ended = (error: unknown) => ({ done: false as const, value: [{ error: messageOf(error) }] })

/** `passes` as lines of JSON, sent as fast as its reader takes them; answers once the first pass is in, so a device that can't be read is an error, not an empty stream. One that fails later ends with a line saying why (`readingsEnded`). */
const readingLines = async (passes: AsyncIterator<readonly Reading[], void>, stop: () => void) => {
	const encoder = new TextEncoder()
	const first = [await passes.next()]
	return new ReadableStream<Uint8Array>({
		pull: async (controller) => {
			const { done, value } = first.pop() ?? (await passes.next().catch(ended))
			const lines = done ? [] : value.map((line) => `${JSON.stringify(line)}\n`)
			if (lines.length > 0) controller.enqueue(encoder.encode(lines.join('')))
			if (done || 'error' in (value[0] ?? {})) controller.close()
		},
		cancel: stop,
	})
}

const html = (page: string) =>
	new Response(page, { headers: { 'content-type': 'text/html', 'cache-control': 'no-store' } })
const streamed = (body: ReadableStream<Uint8Array>, type: string) =>
	new Response(body, { headers: { 'content-type': type } })

type Viewer = { feed: Feed; passive: boolean; leave?: () => void }

/** Shows a feed on an open page's WebSocket until it closes. */
const show = (session: Session, viewer: ServerWebSocket<Viewer>) => {
	let skipping = false
	const backlog = recentBytes(BACKLOG_MS)
	viewer.data.leave = session.view(
		viewer.data.feed,
		{
			frame: (frame) => {
				// Once behind, nothing goes until a keyframe finds the backlog drained: a delta frame needs every one before it.
				skipping =
					viewer.getBufferedAmount() > backlog(performance.now(), frame.data.byteLength) || (skipping && !frame.key)
				if (!skipping) viewer.send(viewMessage(frame))
			},
			reset: () => viewer.send(new Uint8Array()),
		},
		viewer.data,
	)
}

type Served = {
	session: Session
	devices: Pick<Devices, 'offers' | 'isPhone'>
	readings: Pick<ReadingsHub, 'read'>
	log: Log
}
type Route = {
	/** What it is for; none for one only hwio's own pages ask. */
	help?: string
	answer: (request: Request, query: URLSearchParams) => Response | Promise<Response>
}

const feedReader =
	({ isPhone }: Served['devices']) =>
	(query: URLSearchParams) =>
		parseFeed(query.get('feed') ?? '', isPhone)

/** The rates `query` asks as `key`, in the words its `--<key>` takes. */
const ratesIn = (
	query: URLSearchParams,
	key: string,
	{ default: unasked, pattern, expected }: OptionShape & { pattern: RegExp },
) => {
	const asked = query.get(key) ?? unasked
	if (!pattern.test(asked)) throw new Error(`${key} takes ${expected}`)
	return parseRates(asked)
}

/** Every address a session answers at, bar the pages' `/ws`. */
const routesOf = (
	{ session, devices, readings, log }: Served,
	feedIn: ReturnType<typeof feedReader>,
): Record<string, Route> => ({
	'GET /': {
		help: 'a page of every feed, live; ?feed=<feed>: that feed alone, for a browser or an OBS Browser Source',
		answer: (_, query) => {
			if (!query.has('feed')) return html(WALL_PAGE)
			const { phone, stream } = feedIn(query)
			return html(feedPage({ sound: isAudio(stream), echoes: phone === COMPUTER && groupOf(stream) === SOUND }))
		},
	},
	'GET /ts': {
		help: "?feed=<feed>[&mic][&readings=<rates>]: that feed as MPEG-TS for any player, `mic` with its sound, `readings` with its device's in a data track (`hwio cat --readings <rates>`)",
		answer: async (_, query) => {
			const along = { sound: query.has('mic'), readings: ratesIn(query, 'readings', READINGS_OPTION) }
			return streamed(await session.stream(feedIn(query), along), 'video/mp2t')
		},
	},
	'GET /feeds': {
		help: "every feed's status, as `hwio ls --json`",
		answer: () => Response.json(session.status()),
	},
	'POST /feeds': {
		help: '{ feeds: [<feed>, …], to: true | false | "toggle" }: turns them on or off, then their status',
		answer: async (request) => {
			const { feeds, to } = Change.parse(await request.json())
			const parsed = feeds.map((spec) => parseFeed(spec, devices.isPhone))
			return Response.json(await session.set(parsed, to))
		},
	},
	'POST /orient': {
		help: "{ phone, orient }: points a phone's cameras another way (`hwio orient`), then the status",
		answer: async (request) => {
			const { phone, orient } = Turn.parse(await request.json())
			return Response.json(await session.orient(phone, parseOrient(orient)))
		},
	},
	'POST /settings': {
		help: '{ feed, settings: ["zoom=2x", …], ms }: sets a camera (`hwio set`), numbers eased over `ms`, then the status, with `unansweredMs` where the camera had not answered after that long (`--set-wait`), or `refused`, why, where the phone took none of it',
		answer: async (request) => {
			const { feed, settings, ms } = Adjust.parse(await request.json())
			return Response.json(await session.adjust(parseFeed(feed, devices.isPhone), settings, ms))
		},
	},
	'POST /photo': {
		help: '{ feed, format: "jpg" | "dng", orient, patienceMs }: a full-sensor photo from a camera that streams (`hwio snap --photo`), which streams on; exposure and focus get `patienceMs` to settle, half of the longest it takes',
		answer: async (request) => {
			const { feed, orient, ...asked } = Photo.parse(await request.json())
			const notes: string[] = []
			const noted = () => ({ [PHOTO_NOTES.header]: PHOTO_NOTES.write(notes) })
			try {
				const photo = await session.photo(parseFeed(feed, devices.isPhone), {
					...asked,
					orient: parseOrient(orient),
					log: (note) => void notes.push(note),
					signal: request.signal,
				})
				return new Response(photo, { headers: { 'content-type': PHOTO_TYPES[asked.format], ...noted() } })
			} catch (error) {
				return refusal(error, noted())
			}
		},
	},
	'GET /events': {
		help: 'everything now, then each change, a line of JSON each (`hwio watch --json`)',
		answer: () => streamed(eventStream(session), 'application/x-ndjson'),
	},
	'GET /devices': {
		help: 'each device and the streams it offers',
		answer: async () => Response.json(await devices.offers()),
	},
	'GET /sensors': {
		help: '?device=<device>[&every=<rates>][&once][&as=<name>]: its readings, a line of JSON each (`hwio cat <device>:sensors --every <rates>`; `once`: `hwio snap`), read once for all who ask; `GET /feeds` lists each reader by `as`, else its User-Agent',
		answer: async (request, query) => {
			const device = query.get('device')
			if (!device) throw new Error('sensors takes ?device=<device>')
			const rates = ratesIn(query, 'every', EVERY_OPTION)
			const left = new AbortController()
			const signal = AbortSignal.any([request.signal, left.signal])
			const who = query.get('as') ?? request.headers.get('user-agent') ?? undefined
			const passes = readings.read(deviceOf(device), rates, { once: query.has('once'), signal, who })
			return streamed(await readingLines(passes, () => left.abort()), 'application/x-ndjson')
		},
	},
	'GET /wall': {
		answer: () =>
			Response.json(
				session.status().feeds.map((status) => ({
					...R.pick(status, ['on', 'state']),
					spec: feedSpec(status.feed),
					text: describeFeed(status),
				})),
			),
	},
	'POST /log': {
		answer: async (request, query) => {
			log(`page: ${await request.text()}`, feedIn(query))
			return new Response()
		},
	},
})

const routeHelp = (routes: Record<string, Route>) =>
	R.entries(routes)
		.filter(([, { help }]) => help)
		.map(([route, { help }]) => `${route}  ${help}`)
		.join('\n')

/** Answers `routesOf` a session on 127.0.0.1's `port` until `stop`: any program of this computer may ask, no other computer and no web page. Refuses a port already held, naming what holds it. */
export const serveSession = async ({ port, ...served }: Served & { port: number }) => {
	const feedIn = feedReader(served.devices)
	const routes = routesOf(served, feedIn)
	const answer = async (request: Request, server: Bun.Server<Viewer>) => {
		const { pathname, searchParams } = new URL(request.url)
		if (pathname === '/ws') {
			const data = { feed: feedIn(searchParams), passive: searchParams.has('passive') }
			return server.upgrade(request, { data }) ? undefined : new Response('WebSocket only', { status: 400 })
		}
		const route = routes[`${request.method} ${pathname}`]
		return route
			? route.answer(request, searchParams)
			: new Response(`${NO_ROUTE}\n${routeHelp(routes)}\n`, { status: 404 })
	}
	const listen = () =>
		Bun.serve<Viewer>({
			port,
			hostname: '127.0.0.1',
			// A player watches as long as it likes, silent while a feed restarts: never cut for being idle.
			idleTimeout: 0,
			fetch: (request, server) =>
				isOurs(request, server.port)
					? answer(request, server).catch((error: unknown) => refusal(error))
					: new Response('another site asked — open the address hwio prints itself', { status: 403 }),
			websocket: {
				open: (viewer) => show(served.session, viewer),
				message: R.doNothing(),
				close: ({ data }) => data.leave?.(),
			},
		})
	const server = await Promise.try(listen).catch(async (error: unknown) => {
		if (!R.isObjectType(error) || !('code' in error) || error.code !== 'EADDRINUSE') throw error
		throw new Error(
			(await sessionRunning(port))
				? `a \`hwio up\` already runs on port ${port} — change its feeds with \`hwio on|off\`, or give this one another --port`
				: `another program holds port ${port} — give hwio another --port`,
			{ cause: error },
		)
	})
	return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) }
}
