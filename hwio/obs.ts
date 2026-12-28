import { $ } from 'bun'
import { existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { OBSWebSocket, OBSWebSocketError, type OBSRequestTypes } from 'obs-websocket-js'
import * as R from 'remeda'
import { z } from 'zod'
import { isAudioName, type Canvas } from './core'
import { nest, type OverlaidFeed } from './nest'
import { inputOf, type ObsFeed } from './tiles'

const OBS_DIR = join(homedir(), 'Library/Application Support/obs-studio')
const WS_CONFIG = join(OBS_DIR, 'plugin_config/obs-websocket/config.json')
const SENTINELS = join(OBS_DIR, '.sentinel')

/** OBS's own WebSocket settings, the one home of its port and password. */
const WsConfig = z.looseObject({
	server_port: z.number().default(4455),
	auth_required: z.boolean().optional(),
	server_password: z.string().optional(),
})
const readWsConfig = () => WsConfig.parse(existsSync(WS_CONFIG) ? JSON.parse(readFileSync(WS_CONFIG, 'utf8')) : {})
const wsUrl = () => `ws://127.0.0.1:${readWsConfig().server_port}`

/** Connected and ready: a freshly launched OBS accepts the socket before it can serve requests (code 207, happened). */
const tryConnect = async () => {
	const config = readWsConfig()
	const obs = new OBSWebSocket()
	await obs.connect(wsUrl(), config.auth_required ? config.server_password : undefined)
	try {
		await obs.call('GetSceneList')
		return obs
	} catch (error) {
		await obs.disconnect()
		throw error
	}
}

/** OBS writes `.sentinel/run_<id>` at launch and deletes it on a clean exit; finding one, it holds the next launch on a Safe Mode prompt, and OBS 33 has no flag to skip it. Launched in the background, nobody sees that prompt, so with OBS down every sentinel is stale and goes. Returns how many went: each is an OBS run that crashed or was killed. */
const clearStaleSentinels = () => {
	const stale = existsSync(SENTINELS) ? readdirSync(SENTINELS).filter((file) => file.startsWith('run_')) : []
	for (const file of stale) rmSync(join(SENTINELS, file))
	return stale.length
}

/** How long a cold OBS gets to answer; launch to first answered request measured 3.1–6.3 s on this Mac. */
const LAUNCH_WAIT = { attempts: 30, intervalMs: 500 }

/** Connects to OBS's built-in WebSocket server; if OBS isn't running, switches the server on and starts OBS in the background. */
const connectObs = async (log: (line: string) => void) => {
	const first = await tryConnect().catch(() => undefined)
	if (first) return first
	if ((await $`pgrep -x OBS`.nothrow().quiet()).exitCode === 0)
		throw new Error(
			`OBS is running but its WebSocket server didn't answer at ${wsUrl()}: Tools -> WebSocket Server Settings -> Enable, then rerun`,
		)
	// OBS rewrites this file on exit, so it's edited only while OBS is down.
	writeFileSync(WS_CONFIG, JSON.stringify({ ...readWsConfig(), server_enabled: true }, undefined, 2))
	const crashed = clearStaleSentinels()
	if (crashed > 0)
		log(
			`OBS's last ${crashed === 1 ? 'run' : `${crashed} runs`} ended in a crash or kill (crash logs: ~/Library/Logs/DiagnosticReports/OBS-*.ips); starting it normally, not in Safe Mode`,
		)
	await $`open -g -a OBS --args --minimize-to-tray`.quiet()
	for (let attempt = 0; attempt < LAUNCH_WAIT.attempts; attempt++) {
		await Bun.sleep(LAUNCH_WAIT.intervalMs)
		const obs = await tryConnect().catch(() => undefined)
		if (obs) return obs
	}
	throw new Error(
		`OBS started but its WebSocket server never answered at ${wsUrl()} — a dialog in OBS may be waiting on you`,
	)
}

/** OBS's connection if it's up, without starting it. */
export const obsRunning = () => tryConnect().catch(() => undefined)

/** `open` for one `hwio up` session: connects to OBS, starting it when it's down, but only once: an OBS that goes down again after this launcher started it crashed under what the session showed it (OBS 33 crashed three times in 25 s, each as hwio re-added the scene's sources, measured), so it stays down and says so instead of crashing in a loop. */
export const obsLauncher = (log: (line: string) => void) => {
	let launched = false
	return async () => {
		const running = await obsRunning()
		if (running) return running
		if (launched)
			throw new Error(
				'OBS went down again after hwio started it (crash logs: ~/Library/Logs/DiagnosticReports/OBS-*.ips); not starting it again: open OBS yourself and feeds show up in it again',
			)
		launched = true
		return connectObs(log)
	}
}

/** How a session reaches OBS: `open` starts OBS when it's down, `running` resolves undefined then; a test passes a fake OBS. */
export type ObsLink = { open: () => Promise<OBSWebSocket>; running: () => Promise<OBSWebSocket | undefined> }

/** Runs `run` on a ready OBS connection (`open`, else OBS's own, started if down), then closes it; OBS's refusals come back as one-line errors naming the problem. */
export const withObs = async <T>(
	run: (obs: OBSWebSocket) => Promise<T>,
	log: (line: string) => void,
	open: ObsLink['open'] = () => connectObs(log),
) => {
	const obs = await open()
	try {
		return await run(obs)
	} catch (error) {
		throw error instanceof OBSWebSocketError ? new Error(`OBS refused: ${error.message} (code ${error.code})`) : error
	} finally {
		await obs.disconnect()
	}
}

/** OBS's canvas size and frame rate: what `hwio up --size auto --fps auto` match. */
export const obsCanvas = async (obs: OBSWebSocket): Promise<Canvas> => {
	const { baseWidth, baseHeight, fpsNumerator, fpsDenominator } = await obs.call('GetVideoSettings')
	return { width: baseWidth, height: baseHeight, fps: Math.round(fpsNumerator / fpsDenominator) }
}

/** `count` equal cells filling a `width`×`height` canvas, row by row, as near square a grid as fits: each item's OBS bounds and position. */
export const gridCells = (count: number, width: number, height: number) => {
	const columns = Math.ceil(Math.sqrt(count))
	const rows = Math.ceil(count / columns)
	const [boundsWidth, boundsHeight] = [width / columns, height / rows]
	return Array.from({ length: count }, (_, index) => ({
		boundsWidth,
		boundsHeight,
		positionX: (index % columns) * boundsWidth,
		positionY: Math.floor(index / columns) * boundsHeight,
	}))
}

/** The scene hwio builds its tiles in, nested as one item of `scene` so OBS's Sources dock for `scene` never sees a pass's item churn (OBS 33's froze its UI thread on it). */
export const tilesSceneOf = (scene: string) => `${scene} tiles`

/** The text source naming `feed` over its tile, with `--labels on`. */
const labelName = (feed: string) => `${feed} label`
/** The card covering `feed`'s tile while it isn't live, so its frozen last frame never passes for a live one: a backdrop and its text. */
const slateName = (feed: string) => `${feed} slate`
const slateTextName = (feed: string) => `${feed} slate text`
/** The small text over `feed`'s tile while a backup stands in for it. */
const failoverName = (feed: string) => `${feed} failover`
/** The feed whose tile `name` reads as drawn over, when it reads as an overlay's: hwio never tiles those. */
const overlaidFeed = (name: string) => {
	const suffix = [labelName, slateName, slateTextName, failoverName]
		.map((of) => of(''))
		.find((end) => name.endsWith(end))
	return suffix === undefined ? undefined : name.slice(0, -suffix.length)
}
const isOverlayName = (name: string) => overlaidFeed(name) !== undefined
/** The input kinds hwio makes overlays as: text over a tile, and a slate's backdrop. */
const TEXT_KIND = 'text_ft2_source_v2'
const CARD_KIND = 'color_source_v3'
/** The feed an item is hwio's overlay over: named as one, of a kind hwio makes overlays as. */
const hwioOverlay: OverlaidFeed = (name, kind) =>
	kind === TEXT_KIND || kind === CARD_KIND ? overlaidFeed(name) : undefined

/** What a covered tile shows: the note over it, and the backup's own source whose live frames fill it (none when the backup isn't on the wall). */
export type Failover = { text: string; cover?: string }

type Cell = ReturnType<typeof gridCells>[number]

/** Shows the overlay `inputName` at `transform`, above every feed (later calls above earlier ones), created where missing. */
const placeOverlay = async (
	obs: OBSWebSocket,
	scene: string,
	input: { inputName: string; inputKind: string; inputSettings: OBSRequestTypes['SetInputSettings']['inputSettings'] },
	transform: Record<string, number>,
) => {
	const { inputName, inputSettings } = input
	const inScene = await obs.call('GetSceneItemId', { sceneName: scene, sourceName: inputName }).catch(() => undefined)
	const existing = inScene ?? (await obs.call('GetInputSettings', { inputName }).catch(() => undefined))
	const sceneItemId =
		inScene?.sceneItemId ??
		(existing
			? await obs.call('CreateSceneItem', { sceneName: scene, sourceName: inputName })
			: await obs.call('CreateInput', { sceneName: scene, ...input })
		).sceneItemId
	if (existing) await obs.call('SetInputSettings', { inputName, inputSettings })
	await obs.call('SetSceneItemTransform', { sceneName: scene, sceneItemId, sceneItemTransform: transform })
	await obs.call('SetSceneItemEnabled', { sceneName: scene, sceneItemId, sceneItemEnabled: true })
	await obs.call('SetSceneItemIndex', { sceneName: scene, sceneItemId, sceneItemIndex: 1000 })
	return inputName
}

const font = (cell: Cell, divisor: number) => ({
	face: 'Helvetica',
	size: Math.round(cell.boundsHeight / divisor),
	style: 'Bold',
	flags: 1,
})

/** `feed`'s label at the top of `cell`. */
const placeLabel = (obs: OBSWebSocket, scene: string, feed: string, cell: Cell) =>
	placeOverlay(
		obs,
		scene,
		{
			inputName: labelName(feed),
			inputKind: TEXT_KIND,
			inputSettings: { text: feed, font: font(cell, 18), outline: true, drop_shadow: true },
		},
		{ alignment: 4, positionX: cell.positionX + cell.boundsWidth / 2, positionY: cell.positionY + 8 },
	)

/** `feed`'s slate over `cell`: why it shows no picture. Its name shows only through `--labels`, so a phone named after its owner stays off stream unless asked. */
const placeSlate = async (
	obs: OBSWebSocket,
	scene: string,
	{ feed, cell, why }: { feed: string; cell: Cell; why: string },
) => [
	await placeOverlay(
		obs,
		scene,
		{
			inputName: slateName(feed),
			inputKind: CARD_KIND,
			inputSettings: {
				color: 0xff_1a_1a_1a,
				width: Math.round(cell.boundsWidth),
				height: Math.round(cell.boundsHeight),
			},
		},
		{ alignment: 5, positionX: cell.positionX, positionY: cell.positionY },
	),
	await placeOverlay(
		obs,
		scene,
		{
			inputName: slateTextName(feed),
			inputKind: TEXT_KIND,
			inputSettings: {
				text: why,
				font: font(cell, 16),
				word_wrap: true,
				custom_width: Math.round(cell.boundsWidth * 0.85),
			},
		},
		{
			alignment: 0,
			positionX: cell.positionX + cell.boundsWidth / 2,
			positionY: cell.positionY + cell.boundsHeight / 2,
		},
	),
]

/** `feed`'s note at the bottom of `cell`: which backup its tile shows. */
const placeFailover = (
	obs: OBSWebSocket,
	scene: string,
	{ feed, cell, text }: { feed: string; cell: Cell; text: string },
) =>
	placeOverlay(
		obs,
		scene,
		{
			inputName: failoverName(feed),
			inputKind: TEXT_KIND,
			inputSettings: { text, font: font(cell, 24), outline: true, drop_shadow: true },
		},
		{
			alignment: 8,
			positionX: cell.positionX + cell.boundsWidth / 2,
			positionY: cell.positionY + cell.boundsHeight - 8,
		},
	)

/** A scene item of a backup's own source marks itself a cover by being locked; nothing else in a scene hwio builds is. */
const isCover = (item: { sceneItemLocked?: unknown }) => item.sceneItemLocked === true

/** A new, locked scene item of the existing source `source` over `cell`: its frames are already flowing, so the first swapped frame is a picture. */
const placeCover = async (obs: OBSWebSocket, scene: string, { source, cell }: { source: string; cell: Cell }) => {
	const { sceneItemId } = await obs.call('CreateSceneItem', { sceneName: scene, sourceName: source })
	await obs.call('SetSceneItemTransform', {
		sceneName: scene,
		sceneItemId,
		sceneItemTransform: { boundsType: 'OBS_BOUNDS_SCALE_INNER', alignment: 5, boundsAlignment: 0, ...cell },
	})
	await obs.call('SetSceneItemLocked', { sceneName: scene, sceneItemId, sceneItemLocked: true })
	await obs.call('SetSceneItemIndex', { sceneName: scene, sceneItemId, sceneItemIndex: 1000 })
}

/** Tiles every visible picture of `scene` (audio feeds are invisible) into an even grid over the canvas, in scene order, so pictures never stack; covers each feed in `slates` with its slate; with `labels`, names each tile; hides every overlay it didn't place; puts a locked clone of each `cover` source over its tile, first removing the last pass's. */
const tileScene = async (
	obs: OBSWebSocket,
	scene: string,
	{
		labels,
		slates,
		failovers,
	}: { labels: boolean; slates: ReadonlyMap<string, string>; failovers: ReadonlyMap<string, Failover> },
) => {
	const listed = await obs.call('GetSceneItemList', { sceneName: scene })
	const [oldCovers, sceneItems] = R.partition(listed.sceneItems, isCover)
	for (const { sceneItemId } of oldCovers)
		await obs.call('RemoveSceneItem', { sceneName: scene, sceneItemId: Number(sceneItemId) })
	const { baseWidth, baseHeight } = await obs.call('GetVideoSettings')
	const visible = sceneItems
		.filter(
			(item) =>
				item.sceneItemEnabled === true &&
				(typeof item.sourceName !== 'string' || (!isAudioName(item.sourceName) && !isOverlayName(item.sourceName))),
		)
		.toReversed()
	const cells = gridCells(visible.length, baseWidth, baseHeight)
	const placed = new Set<string>()
	for (const [index, cell] of cells.entries()) {
		await obs.call('SetSceneItemTransform', {
			sceneName: scene,
			sceneItemId: Number(visible[index]?.sceneItemId),
			sceneItemTransform: { boundsType: 'OBS_BOUNDS_SCALE_INNER', alignment: 5, boundsAlignment: 0, ...cell },
		})
		const feed = visible[index]?.sourceName
		if (typeof feed !== 'string') continue
		const why = slates.get(feed)
		if (why !== undefined) for (const name of await placeSlate(obs, scene, { feed, cell, why })) placed.add(name)
		const backup = failovers.get(feed)
		if (backup?.cover !== undefined) await placeCover(obs, scene, { source: backup.cover, cell })
		if (backup !== undefined) placed.add(await placeFailover(obs, scene, { feed, cell, text: backup.text }))
		if (labels) placed.add(await placeLabel(obs, scene, feed, cell))
	}
	for (const item of sceneItems)
		if (typeof item.sourceName === 'string' && isOverlayName(item.sourceName) && !placed.has(item.sourceName))
			await obs.call('SetSceneItemEnabled', {
				sceneName: scene,
				sceneItemId: Number(item.sceneItemId),
				sceneItemEnabled: false,
			})
}

/** How long a returning primary's Media Source gets to play before its tile is swapped anyway: its black gap measured ~0.5 s, so six times that. */
const WARM_LIMIT_MS = 3000
/** Between looks at a warming source's state: the black frames were seen at ~200 ms screenshots, so finer. */
const WARM_POLL_MS = 100

/** The tiles in `shown` that a backup covered at the last pass (their failover note is enabled) and `failovers` no longer does. */
const returningTiles = async (
	obs: OBSWebSocket,
	scene: string,
	{ shown, failovers }: { shown: readonly ObsFeed[]; failovers: ReadonlyMap<string, Failover> },
) => {
	const covered = async (sourceName: string) => {
		const item = await obs
			.call('GetSceneItemId', { sceneName: scene, sourceName: failoverName(sourceName) })
			.catch(() => undefined)
		if (!item) return false
		const { sceneItemEnabled } = await obs.call('GetSceneItemEnabled', {
			sceneName: scene,
			sceneItemId: item.sceneItemId,
		})
		return sceneItemEnabled
	}
	const media = shown.filter(({ kind, name }) => kind === 'media' && !failovers.has(name))
	const flags = await Promise.all(media.map(({ name }) => covered(name)))
	return media.filter((_, index) => flags[index]).map(({ name }) => name)
}

/** Resolves once every input in `names` plays, or after `WARM_LIMIT_MS`. */
const untilPlaying = async (obs: OBSWebSocket, names: readonly string[]) => {
	const deadline = Date.now() + WARM_LIMIT_MS
	const playing = async (inputName: string) =>
		(await obs.call('GetMediaInputStatus', { inputName }).catch(() => undefined))?.mediaState ===
		'OBS_MEDIA_STATE_PLAYING'
	while (Date.now() < deadline) {
		if ((await Promise.all(names.map(playing))).every(Boolean)) return
		await Bun.sleep(WARM_POLL_MS)
	}
}

/** `scene`'s item for `source`, created (with its input, or replacing an input of another kind) where missing. */
const upsertInput = async (obs: OBSWebSocket, scene: string, source: ObsFeed) => {
	const inputName = source.name
	const { inputKind, inputSettings } = inputOf(source)
	const create = async () =>
		(await obs.call('CreateInput', { sceneName: scene, inputName, inputKind, inputSettings })).sceneItemId
	const replace = async () => {
		await obs.call('RemoveInput', { inputName })
		return create()
	}
	const existing = await obs.call('GetInputSettings', { inputName }).catch(() => undefined)
	if (!existing) return create()
	if (existing.inputKind !== inputKind) return replace()
	// Only on a change: an update restarts a Media Source's stream.
	if (Object.entries(inputSettings).some(([key, value]) => existing.inputSettings[key] !== value)) {
		await obs.call('SetInputSettings', { inputName, inputSettings })
		if (inputKind === 'ffmpeg_source')
			await obs.call('TriggerMediaInputAction', { inputName, mediaAction: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART' })
	}
	const found = await obs.call('GetSceneItemId', { sceneName: scene, sourceName: inputName }).catch(() => undefined)
	if (found) return found.sceneItemId
	// An input left by a run that was killed can refuse new scene items (OBS 33, code 700, happened): a fresh one won't.
	return obs
		.call('CreateSceneItem', { sceneName: scene, sourceName: inputName })
		.then(({ sceneItemId }) => sceneItemId)
		.catch(replace)
}

/** Brings `scene`'s tiles scene (`tilesSceneOf`; nested in `scene` once by `nest`) in line with a session: `shown` have their input pointed at their stream and visible; `hidden` keep their input, so filters and audio settings survive, but are hidden and silent. A tile whose backup stood in keeps the backup's cover until its primary's Media Source plays. Idempotent: it also repairs a source deleted by hand. */
export const syncObsFeeds = async (
	obs: OBSWebSocket,
	scene: string,
	{
		shown,
		hidden,
		labels,
		slates,
		failovers,
	}: {
		shown: ObsFeed[]
		hidden: string[]
		labels: boolean
		slates: ReadonlyMap<string, string>
		failovers: ReadonlyMap<string, Failover>
	},
) => {
	const tiles = tilesSceneOf(scene)
	await nest(obs, { scene, tiles }, hwioOverlay)
	const returning = await returningTiles(obs, tiles, { shown, failovers })
	for (const source of shown) {
		const sceneItemId = await upsertInput(obs, tiles, source)
		await obs.call('SetSceneItemEnabled', { sceneName: tiles, sceneItemId, sceneItemEnabled: true })
	}
	for (const sourceName of hidden) {
		const item = await obs.call('GetSceneItemId', { sceneName: tiles, sourceName }).catch(() => undefined)
		if (item) await obs.call('SetSceneItemEnabled', { sceneName: tiles, ...item, sceneItemEnabled: false })
	}
	// The last pass's covers stay over a returning tile until its primary plays, so the swap back shows no black.
	await untilPlaying(obs, returning)
	await tileScene(obs, tiles, { labels, slates, failovers })
}

/** Removes `names`' inputs from `obs`, covers first: a locked clone of an input still in the tiles scene is removed before the input, so OBS never removes a source a scene item still shows; then re-tiles what's left. `scene` itself is never touched. */
export const removeSources = async (obs: OBSWebSocket, scene: string, names: string[]) => {
	const tiles = tilesSceneOf(scene)
	const { sceneItems } = await obs.call('GetSceneItemList', { sceneName: tiles }).catch(() => ({ sceneItems: [] }))
	const covers = sceneItems.filter(isCover)
	for (const { sceneItemId } of covers)
		await obs.call('RemoveSceneItem', { sceneName: tiles, sceneItemId: Number(sceneItemId) })
	const { inputs } = await obs.call('GetInputList')
	for (const name of names.flatMap((feed) => [
		feed,
		labelName(feed),
		slateName(feed),
		slateTextName(feed),
		failoverName(feed),
	]))
		if (inputs.some((input) => input.inputName === name)) await obs.call('RemoveInput', { inputName: name })
	await tileScene(obs, tiles, { labels: false, slates: new Map(), failovers: new Map() }).catch(() => undefined)
}

/** Removes a session's inputs once it ends (`removeSources`); does nothing when OBS isn't running (`running`), rather than start it. */
export const removeObsSources = async (scene: string, names: string[], running: ObsLink['running'] = obsRunning) => {
	const obs = await running()
	if (!obs) return
	try {
		await removeSources(obs, scene, names)
	} finally {
		await obs.disconnect()
	}
}

const isRequest = (name: string, available: string[]): name is keyof OBSRequestTypes => available.includes(name)
const RequestData = z.record(z.string(), z.unknown()).optional()

/** Any obs-websocket v5 request, by name; no request -> the list OBS accepts. */
export const obsRequest = (request: string | undefined, data: unknown, log: (line: string) => void) =>
	withObs(async (obs) => {
		const available = (await obs.call('GetVersion')).availableRequests.toSorted()
		if (!request) return available
		if (!isRequest(request, available)) throw new Error(`OBS has no request "${request}" — \`hwio obs\` lists them`)
		return (await obs.call(request, RequestData.parse(data))) ?? {}
	}, log)
