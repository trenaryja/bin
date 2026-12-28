import { type OBSWebSocket, OBSWebSocketError } from 'obs-websocket-js'
import { isFeedInput } from './tiles'

/** The empty scene OBS shows in place of `scene` while hwio moves items out of it: OBS 33 froze moving ~29 items out of the scene its Sources dock listed. */
const holdingSceneOf = (scene: string) => `${scene} moving`

/** obs-websocket's status for a name no source has (`ResourceNotFound`). */
const NOT_FOUND = 600

/** `sceneName`'s items, undefined with no such scene; existence comes from the scene itself, as GetSceneList reads OBS's scene list widget, stale while its UI lags. */
const itemsOf = (obs: OBSWebSocket, sceneName: string) =>
	obs
		.call('GetSceneItemList', { sceneName })
		.then(({ sceneItems }) => sceneItems)
		.catch((error: unknown) => {
			if (!(error instanceof OBSWebSocketError) || error.code !== NOT_FOUND) throw error
		})

/** `sceneName`'s items, the scene created where missing. */
const itemsCreating = async (obs: OBSWebSocket, sceneName: string) => {
	const items = await itemsOf(obs, sceneName)
	if (items) return items
	await obs.call('CreateScene', { sceneName })
	return []
}

/** The feed an hwio overlay named `name` of input kind `kind` is drawn over; undefined for anything else. */
export type OverlaidFeed = (name: string, kind: unknown) => string | undefined

/** hwio's items among `items`, which a run from before nesting left in a scene: a feed input (`isFeedInput`), and an hwio overlay (`overlaid`) over one. */
const hwioItems = async (
	obs: OBSWebSocket,
	items: readonly { sourceName?: unknown; sceneItemId?: unknown }[],
	overlaid: OverlaidFeed,
) => {
	const kinds = new Map((await obs.call('GetInputList')).inputs.map((input) => [input.inputName, input.inputKind]))
	const isFeed = async (inputName: string) =>
		kinds.has(inputName) && isFeedInput(await obs.call('GetInputSettings', { inputName }))
	const ours: { sourceName: string; sceneItemId: number }[] = []
	for (const { sourceName, sceneItemId } of items)
		if (typeof sourceName === 'string' && (await isFeed(overlaid(sourceName, kinds.get(sourceName)) ?? sourceName)))
			ours.push({ sourceName, sceneItemId: Number(sceneItemId) })
	return ours
}

type View = 'program' | 'preview'

/** Between looks at a view switch OBS has yet to make: one 60 Hz frame, unmeasured on OBS, so a wait costs about a frame at ~60 calls a second. */
const SWITCH_POLL_MS = 16

/** The scene each of OBS's views shows (the preview only in studio mode), and the view its Sources dock lists: the preview in studio mode, else the program. */
const views = async (obs: OBSWebSocket): Promise<{ docked: View; shown: [View, string][] }> => {
	const program: [View, string] = ['program', (await obs.call('GetCurrentProgramScene')).sceneName]
	if (!(await obs.call('GetStudioModeEnabled')).studioModeEnabled) return { docked: 'program', shown: [program] }
	return { docked: 'preview', shown: [program, ['preview', (await obs.call('GetCurrentPreviewScene')).sceneName]] }
}

/**
 * Points each view in `which` at `sceneName`, resolving once OBS reads it there.
 * - Asks again at each look: OBS 33 queues a preview switch without waiting for it, and drops a studio-mode program switch made mid-transition.
 */
const show = async (obs: OBSWebSocket, which: readonly View[], sceneName: string) => {
	for (const view of which) {
		const ask = () =>
			view === 'program'
				? obs.call('SetCurrentProgramScene', { sceneName })
				: obs.call('SetCurrentPreviewScene', { sceneName })
		const reads = async () =>
			(await (view === 'program' ? obs.call('GetCurrentProgramScene') : obs.call('GetCurrentPreviewScene'))).sceneName
		await ask()
		while ((await reads()) !== sceneName) {
			await Bun.sleep(SWITCH_POLL_MS)
			await ask()
		}
	}
}

/** How far a view transition has run, strictly between 0 and 1 while one is in flight, else 0 or 1. */
const transitionRunning = async (obs: OBSWebSocket) => {
	const { transitionCursor } = await obs.call('GetCurrentSceneTransitionCursor')
	return transitionCursor > 0 && transitionCursor < 1
}

/**
 * Points each view still on `from` at `to`, until none reads `from` with no transition running.
 * - Studio mode's program switch ends by swapping the preview onto the scene the program left, after the switch itself read done, so each look waits for the transition to end (its cursor) rather than for a count of looks.
 */
const leave = async (obs: OBSWebSocket, from: string, to: string) => {
	for (;;) {
		while (await transitionRunning(obs)) await Bun.sleep(SWITCH_POLL_MS)
		const { shown } = await views(obs)
		const stray = shown.filter(([, name]) => name === from).map(([view]) => view)
		if (stray.length === 0) return
		await show(obs, stray, to)
	}
}

/**
 * Puts `tiles` in `scene` as one item where missing, both scenes created where missing; until it's there, first moves hwio's items (`hwioItems`) out of `scene` into `tiles`, hidden unless there already, so no input or filter is lost.
 * - The move runs while the view OBS's Sources dock lists (`views`) is off `scene`: showing it, that view shows the empty holding scene meanwhile, then `scene` again, even when a call between fails.
 * - In studio mode the program is left alone: the dock lists the preview, and moving the program away and back starts transitions OBS 33 may drop or swap into the preview.
 * - A pass cut short is resumed by the next: a view left on the holding scene goes back to `scene`, and the holding scene goes once empty.
 */
export const nest = async (
	obs: OBSWebSocket,
	{ scene, tiles }: { scene: string; tiles: string },
	overlaid: OverlaidFeed,
) => {
	const inTiles = new Set((await itemsCreating(obs, tiles)).map(({ sourceName }) => sourceName))
	const sceneItems = await itemsCreating(obs, scene)
	if (sceneItems.some(({ sourceName }) => sourceName === tiles)) return
	const holding = holdingSceneOf(scene)
	const moving = await hwioItems(obs, sceneItems, overlaid)
	const { docked, shown } = await views(obs)
	const off = shown.some(([view, name]) => view === docked && name === scene) && moving.length > 0 ? [docked] : []
	const back = shown.filter(([view, name]) => name === holding || off.includes(view)).map(([view]) => view)
	if (off.length > 0) await itemsCreating(obs, holding)
	try {
		await show(obs, off, holding)
		for (const { sourceName, sceneItemId } of moving) {
			if (!inTiles.has(sourceName))
				await obs.call('CreateSceneItem', { sceneName: tiles, sourceName, sceneItemEnabled: false })
			inTiles.add(sourceName)
			await obs.call('RemoveSceneItem', { sceneName: scene, sceneItemId })
		}
	} finally {
		await show(obs, back, scene)
	}
	if ((await itemsOf(obs, holding))?.length === 0) {
		await leave(obs, holding, scene)
		await obs.call('RemoveScene', { sceneName: holding })
	}
	await obs.call('CreateSceneItem', { sceneName: scene, sourceName: tiles })
}
