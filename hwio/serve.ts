import { messageOf } from '@trenaryja/config'
import type { ServerWebSocket } from 'bun'
import * as R from 'remeda'
import { z } from 'zod'
import { COMPUTER } from './computerName'
import { sessionRunning } from './control'
import { type Feed, feedSpec, groupOf, isAudio, parseFeed, parseOrient, SOUND } from './core'
import type { Devices } from './devices'
import { BACKLOG_MS, recentBytes } from './hub'
import type { Log } from './log'
import type { Session } from './session'
import { describeFeed, sessionEvents, type SessionStatus } from './status'
import { feedPage, viewMessage, WALL_PAGE } from './viewer'

const Change = z.object({ feeds: z.array(z.string()), to: z.union([z.boolean(), z.literal('toggle')]) })
const Turn = z.object({ phone: z.string(), orient: z.string() })
const Adjust = z.object({ feed: z.string(), settings: z.array(z.string()), ms: z.number().nonnegative() })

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

type Served = { session: Session; devices: Pick<Devices, 'offers' | 'isPhone'>; log: Log }
type Route = {
	/** What it is for; none for one only hwio's own pages ask. */
	help?: string
	answer: (request: Request, query: URLSearchParams) => Response | Promise<Response>
}

const feedReader =
	({ isPhone }: Served['devices']) =>
	(query: URLSearchParams) =>
		parseFeed(query.get('feed') ?? '', isPhone)

/** Every address a session answers at, bar the pages' `/ws`. */
const routesOf = ({ session, devices, log }: Served, feedIn: ReturnType<typeof feedReader>): Record<string, Route> => ({
	'GET /': {
		help: 'a page of every feed, live; ?feed=<feed>: that feed alone, for a browser or an OBS Browser Source',
		answer: (_, query) => {
			if (!query.has('feed')) return html(WALL_PAGE)
			const { phone, stream } = feedIn(query)
			return html(feedPage({ sound: isAudio(stream), echoes: phone === COMPUTER && groupOf(stream) === SOUND }))
		},
	},
	'GET /ts': {
		help: '?feed=<feed>[&mic]: that feed as MPEG-TS for any player, `mic` with its sound',
		answer: async (_, query) =>
			streamed(await session.stream(feedIn(query), { sound: query.has('mic') }), 'video/mp2t'),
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
		help: '{ feed, settings: ["zoom=2x", …], ms }: sets a camera (`hwio set`), numbers eased over `ms`, then the status',
		answer: async (request) => {
			const { feed, settings, ms } = Adjust.parse(await request.json())
			return Response.json(session.adjust(parseFeed(feed, devices.isPhone), settings, ms))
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
			: new Response(`hwio answers\n${routeHelp(routes)}\n`, { status: 404 })
	}
	const listen = () =>
		Bun.serve<Viewer>({
			port,
			hostname: '127.0.0.1',
			// A player watches as long as it likes, silent while a feed restarts: never cut for being idle.
			idleTimeout: 0,
			fetch: (request, server) =>
				isOurs(request, server.port)
					? answer(request, server).catch(
							(error: unknown) =>
								new Response(error instanceof z.ZodError ? z.prettifyError(error) : messageOf(error), { status: 400 }),
						)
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
