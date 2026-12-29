import { $ } from 'bun'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { OBSWebSocket, OBSWebSocketError, type OBSRequestTypes } from 'obs-websocket-js'
import * as R from 'remeda'
import { z } from 'zod'
import { controlSession, offersOf, pageUrl, sessionEventsFrom } from './control'
import { AUTO, feedName, feedSpec, isAudio, type Feed, type Picture } from './core'
import type { Log } from './log'
import { serialQueue } from './queue'
import { installHint, toolPath } from './tools'

/** Starts OBS's own `program` in its tray, outliving hwio; from its own folder, where its Windows build looks for its data. */
const startInTray = (program: string) =>
	Bun.spawn([program, '--minimize-to-tray'], {
		cwd: dirname(program),
		stdio: ['ignore', 'ignore', 'ignore'],
		detached: true,
	}).unref()

type Install = { settings: string; isUp: () => Promise<boolean>; start: () => unknown }
const isRunning = async (name: string) => (await $`pgrep -x ${name}`.nothrow().quiet()).exitCode === 0
/** OBS on each system: where it keeps its settings, and how to find and start it. */
const INSTALLS: Partial<Record<NodeJS.Platform, Install>> = {
	darwin: {
		settings: join(homedir(), 'Library/Application Support/obs-studio'),
		isUp: () => isRunning('OBS'),
		start: async () => {
			// Not in its tray, as elsewhere: on macOS an OBS whose window never showed crashes as it quits (seen twice; obs-studio#14315).
			const opened = await $`open -g -a OBS`.nothrow().quiet()
			if (opened.exitCode !== 0) throw new Error(installHint('obs'))
		},
	},
	linux: {
		settings: join(process.env.XDG_CONFIG_HOME ?? join(homedir(), '.config'), 'obs-studio'),
		isUp: () => isRunning('obs'),
		start: () => startInTray(toolPath('obs')),
	},
	win32: {
		settings: join(process.env.APPDATA ?? '', 'obs-studio'),
		isUp: async () => (await $`tasklist /FI ${'IMAGENAME eq obs64.exe'}`.quiet().text()).includes('obs64.exe'),
		start: () => {
			const program = join(process.env.ProgramFiles ?? '', 'obs-studio', 'bin', '64bit', 'obs64.exe')
			if (!existsSync(program)) throw new Error(installHint('obs'))
			startInTray(program)
		},
	},
}
const installed = () => {
	const install = INSTALLS[process.platform]
	if (!install) throw new Error(`hwio finds OBS on macOS, Linux and Windows, not ${process.platform}`)
	return { ...install, config: join(install.settings, 'plugin_config/obs-websocket/config.json') }
}

/** OBS's own WebSocket settings, the one home of its port and password. */
const WsConfig = z.looseObject({
	server_port: z.number().default(4455),
	auth_required: z.boolean().optional(),
	server_password: z.string().optional(),
})
const readWsConfig = () => {
	const { config } = installed()
	return WsConfig.parse(existsSync(config) ? JSON.parse(readFileSync(config, 'utf8')) : {})
}
const wsUrl = () => `ws://127.0.0.1:${readWsConfig().server_port}`

/** Connected and ready: a freshly launched OBS accepts the socket before it can serve requests (code 207, happened). */
const tryConnect = async () => {
	const { auth_required: locked, server_password: password } = readWsConfig()
	const obs = new OBSWebSocket()
	await obs.connect(wsUrl(), locked ? password : undefined)
	try {
		await obs.call('GetSceneList')
		return obs
	} catch (error) {
		await obs.disconnect()
		throw error
	}
}

/** How long a cold OBS gets to answer; launch to first answered request measured 3.1–6.3 s. */
const LAUNCH_WAIT = { attempts: 30, intervalMs: 500 }

/** Connects to OBS's built-in WebSocket server; with OBS down, switches the server on and starts OBS in the background. */
const connectObs = async () => {
	const running = await tryConnect().catch(() => undefined)
	if (running) return running
	const { config, isUp, start } = installed()
	if (await isUp())
		throw new Error(
			`OBS is running but its WebSocket server didn't answer at ${wsUrl()}: Tools -> WebSocket Server Settings -> Enable, then rerun`,
		)
	// OBS rewrites this file on exit, so it's edited only while OBS is down.
	mkdirSync(dirname(config), { recursive: true })
	writeFileSync(config, JSON.stringify({ ...readWsConfig(), server_enabled: true }, undefined, 2))
	await start()
	for (let attempt = 0; attempt < LAUNCH_WAIT.attempts; attempt++) {
		await Bun.sleep(LAUNCH_WAIT.intervalMs)
		const obs = await tryConnect().catch(() => undefined)
		if (obs) return obs
	}
	throw new Error(
		`OBS started but its WebSocket server never answered at ${wsUrl()} — a dialog in OBS may be waiting on you`,
	)
}

/** Runs `run` on a ready connection to OBS, started when it's down; OBS's refusals come back as one-line errors naming the problem. */
const withObs = async <T>(run: (obs: OBSWebSocket) => Promise<T>) => {
	const obs = await connectObs()
	try {
		return await run(obs)
	} catch (error) {
		throw error instanceof OBSWebSocketError ? new Error(`OBS refused: ${error.message} (code ${error.code})`) : error
	} finally {
		await obs.disconnect()
	}
}

/** hwio's scene in OBS, a shelf: every feed's source sits there hidden, for the user's own scenes to take from. */
const SHELF = 'hwio'

/** obs-websocket's `ResourceAlreadyExists`. */
const isTaken = (error: unknown) => error instanceof OBSWebSocketError && error.code === 601

/** The feed a Browser Source shows, read off its page's address, so one renamed in OBS is still known; none for a page not hwio's. */
const feedShownBy = (url: unknown) => {
	const page = typeof url === 'string' ? URL.parse(url) : null
	return page?.hostname === '127.0.0.1' ? page.searchParams.get('feed') : null
}

/** Every source in OBS that shows a feed, by hand or by hwio. */
const feedSources = async (obs: OBSWebSocket) => {
	const { inputs } = await obs.call('GetInputList', { inputKind: 'browser_source' })
	const sources = await Promise.all(
		inputs.map(async (input) => {
			const inputName = z.string().parse(input.inputName)
			const { inputSettings } = await obs.call('GetInputSettings', { inputName })
			return { inputName, inputSettings, spec: feedShownBy(inputSettings.url) }
		}),
	)
	return sources.filter(({ spec }) => spec !== null)
}

type Offered = { feed: Feed; picture?: Pick<Picture, 'width' | 'height'> }

/** A picture's size for its source: only one of another shape or with more detail replaces the source's own, since OBS moves everything laid out around a source that resizes, and the page scales the rest to fit. */
const sizeFor = ({ width, height }: Record<string, unknown>, picture: Offered['picture']) => {
	if (!picture || typeof width !== 'number' || typeof height !== 'number') return picture
	const sameShape = Math.abs(width / height - picture.width / picture.height) < 0.02
	return sameShape && picture.width <= width ? undefined : picture
}

/** Gives OBS a source for each feed, where none shows it yet, and keeps each one's address and size right; everything else about a source is its owner's. */
const offer = async (obs: OBSWebSocket, port: number, offered: readonly Offered[], log: Log) => {
	const sources = await feedSources(obs)
	for (const { feed, picture } of offered) {
		const url = pageUrl(port, feed)
		const own = sources.filter(({ spec }) => spec === feedSpec(feed))
		for (const { inputName, inputSettings } of own) {
			const right = { url, ...sizeFor(inputSettings, picture) }
			if (R.entries(right).some(([key, value]) => inputSettings[key] !== value))
				await obs.call('SetInputSettings', { inputName, inputSettings: right })
		}
		if (own.length > 0) continue
		const sound = isAudio(feed.stream)
		await obs
			.call('CreateInput', {
				sceneName: SHELF,
				inputName: feedName(feed),
				inputKind: 'browser_source',
				sceneItemEnabled: false,
				inputSettings: {
					url,
					// A sound's page shows nothing: any size does.
					...(sound ? { width: 16, height: 16 } : R.pick(picture ?? AUTO, ['width', 'height'])),
					// A browser page's memory for each feed no scene shows is the price of leaving this off.
					shutdown: true,
					reroute_audio: sound,
				},
			})
			.catch((error: unknown) => {
				if (!isTaken(error)) throw error
				log(`OBS has something else called "${feedName(feed)}": rename it there and rerun to get this feed`, feed)
			})
	}
}

/** Reloads each source a scene shows whose page never reached `hwio up`: one OBS opened first holds a browser error, which never retries. */
const wake = async (obs: OBSWebSocket, port: number) => {
	const { feeds } = await controlSession(port)
	const read = new Set(feeds.filter(({ readers }) => readers).map(({ feed }) => feedSpec(feed)))
	for (const { inputName, spec } of await feedSources(obs)) {
		if (read.has(spec ?? '')) continue
		const { videoShowing } = await obs.call('GetSourceActive', { sourceName: inputName })
		if (videoShowing) await obs.call('PressInputPropertiesButton', { inputName, propertyName: 'refreshnocache' })
	}
}

/** `hwio obs`: every feed of the `hwio up` on `port` as a source in OBS, new ones as they turn up, until `signal` aborts, OBS closes or the session stops. OBS alone decides what shows and where. */
export const offerFeeds = (port: number, signal: AbortSignal, log: Log) =>
	withObs(async (obs) => {
		const closed = new AbortController()
		obs.once('ConnectionClosed', () => closed.abort())
		const { enqueue } = serialQueue(log)
		const offerAll = async () => {
			await obs.call('CreateScene', { sceneName: SHELF }).catch((error: unknown) => {
				if (!isTaken(error)) throw error
			})
			const devices = await offersOf(port)
			const feeds = devices.flatMap(({ device, streams }) => streams.map((stream) => ({ phone: device, stream })))
			await offer(
				obs,
				port,
				feeds.map((feed) => ({ feed })),
				log,
			)
			await wake(obs, port)
		}
		// Each scene collection is a set of sources of its own.
		obs.on('CurrentSceneCollectionChanged', () => void enqueue('offering OBS every feed', offerAll))
		await enqueue('offering OBS every feed', offerAll)
		log(
			`OBS has every feed as a source, hidden in its scene "${SHELF}": add any to your own scenes as an existing Browser source; each streams while a scene shows it`,
		)
		for await (const event of sessionEventsFrom(port, AbortSignal.any([signal, closed.signal])))
			if (event.type === 'feed')
				void enqueue(`offering OBS ${feedSpec(event.feed)}`, () =>
					offer(obs, port, [{ feed: event.feed, picture: isAudio(event.feed.stream) ? undefined : event.chosen }], log),
				)
		if (!signal.aborted) log(closed.signal.aborted ? 'OBS closed' : '`hwio up` stopped')
	})

const isRequest = (name: string, available: string[]): name is keyof OBSRequestTypes => available.includes(name)
const RequestData = z.record(z.string(), z.unknown()).optional()

/** `hwio obs <Request>`: any obs-websocket v5 request, by name. */
export const obsRequest = (request: string, data: unknown) =>
	withObs(async (obs) => {
		const { availableRequests: available } = await obs.call('GetVersion')
		if (!isRequest(request, available))
			throw new Error(`OBS has no request "${request}" — it takes ${available.toSorted().join(', ')}`)
		return (await obs.call(request, RequestData.parse(data))) ?? {}
	})
