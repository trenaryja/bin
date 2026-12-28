import { afterEach, describe, expect, mock, test } from 'bun:test'
import { OBSWebSocket } from 'obs-websocket-js'
import * as R from 'remeda'
import type { phoneGroup } from './android'
import { parseStreamOptions, type Stream, UP_OPTIONS } from './core'
import { type Call, fakeObs, str } from './fakeObs'
import { type Failover, removeSources, syncObsFeeds, tilesSceneOf } from './obs'
import type { Remembered } from './remembered'
import { inputOf, isFeedInput, type ObsFeed } from './tiles'

type Runner = Parameters<typeof phoneGroup>[0]
/** What `phoneGroup` builds here, set per test: no phone is reached, and the built server jar android.ts embeds isn't needed. Unset, starting a group throws. */
let runnerOf: ((args: Runner) => unknown) | undefined
void mock.module('./android', () => ({
	phoneGroup: (args: Runner) => {
		if (!runnerOf) throw new Error('no phone in this test')
		return runnerOf(args)
	},
	phoneHealth: () => Promise.resolve(undefined),
}))
const { startSession } = await import('./session')
// Nothing here reaches the user's live OBS, even through a path that skips the fake.
OBSWebSocket.prototype.connect = () => Promise.reject(new Error('a test never connects to the real OBS'))

const feed = (name: string, port = 5000): ObsFeed => ({ name, audio: false, kind: 'media', port })
/** One `syncObsFeeds` pass into the scene `hwio`. */
const pass = (
	obs: OBSWebSocket,
	view: {
		shown?: ObsFeed[]
		hidden?: string[]
		labels?: boolean
		slates?: [string, string][]
		failovers?: [string, Failover][]
	},
) =>
	syncObsFeeds(obs, 'hwio', {
		shown: view.shown ?? [],
		hidden: view.hidden ?? [],
		labels: view.labels ?? false,
		slates: new Map(view.slates),
		failovers: new Map(view.failovers),
	})
/** Calls that change the outer scene's items: what OBS's Sources dock redraws for. */
const outerWrites = (calls: Call[]) =>
	calls.filter(
		({ method, params }) =>
			params.sceneName === 'hwio' &&
			[
				'CreateInput',
				'CreateSceneItem',
				'RemoveSceneItem',
				'SetSceneItemIndex',
				'SetSceneItemTransform',
				'SetSceneItemEnabled',
			].includes(method),
	)
/** Writes to the outer scene's items made while OBS's Sources dock listed it, as `method:source`. */
const shownWrites = (calls: Call[]) =>
	outerWrites(calls)
		.filter(({ docked }) => docked === 'hwio')
		.map(({ method, params }) => `${method}:${str(params.sourceName)}`)
/** A wall pass with every kind of item hwio places: feeds, a hidden one, labels, a slate, a failover note and a cover. */
const fullWall = {
	shown: [feed('a wide'), feed('b wide', 5001), feed('c wide', 5002)],
	hidden: ['d wide'],
	labels: true,
	slates: [['c wide', 'retrying: x']] satisfies [string, string][],
	failovers: [['a wide', { text: 'failover: b:wide', cover: 'b wide' }]] satisfies [string, Failover][],
}

describe('the tiles scene', () => {
	test('is named from the scene hwio is pointed at, in one place', () =>
		expect(tilesSceneOf('hwio')).toBe('hwio tiles'))
	test('holds every input, overlay and cover hwio places; the outer scene holds only the tiles scene', async () => {
		const fake = fakeObs()
		await pass(fake.connect(), fullWall)
		expect(fake.names('hwio')).toEqual(['hwio tiles'])
		expect(fake.names('hwio tiles').toSorted()).toEqual(
			[
				'a wide',
				'a wide failover',
				'a wide label',
				'b wide',
				'b wide',
				'b wide label',
				'c wide',
				'c wide label',
				'c wide slate',
				'c wide slate text',
			].toSorted(),
		)
	})
	test('is nested once, never re-created or reordered across passes', async () => {
		const fake = fakeObs()
		for (let round = 0; round < 3; round++) await pass(fake.connect(), fullWall)
		const outer = outerWrites(fake.calls)
		expect(outer.map(({ method, params }) => `${method}:${str(params.sourceName)}`)).toEqual([
			'CreateSceneItem:hwio tiles',
		])
		expect(
			fake.calls.filter(({ method, params }) => method === 'CreateScene' && params.sceneName === 'hwio tiles'),
		).toHaveLength(1)
	})
	test('after setup, no call writes the outer scene: not a pass, not a removal', async () => {
		const fake = fakeObs()
		await pass(fake.connect(), fullWall)
		const setup = fake.calls.length
		await pass(fake.connect(), { ...fullWall, failovers: [], slates: [] })
		await pass(fake.connect(), fullWall)
		await removeSources(fake.connect(), 'hwio', ['a wide', 'b wide', 'c wide', 'd wide'])
		expect(outerWrites(fake.calls.slice(setup))).toEqual([])
		expect(fake.names('hwio')).toEqual(['hwio tiles'])
	})
	test('decides a scene exists from the scene itself: a scene list a stalled UI left stale never re-creates one', async () => {
		const fake = fakeObs()
		await pass(fake.connect(), fullWall)
		const setup = fake.calls.length
		fake.state.sceneList = ['Scene']
		await pass(fake.connect(), fullWall)
		expect(fake.calls.slice(setup).filter(({ method }) => method === 'CreateScene')).toEqual([])
	})
	test('a tiles scene deleted by hand is made again and nested', async () => {
		const fake = fakeObs()
		await pass(fake.connect(), fullWall)
		await fake.connect().call('RemoveScene', { sceneName: 'hwio tiles' })
		await pass(fake.connect(), fullWall)
		expect(fake.names('hwio')).toEqual(['hwio tiles'])
		expect(fake.names('hwio tiles')).toContain('a wide')
	})
	test("a user's items in the outer scene are left alone and never tiled", async () => {
		const fake = fakeObs()
		fake.scenes.set('hwio', [])
		fake.inputs.set('logo', { inputKind: 'image_source', inputSettings: {} })
		fake.add('hwio', 'logo')
		await pass(fake.connect(), fullWall)
		fake.inputs.set('chat', { inputKind: 'browser_source', inputSettings: {} })
		fake.add('hwio', 'chat')
		await pass(fake.connect(), fullWall)
		expect(fake.names('hwio')).toEqual(['logo', 'hwio tiles', 'chat'])
		expect(fake.calls.filter(({ params }) => params.sceneName === 'hwio' && params.sceneItemId)).toEqual([])
	})
})

/** An outer scene as the last release left it: feeds (one from a run before this one), a label and a cover, beside a user's own image and Media Source. */
const legacy = () => {
	const fake = fakeObs()
	fake.scenes.set('hwio', [])
	for (const [index, name] of ['a wide', 'b wide', 'd wide', 'z wide'].entries())
		fake.inputs.set(name, inputOf(feed(name, 5000 + index)))
	fake.inputs.set('logo', { inputKind: 'image_source', inputSettings: {} })
	fake.inputs.set('clip', { inputKind: 'ffmpeg_source', inputSettings: { local_file: '/clip.mp4' } })
	fake.inputs.set('a wide label', { inputKind: 'text_ft2_source_v2', inputSettings: {} })
	for (const name of ['logo', 'a wide', 'b wide', 'd wide', 'z wide', 'a wide label', 'b wide', 'clip'])
		fake.add('hwio', name)
	return fake
}

/** `legacy`, its outer scene on program: alone, or in studio mode on the preview too, a program switch taking two calls to fade. */
const legacyShown = (studio = false) => {
	const fake = legacy()
	Object.assign(fake.state, studio ? { program: 'hwio', preview: 'hwio', fade: 2 } : { program: 'hwio' })
	return fake
}

describe('a scene collection from before nesting', () => {
	test("moves hwio's items out of the outer scene, keeping each feed's input, and leaves the user's", async () => {
		const fake = legacy()
		const kept = fake.inputs.get('z wide')
		await pass(fake.connect(), {
			shown: [feed('a wide'), feed('b wide', 5001)],
			hidden: ['d wide'],
			labels: true,
		})
		expect(fake.names('hwio')).toEqual(['logo', 'clip', 'hwio tiles'])
		expect(fake.inputs.get('z wide')).toBe(kept)
		const tiles = fake.scenes.get('hwio tiles') ?? []
		expect(
			tiles
				.filter(({ sceneItemEnabled }) => !sceneItemEnabled)
				.map(({ sourceName }) => sourceName)
				.toSorted(),
		).toEqual(['d wide', 'z wide'])
		expect(
			fake.calls.filter(({ method, params }) => method === 'CreateInput' && str(params.inputName).endsWith('wide')),
		).toEqual([])
	})
	test('migrates only until the tiles scene is nested: a feed the user adds to the outer scene later stays', async () => {
		const fake = legacy()
		await pass(fake.connect(), { shown: [feed('a wide')] })
		fake.add('hwio', 'a wide')
		await pass(fake.connect(), { shown: [feed('a wide')] })
		expect(fake.names('hwio')).toEqual(['logo', 'clip', 'hwio tiles', 'a wide'])
	})
	test('a pass that loses one call, or every call from any one on, is resumed by the next: the migration completes, no feed input is lost, and OBS shows the outer scene again', async () => {
		const view = { shown: [feed('a wide'), feed('b wide', 5001)], hidden: ['d wide'], labels: true }
		const drops = {
			from: (seen: number, cut: number) => seen >= cut,
			only: (seen: number, cut: number) => seen === cut,
		}
		for (const studio of [false, true]) {
			const clean = legacyShown(studio)
			await pass(clean.connect(), view)
			for (let cut = 0; cut < clean.calls.length; cut++)
				for (const [mode, dropped] of Object.entries(drops)) {
					const fake = legacyShown(studio)
					let seen = 0
					fake.state.drop = () => dropped(seen++, cut)
					const ended = await pass(fake.connect(), view)
						.then(() => 'completed')
						.catch(String)
					// A lone drop on a read the pass already tolerates lets it complete; a drop from here on never does.
					if (mode === 'from') expect(`${cut}: ${ended}`).toContain('socket dropped')
					fake.state.drop = undefined
					await pass(fake.connect(), view)
					const lost = ['a wide', 'b wide', 'd wide', 'z wide'].filter((name) => !fake.inputs.has(name))
					const scenes = fake.scenes.keys().toArray().toSorted()
					const views = [fake.state.program, fake.state.preview]
					expect({ studio, mode, cut, outer: fake.names('hwio'), lost, views, scenes }).toEqual({
						studio,
						mode,
						cut,
						outer: ['logo', 'clip', 'hwio tiles'],
						lost: [],
						views: ['hwio', studio ? 'hwio' : undefined],
						scenes: ['Scene', 'hwio', 'hwio tiles'],
					})
				}
		}
	})
	test("a user's source named like an overlay stays, input and all, unless it is hwio's kind over an hwio feed", async () => {
		const fake = legacy()
		const own = {
			'Stream label': 'text_ft2_source_v2',
			'BRB slate': 'image_source',
			'Intro slate': 'color_source_v3',
			'clip label': 'text_ft2_source_v2',
			'a wide failover': 'image_source',
		}
		for (const [name, inputKind] of Object.entries(own)) {
			fake.inputs.set(name, { inputKind, inputSettings: {} })
			fake.add('hwio', name)
		}
		await pass(fake.connect(), { shown: [feed('a wide')] })
		expect(fake.names('hwio')).toEqual(['logo', 'clip', ...Object.keys(own), 'hwio tiles'])
		expect(fake.names('hwio tiles')).toContain('a wide label')
		expect(Object.keys(own).filter((name) => !fake.inputs.has(name))).toEqual([])
	})
	test('an overlay input another scene still shows joins the tiles scene rather than refusing as a duplicate', async () => {
		const fake = legacy()
		fake.scenes.set('other', [])
		fake.add('other', 'a wide label')
		await pass(fake.connect(), { shown: [feed('a wide')], labels: true })
		expect(fake.names('hwio tiles')).toContain('a wide label')
		expect(fake.names('hwio')).not.toContain('a wide label')
	})
	test("tells hwio's feed inputs from the user's own by how they read", () => {
		const viewer = inputOf({
			name: 'a wide',
			audio: false,
			kind: 'viewer',
			url: 'http://127.0.0.1:4000/?feed=a%20wide',
			width: 1,
			height: 1,
			fps: 30,
		})
		expect([viewer, inputOf(feed('a wide'))].map(isFeedInput)).toEqual([true, true])
		const own = [
			{ inputKind: 'browser_source', inputSettings: { url: 'https://example.com/chat' } },
			{ inputKind: 'ffmpeg_source', inputSettings: { local_file: '/clip.mp4' } },
			{ inputKind: 'image_source', inputSettings: {} },
		]
		expect(own.map(isFeedInput)).toEqual([false, false, false])
	})
})

/** Calls that point a view of OBS at another scene. */
const switches = (calls: Call[]) => calls.filter(({ method }) => method.startsWith('SetCurrent'))

describe("moving a scene collection from before nesting, OBS's views", () => {
	test('runs while OBS shows another scene, then shows the outer scene again, the holding scene gone', async () => {
		const fake = legacy()
		fake.state.program = 'hwio'
		await pass(fake.connect(), { shown: [feed('a wide')] })
		expect(outerWrites(fake.calls).some(({ method }) => method === 'RemoveSceneItem')).toBe(true)
		expect(shownWrites(fake.calls)).toEqual(['CreateSceneItem:hwio tiles'])
		expect(fake.state.program).toBe('hwio')
		expect(fake.scenes.keys().toArray().toSorted()).toEqual(['Scene', 'hwio', 'hwio tiles'])
	})
	test("in studio mode, only the preview leaves the outer scene, as only it is in OBS's Sources dock: the program, whose switches OBS drops mid-fade, is never switched", async () => {
		for (const [program, preview] of [
			['hwio', 'Scene'],
			['Scene', 'hwio'],
			['hwio', 'hwio'],
		] as const) {
			const fake = legacy()
			Object.assign(fake.state, { program, preview, fade: 3 })
			await pass(fake.connect(), { shown: [feed('a wide')] })
			const moved = outerWrites(fake.calls).some(({ method }) => method === 'RemoveSceneItem')
			expect({
				program,
				preview,
				moved,
				after: [fake.state.program, fake.state.preview],
				programSwitches: switches(fake.calls).filter(({ method }) => method === 'SetCurrentProgramScene'),
				shownWrites: shownWrites(fake.calls),
			}).toEqual({
				program,
				preview,
				moved: true,
				after: [program, preview],
				programSwitches: [],
				shownWrites: preview === 'hwio' ? ['CreateSceneItem:hwio tiles'] : [],
			})
		}
	})
	test('waits until OBS reads the preview off the outer scene before moving, as OBS queues a preview switch without waiting for it', async () => {
		const fake = legacy()
		Object.assign(fake.state, { program: 'Scene', preview: 'hwio', previewLag: 3 })
		await pass(fake.connect(), { shown: [feed('a wide')] })
		expect(shownWrites(fake.calls)).toEqual(['CreateSceneItem:hwio tiles'])
		expect([fake.state.program, fake.state.preview]).toEqual(['Scene', 'hwio'])
	})
	test("a call that fails once the dock's view left the outer scene still puts that view back in the same pass", async () => {
		for (const studio of [false, true]) {
			const fake = legacyShown(studio)
			let armed = false
			fake.state.drop = ({ method, params }) => {
				if (armed) return !(armed = false)
				armed = method.startsWith('SetCurrent') && params.sceneName === 'hwio moving'
				return false
			}
			const ended = await pass(fake.connect(), { shown: [feed('a wide')] })
				.then(() => 'completed')
				.catch(String)
			expect({
				studio,
				ended: ended.includes('socket dropped'),
				views: [fake.state.program, fake.state.preview],
			}).toEqual({
				studio,
				ended: true,
				views: ['hwio', studio ? 'hwio' : undefined],
			})
		}
	})
	test.each([2, 5, 8, 12, 40])('a holding scene left on program ends off every view, fade %d', async (fade) => {
		const fake = legacyShown(true)
		fake.scenes.set('hwio moving', [])
		Object.assign(fake.state, { program: 'hwio moving', fade })
		await pass(fake.connect(), { shown: [feed('a wide')] })
		expect([fake.state.program, fake.state.preview, fake.scenes.has('hwio moving')]).toEqual(['hwio', 'hwio', false])
	})
	test('switches no view when none shows the outer scene, or when nothing needs moving', async () => {
		const elsewhere = legacy()
		await pass(elsewhere.connect(), { shown: [feed('a wide')] })
		const fresh = fakeObs()
		fresh.scenes.set('hwio', [])
		fresh.state.program = 'hwio'
		await pass(fresh.connect(), fullWall)
		expect([switches(elsewhere.calls), switches(fresh.calls)]).toEqual([[], []])
		expect([elsewhere.state.program, fresh.state.program]).toEqual(['Scene', 'hwio'])
	})
})

describe('syncObsFeeds swap back', () => {
	test('a tile its backup covered keeps the cover until the primary plays', async () => {
		const fake = fakeObs()
		await pass(fake.connect(), {
			shown: [feed('a wide'), feed('b wide', 5001)],
			failovers: [['a wide', { text: 'failover: b:wide', cover: 'b wide' }]],
		})
		const before = fake.calls.length
		let looks = 0
		Object.defineProperty(fake.state, 'mediaState', {
			get: () => (++looks < 3 ? 'OBS_MEDIA_STATE_OPENING' : 'OBS_MEDIA_STATE_PLAYING'),
		})
		await pass(fake.connect(), { shown: [feed('a wide'), feed('b wide', 5001)] })
		const after = fake.calls.slice(before).map(({ method }) => method)
		expect(looks).toBe(3)
		expect(after.indexOf('RemoveSceneItem')).toBeGreaterThan(after.lastIndexOf('GetMediaInputStatus'))
	})
})

describe('removeSources', () => {
	test('removes cover scene items before any input', async () => {
		const fake = fakeObs()
		await pass(fake.connect(), {
			shown: [feed('a tele'), feed('b tele', 5001)],
			failovers: [['a tele', { text: 'failover: b:tele', cover: 'b tele' }]],
		})
		const before = fake.calls.length
		await removeSources(fake.connect(), 'hwio', ['a tele', 'b tele'])
		const after = fake.calls.slice(before).map(({ method, params }) => `${method}:${str(params.inputName)}`)
		const detached = after.indexOf('RemoveSceneItem:')
		expect(detached).toBeGreaterThan(-1)
		expect(['a tele', 'b tele'].map((name) => after.indexOf(`RemoveInput:${name}`) > detached)).toEqual([true, true])
	})
})

/** A learned-caps store in memory, so a session never reads the user's cache. */
const memoryRemembered = (): Remembered => {
	let learned = { ceilings: {}, relays: {} }
	return { load: () => learned, save: (next) => void (learned = next), where: 'memory' }
}

/** A phone-free group runner: live at once on `set`, stopped on `close` (calling `closing` first) or on a `set` of none, as `phoneGroup` reports. */
const fakeRunner = (args: Runner, closing: () => void) => {
	let streams: readonly Stream[] = []
	return {
		id: `fake ${args.phone}`,
		control: () => false,
		clock: () => undefined,
		port: () => undefined,
		set: (next: readonly Stream[]) => {
			if (next.length > 0) args.onState(next, { state: 'live', serial: args.phone, chosen: new Map() })
			else if (streams.length > 0) args.onState(streams, { state: 'stopped' })
			streams = next
			return Promise.resolve()
		},
		close: () => {
			closing()
			if (streams.length > 0) args.onState(streams, { state: 'stopped' })
			return Promise.resolve()
		},
	}
}
afterEach(() => {
	runnerOf = undefined
})
const canvas = { width: 1920, height: 1080, fps: 30 }

describe('closing a session', () => {
	test('turns every feed off before its phones stop, so each reads off after rather than starting', async () => {
		const fake = fakeObs()
		const atClose: boolean[][] = []
		const session = startSession({
			obs: {
				scene: 'hwio',
				canvas,
				labels: false,
				decode: 'browser',
				link: { open: () => Promise.resolve(fake.connect()), running: () => Promise.resolve(fake.connect()) },
			},
			resolve: 'auto',
			options: () =>
				parseStreamOptions(
					R.mapValues(UP_OPTIONS, ({ default: value }) => value),
					canvas,
				),
			remembered: memoryRemembered(),
			log: () => undefined,
		})
		runnerOf = (args) => fakeRunner(args, () => void atClose.push(session.status().feeds.map(({ on }) => on)))
		const feeds = [
			{ phone: 'a', stream: 'wide' },
			{ phone: 'b', stream: 'wide' },
		]
		const on = await session.set(feeds, true)
		expect(on.feeds.map(({ state }) => state)).toEqual(['live', 'live'])
		await session.close()
		expect(atClose).toEqual(feeds.map(() => [false, false]))
		expect(session.status().feeds.map(({ state }) => state)).toEqual(['off', 'off'])
	})
	test('waits out a pass in flight, then removes the sources, and no outer-scene call follows', async () => {
		const fake = fakeObs()
		await pass(fake.connect(), {})
		const link = {
			open: () => Promise.resolve(fake.connect('pass')),
			running: () => Promise.resolve(fake.connect('teardown')),
		}
		const session = startSession({
			obs: { scene: 'hwio', canvas: { width: 1920, height: 1080, fps: 30 }, labels: false, decode: 'browser', link },
			resolve: 'auto',
			options: () => {
				throw new Error('no phone in this test')
			},
			remembered: memoryRemembered(),
			log: () => undefined,
		})
		const held = Promise.withResolvers<undefined>()
		fake.state.gate = held.promise
		const turning = session.set([], false)
		await Bun.sleep(5)
		const closing = session.close()
		await Bun.sleep(5)
		const atClose = fake.calls.length
		fake.state.gate = undefined
		held.resolve(undefined)
		await Promise.all([turning, closing])
		const after = fake.calls.slice(atClose)
		const teardown = after.findIndex(({ via }) => via === 'teardown')
		expect(after.slice(0, teardown).every(({ via }) => via === 'pass')).toBe(true)
		expect(after.slice(teardown).map(({ via }) => via)).not.toContain('pass')
		expect(after.slice(teardown).filter(({ params }) => params.sceneName === 'hwio')).toEqual([])
		expect(teardown).toBeGreaterThan(0)
	})
})
