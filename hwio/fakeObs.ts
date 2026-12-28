import { OBSWebSocket, OBSWebSocketError } from 'obs-websocket-js'

type Params = Record<string, unknown>
/** A call the fake answered, with the connection it came on (`via`) and the scene OBS's Sources dock listed as it arrived (`docked`: the preview in studio mode, else the program). */
export type Call = { method: string; params: Params; via: string; docked: string }

export const str = (value: unknown) => (typeof value === 'string' ? value : '')
const isParams = (value: unknown): value is Params => typeof value === 'object' && value !== null
/** obs-websocket's refusals the fake mirrors: no such resource, a name already taken, and studio mode off. */
const NOT_FOUND = 600
const TAKEN = 601
const STUDIO_OFF = 506

/** The views' state `fakeObs` switches: the program, studio mode's preview, and how OBS 33 runs studio mode (`fakeObs` names each). */
type Views = { program: string; preview?: string; previewLag: number; fade: number; swap: boolean }

/** OBS 33's view switches over `state`, run as its UI thread runs them; `tick` runs what it finishes between two calls. */
const studioOf = (state: Views) => {
	const queued: { sceneName: string; left: number }[] = []
	let transition: { from: string; left: number } | undefined
	const endTransition = () => {
		if (transition && state.swap && state.preview !== undefined) state.preview = transition.from
		transition = undefined
	}
	return {
		program: (sceneName: string) => {
			if (state.preview !== undefined && transition) return
			if (state.preview !== undefined) transition = { from: state.program, left: state.fade }
			state.program = sceneName
			if (state.fade <= 0) endTransition()
		},
		preview: (sceneName: string) => {
			if (state.previewLag > 0) queued.push({ sceneName, left: state.previewLag })
			else state.preview = sceneName
		},
		cursor: () => (transition ? 1 - transition.left / (state.fade + 1) : 0),
		tick: () => {
			for (const each of queued) each.left--
			while (queued[0] && queued[0].left <= 0) state.preview = queued.shift()?.sceneName
			if (transition && --transition.left <= 0) endTransition()
		},
	}
}

/**
 * Test support: a fake OBS in memory holding scenes, their items and inputs, recording each call, so no test reaches the user's live OBS.
 * - A source whose last scene item goes is deleted, as in OBS: a scene item holds its input's only reference.
 * - `program` is the scene on program (`Scene`, as in a fresh OBS); `preview`, set, is studio mode's preview; `sceneList`, set, is what GetSceneList answers, as OBS's scene list widget does while its UI lags.
 * - Studio mode as OBS 33 runs it: a preview switch lands `previewLag` calls later (queued, unwaited); a program switch starts a transition lasting `fade` calls, a program switch during it is dropped, and its end points the preview at the scene it left (`swap`, on as in OBS).
 * - `mediaState` answers `GetMediaInputStatus`; `gate`, when set, holds every call until it resolves; `connect(via)` tags each call it makes.
 * - `drop`, when set, fails each call it picks before OBS sees it, as a dropped socket does.
 */
export const fakeObs = () => {
	type Item = { sceneItemId: number; sourceName: string; sceneItemEnabled: boolean; sceneItemLocked: boolean }
	const scenes = new Map<string, Item[]>([['Scene', []]])
	const inputs = new Map<string, { inputKind: string; inputSettings: Params }>()
	const calls: Call[] = []
	let nextId = 1
	const state: Views & {
		sceneList?: string[]
		mediaState: string
		gate?: Promise<unknown>
		drop?: (call: Call) => boolean
	} = { program: 'Scene', previewLag: 0, fade: 0, swap: true, mediaState: 'OBS_MEDIA_STATE_PLAYING' }
	const studioMode = studioOf(state)
	const itemsOf = (sceneName: unknown) => {
		const items = scenes.get(str(sceneName))
		if (!items) throw new OBSWebSocketError(NOT_FOUND, `no scene ${str(sceneName)}`)
		return items
	}
	const itemOf = (params: Params) => {
		const item = itemsOf(params.sceneName).find(({ sceneItemId }) => sceneItemId === params.sceneItemId)
		if (!item) throw new Error(`no item ${String(params.sceneItemId)}`)
		return item
	}
	const exists = (name: string) => inputs.has(name) || scenes.has(name)
	const add = (sceneName: unknown, sourceName: string, enabled = true) => {
		const item = { sceneItemId: nextId++, sourceName, sceneItemEnabled: enabled, sceneItemLocked: false }
		itemsOf(sceneName).push(item)
		return { sceneItemId: item.sceneItemId }
	}
	const dropOrphan = (name: string) => {
		if (!scenes.values().some((items) => items.some(({ sourceName }) => sourceName === name))) inputs.delete(name)
	}
	const dropEverywhere = (name: unknown) => {
		for (const [sceneName, items] of scenes)
			scenes.set(
				sceneName,
				items.filter(({ sourceName }) => sourceName !== name),
			)
	}
	const studio = () => {
		if (state.preview === undefined) throw new OBSWebSocketError(STUDIO_OFF, 'studio mode is off')
		return state.preview
	}
	const handlers: Record<string, (params: Params) => unknown> = {
		GetSceneList: () => ({ scenes: (state.sceneList ?? scenes.keys().toArray()).map((sceneName) => ({ sceneName })) }),
		CreateScene: ({ sceneName }) => {
			if (exists(str(sceneName))) throw new OBSWebSocketError(TAKEN, `${str(sceneName)} exists`)
			scenes.set(str(sceneName), [])
		},
		RemoveScene: ({ sceneName }) => {
			itemsOf(sceneName)
			scenes.delete(str(sceneName))
			dropEverywhere(sceneName)
		},
		GetCurrentProgramScene: () => ({ sceneName: state.program }),
		SetCurrentProgramScene: ({ sceneName }) => {
			itemsOf(sceneName)
			studioMode.program(str(sceneName))
		},
		GetCurrentSceneTransitionCursor: () => ({ transitionCursor: studioMode.cursor() }),
		GetStudioModeEnabled: () => ({ studioModeEnabled: state.preview !== undefined }),
		GetCurrentPreviewScene: () => ({ sceneName: studio() }),
		SetCurrentPreviewScene: ({ sceneName }) => {
			studio()
			itemsOf(sceneName)
			studioMode.preview(str(sceneName))
		},
		GetSceneItemList: ({ sceneName }) => ({ sceneItems: itemsOf(sceneName).map((item) => ({ ...item })) }),
		GetSceneItemId: ({ sceneName, sourceName }) => {
			const item = itemsOf(sceneName).find((each) => each.sourceName === sourceName)
			if (!item) throw new Error(`no ${str(sourceName)} in ${str(sceneName)}`)
			return { sceneItemId: item.sceneItemId }
		},
		CreateSceneItem: ({ sceneName, sourceName, sceneItemEnabled }) => {
			if (!exists(str(sourceName))) throw new Error(`no source ${str(sourceName)}`)
			return add(sceneName, str(sourceName), sceneItemEnabled !== false)
		},
		RemoveSceneItem: (params) => {
			const item = itemOf(params)
			const items = itemsOf(params.sceneName)
			items.splice(items.indexOf(item), 1)
			dropOrphan(item.sourceName)
		},
		CreateInput: ({ sceneName, inputName, inputKind, inputSettings }) => {
			if (exists(str(inputName))) throw new OBSWebSocketError(TAKEN, `${str(inputName)} exists`)
			inputs.set(str(inputName), {
				inputKind: str(inputKind),
				inputSettings: isParams(inputSettings) ? { ...inputSettings } : {},
			})
			return add(sceneName, str(inputName))
		},
		RemoveInput: ({ inputName }) => {
			inputs.delete(str(inputName))
			dropEverywhere(inputName)
		},
		GetInputSettings: ({ inputName }) => {
			const input = inputs.get(str(inputName))
			if (!input) throw new Error(`no input ${str(inputName)}`)
			return { inputKind: input.inputKind, inputSettings: { ...input.inputSettings } }
		},
		SetInputSettings: ({ inputName, inputSettings }) => {
			const input = inputs.get(str(inputName))
			if (input) Object.assign(input.inputSettings, inputSettings)
		},
		GetInputList: () => ({
			inputs: inputs
				.entries()
				.map(([inputName, { inputKind }]) => ({ inputName, inputKind }))
				.toArray(),
		}),
		SetSceneItemEnabled: (params) => void (itemOf(params).sceneItemEnabled = params.sceneItemEnabled === true),
		GetSceneItemEnabled: (params) => ({ sceneItemEnabled: itemOf(params).sceneItemEnabled }),
		SetSceneItemLocked: (params) => void (itemOf(params).sceneItemLocked = params.sceneItemLocked === true),
		SetSceneItemTransform: (params) => void itemOf(params),
		SetSceneItemIndex: (params) => void itemOf(params),
		GetVideoSettings: () => ({ baseWidth: 1920, baseHeight: 1080, fpsNumerator: 30, fpsDenominator: 1 }),
		GetMediaInputStatus: () => ({ mediaState: state.mediaState }),
		TriggerMediaInputAction: () => undefined,
	}
	const connect = (via = '') =>
		Object.defineProperties(new OBSWebSocket(), {
			call: {
				value: async (method: string, params: Params = {}) => {
					await state.gate
					studioMode.tick()
					const call = { method, params, via, docked: state.preview ?? state.program }
					if (state.drop?.(call)) throw new Error(`socket dropped before ${method}`)
					calls.push(call)
					const handler = handlers[method]
					if (!handler) throw new Error(`fake OBS has no ${method}`)
					return handler(params) ?? {}
				},
			},
			disconnect: { value: () => Promise.resolve() },
		})
	const names = (sceneName: string) => itemsOf(sceneName).map(({ sourceName }) => sourceName)
	return { scenes, inputs, calls, state, connect, names, add }
}
