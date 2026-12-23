import { describe, expect, test } from 'bun:test'
import { type Canvas, type Feed, feedName, type Group } from './core'
import { comesBack, type Due, encoderSeam, heldBeside, requestedHeld, stepsUp } from './encoderSeam'
import type { FeedState, FeedStatus } from './status'

const fhd = { width: 1920, height: 1080, fps: 60 }
const tall = { width: 1080, height: 2400, fps: 60 }
/** `tall` within the 1080p60 ceiling. */
const tallWithin = { width: 1080, height: 1920, fps: 60 }
const onPhone = (stream: string, state: FeedState, chosen?: FeedStatus['chosen'], phone = 'a'): FeedStatus => ({
	feed: { phone, stream },
	on: true,
	state,
	...(chosen && { chosen }),
})
/** `auto` on a 1080p60 OBS canvas: what each group asks for. */
const canvas = (): Canvas => fhd
const heldNames = (group: Group, feeds: FeedStatus[]) =>
	heldBeside({ phone: 'a', group }, feeds, canvas).map(({ stream }) => stream)

describe('the encoder budget', () => {
	test("a starting screen counts the phone's cameras, and the cameras the screen; a sound counts toward none", () => {
		const cameras = [onPhone('back', 'live', fhd), onPhone('tele', 'live', fhd)]
		const live = [...cameras, onPhone('screen', 'live', tall), onPhone('mic', 'live'), onPhone('screen-audio', 'live')]
		expect(heldBeside({ phone: 'a', group: 'screen' }, live, canvas)).toEqual(
			['back', 'tele'].map((stream) => ({ stream, ...fhd })),
		)
		expect(heldNames('camera', live)).toEqual(['screen'])
	})
	test('groups restarting together each count the other at the most its next start asks for, not its last choice', () => {
		const stale = { width: 1280, height: 720, fps: 30 }
		const cameras = [onPhone('back', 'starting', stale), onPhone('tele', 'starting', stale)]
		expect(
			heldBeside({ phone: 'a', group: 'screen' }, [...cameras, onPhone('screen', 'starting', tall)], canvas),
		).toEqual(['back', 'tele'].map((stream) => ({ stream, ...fhd, starting: true })))
		expect(
			heldBeside({ phone: 'a', group: 'camera' }, [...cameras, onPhone('screen', 'starting', tall)], canvas),
		).toEqual([{ stream: 'screen', ...tallWithin, starting: true }])
		expect(heldNames('screen', [onPhone('back', 'starting')])).toEqual(['back'])
		expect(heldNames('camera', [onPhone('screen', 'retrying', tall)])).toEqual(['screen'])
	})
	test('a starting feed counts within its ceiling, open bounds (max) at the most measured or its last choice', () => {
		const max = { width: 7680, height: 4320, fps: 1000 }
		const screen = { width: 1440, height: 3120, fps: 120 }
		expect(requestedHeld('screen', max, screen)).toEqual({ stream: 'screen', ...screen, starting: true })
		expect(requestedHeld('back', max)).toEqual({ stream: 'back', ...fhd, starting: true })
		expect(requestedHeld('back', { width: 1280, height: 720, fps: 30 }, fhd)).toEqual({
			stream: 'back',
			width: 1280,
			height: 720,
			fps: 30,
			starting: true,
		})
	})
	test('a feed off, failed, live with no choice yet, or on another phone holds no encoder here', () => {
		const idle = [onPhone('back', 'off', fhd), onPhone('tele', 'failed', fhd), onPhone('front', 'live')]
		expect(
			heldNames('screen', [...idle, onPhone('wide', 'live', fhd, 'b'), onPhone('wide', 'starting', fhd, 'b')]),
		).toEqual([])
	})
})

const none = () => false
const stepsUpBeside = (group: Group, held: string[], feeds: FeedStatus[], returns: (feed: Feed) => boolean = none) =>
	stepsUp({ phone: 'a', group, held: held.map((stream) => ({ stream, ...fhd })) }, feeds, returns)
const screenLive = onPhone('screen', 'live', tall)

describe('stepping back up', () => {
	test('a screen stepped down for the cameras steps up once they stop, and cameras stepped down for the screen too', () => {
		expect(stepsUpBeside('screen', ['back'], [onPhone('back', 'off', fhd), screenLive])).toBe(true)
		expect(stepsUpBeside('camera', ['screen'], [onPhone('back', 'live', fhd), onPhone('screen', 'failed', tall)])).toBe(
			true,
		)
	})
	test('no restart while what it gave way to still holds its encoder, or started beside nothing', () => {
		for (const state of ['live', 'retrying', 'starting'] satisfies FeedState[])
			expect(stepsUpBeside('screen', ['back'], [onPhone('back', state, fhd), screenLive])).toBe(false)
		expect(stepsUpBeside('screen', [], [onPhone('back', 'off', fhd), screenLive])).toBe(false)
	})
	test("waits for another group there to finish starting, and for itself to be live; another phone's feeds never count", () => {
		const lensOff = [onPhone('tele', 'off', fhd), screenLive]
		expect(stepsUpBeside('screen', ['back', 'tele'], [onPhone('back', 'starting', fhd), ...lensOff])).toBe(false)
		expect(stepsUpBeside('screen', ['back', 'tele'], [onPhone('back', 'live', fhd), ...lensOff])).toBe(true)
		expect(stepsUpBeside('screen', ['back'], [onPhone('back', 'off', fhd), onPhone('screen', 'retrying', tall)])).toBe(
			false,
		)
		expect(
			stepsUpBeside('screen', ['back'], [onPhone('back', 'off', fhd, 'b'), onPhone('back', 'live', fhd), screenLive]),
		).toBe(false)
	})
	test('a feed failed by stalling that its retry brings back still holds its place', () => {
		const stalled = [onPhone('back', 'failed', fhd), screenLive]
		expect(stepsUpBeside('screen', ['back'], stalled, ({ stream }) => stream === 'back')).toBe(false)
		expect(stepsUpBeside('screen', ['back'], stalled, ({ stream }) => stream === 'screen')).toBe(true)
	})
	test('a feed counted at its ceiling that settled smaller on some axis and larger on none gave way', () => {
		const settled = (chosen: FeedStatus['chosen']) =>
			stepsUpBeside('screen', ['back'], [onPhone('back', 'live', chosen), screenLive])
		expect(settled({ width: 1280, height: 720, fps: 60 })).toBe(true)
		expect(settled({ ...fhd, fps: 30 })).toBe(true)
		expect(settled({ width: 1080, height: 1920, fps: 30 })).toBe(true)
		expect(settled(fhd)).toBe(false)
		expect(settled({ width: 1920, height: 1440, fps: 30 })).toBe(false)
		expect(stepsUpBeside('screen', ['back'], [onPhone('back', 'retrying', { ...fhd, fps: 30 }), screenLive])).toBe(true)
		expect(stepsUpBeside('screen', ['back'], [onPhone('back', 'live'), screenLive])).toBe(false)
	})
})

/** A feed failed by a refusal beside `beside`, as `applyGroupState` leaves it from the server's `SERVER.beside` line; its error's words play no part. */
const refused = (stream: string, beside: string[]): FeedStatus => ({ ...onPhone(stream, 'failed'), error: '', beside })
const refusedScreen = (beside = ['back', 'tele']) => refused('screen', beside)
const hd = { width: 1280, height: 720, fps: 30 }
const settledCameras = (chosen: Canvas) => ['back', 'tele'].map((stream) => onPhone(stream, 'live', chosen))

describe('a feed refused beside other encoders', () => {
	test('comes back once every stream its refusal names stopped, and nothing else there is starting', () => {
		const screen = refusedScreen()
		const back = onPhone('back', 'off', fhd)
		expect(comesBack(screen, [], [screen, back, onPhone('tele', 'live', fhd)], none)).toBe(false)
		expect(comesBack(screen, [], [screen, back, onPhone('tele', 'failed', fhd)], none)).toBe(true)
		expect(comesBack(screen, [], [screen, back], none)).toBe(true)
		expect(comesBack(screen, [], [screen, back, onPhone('front', 'starting')], none)).toBe(false)
		expect(comesBack(screen, [], [screen, back, onPhone('front', 'live', fhd)], none)).toBe(true)
	})
	test("comes back once a named stream its group's start counted at its ceiling settles smaller, not while it holds that", () => {
		const screen = refusedScreen()
		const counted = ['back', 'tele'].map((stream) => ({ stream, ...fhd }))
		expect(comesBack(screen, counted, [screen, ...settledCameras(hd)], none)).toBe(true)
		expect(comesBack(screen, counted, [screen, ...settledCameras(fhd)], none)).toBe(false)
		// A named stream that start counted none of comes back only once it stops.
		expect(comesBack(screen, counted.slice(0, 1), [screen, ...settledCameras(hd)], none)).toBe(false)
	})
	test('waits for a named feed its stall retry brings back; another error, or a feed not failed, never comes back here', () => {
		const screen = refusedScreen(['back'])
		expect(comesBack(screen, [], [screen, onPhone('back', 'failed', fhd)], ({ stream }) => stream === 'back')).toBe(
			false,
		)
		const other = {
			...onPhone('screen', 'failed'),
			error: "this phone's encoder takes no size of its 1080x2400 screen",
		}
		expect(comesBack(other, [], [other, onPhone('back', 'off', fhd)], none)).toBe(false)
		expect(comesBack({ ...screen, state: 'retrying' }, [], [onPhone('back', 'off', fhd)], none)).toBe(false)
		expect(comesBack(screen, [], [screen, onPhone('back', 'live', fhd), onPhone('back', 'off', fhd, 'b')], none)).toBe(
			false,
		)
	})
})

/** A seam over `statuses` whose restarts wait in `queue` until a test runs them, as the session's serial queue does. */
const seamOver = (statuses: FeedStatus[]) => {
	const feeds = new Map(statuses.map((status) => [feedName(status.feed), status]))
	const queue: { group: string; due: () => Due }[] = []
	const seam = encoderSeam({ feeds, ceiling: canvas, returns: none }, (phone, group, due) => {
		queue.push({ group: `${phone} ${group}`, due })
	})
	/** Each due restart, as its group and the refused streams that come back with it. */
	const run = () => {
		const ran: string[] = []
		for (const { group, due } of queue.splice(0)) {
			const restarting = due()
			if (restarting) ran.push([group, ...('back' in restarting ? restarting.back : [])].join(' '))
		}
		return ran
	}
	return { seam, queue, run }
}

describe('the encoder seam', () => {
	test('a group stepped down beside another restarts once that one stops, then counts what its next start sees', () => {
		const back = onPhone('back', 'live', fhd)
		const { seam, queue, run } = seamOver([back, onPhone('screen', 'live')])
		expect(seam.starting('a', 'screen')).toEqual([{ stream: 'back', ...fhd }])
		seam.check()
		expect(queue).toEqual([])
		back.state = 'off'
		seam.check()
		seam.check()
		expect(queue).toHaveLength(1)
		expect(run()).toEqual(['a screen'])
		seam.check()
		expect(queue).toEqual([])
		expect(seam.starting('a', 'screen')).toEqual([])
	})
	test('a due restart says what it does: a step-up on what the group runs, or the refused streams it brings back', () => {
		const back = onPhone('back', 'live', fhd)
		const stepping = seamOver([back, onPhone('screen', 'live', tall)])
		stepping.seam.starting('a', 'screen')
		back.state = 'off'
		stepping.seam.check()
		expect(stepping.queue.map(({ due }) => due())).toEqual([{ stepUp: true }])
		const refusing = seamOver([onPhone('back', 'off', fhd), refusedScreen(['back'])])
		refusing.seam.check()
		expect(refusing.queue.splice(0).map(({ due }) => due())).toEqual([{ back: ['screen'] }])
		refusing.seam.check()
		refusing.seam.close()
		expect(refusing.queue.map(({ due }) => due())).toEqual([undefined])
	})
	test('a step-up and a camera start on one phone never both launch leaving the other out of held', () => {
		const back = onPhone('back', 'live', fhd)
		const tele = onPhone('tele', 'off')
		const screen = onPhone('screen', 'live', tall)
		const { seam, run } = seamOver([back, tele, screen])
		seam.starting('a', 'screen')
		back.state = 'failed'
		seam.check()
		// A backup starts on the phone before the queued step-up's turn: the step-up stands down, and the camera counts the live screen.
		tele.state = 'starting'
		expect(seam.starting('a', 'camera')).toEqual([{ stream: 'screen', ...tall }])
		expect(run()).toEqual([])
		// The step-up's turn comes first: the screen restarts, and the camera then counts it as starting, at what it may ask for.
		tele.state = 'off'
		seam.check()
		expect(run()).toEqual(['a screen'])
		screen.state = 'starting'
		expect(seam.starting('a', 'screen')).toEqual([])
		tele.state = 'starting'
		expect(seam.starting('a', 'camera')).toEqual([{ stream: 'screen', ...tallWithin, starting: true }])
	})
	test('a group counted beside a starting peer at its ceiling steps up once that peer settles smaller', () => {
		const back = onPhone('back', 'starting')
		const { seam, run } = seamOver([back, onPhone('screen', 'live', tall)])
		expect(seam.starting('a', 'screen')).toEqual([{ stream: 'back', ...fhd, starting: true }])
		back.state = 'live'
		back.chosen = fhd
		seam.check()
		expect(run()).toEqual([])
		back.chosen = { width: 1280, height: 720, fps: 30 }
		seam.check()
		expect(run()).toEqual(['a screen'])
	})
	test('a refused feed still wanted comes back with its group once what it was refused beside is off, in one restart beside a step-up', () => {
		const back = onPhone('back', 'live', fhd)
		const screen = refusedScreen(['back'])
		const { seam, run } = seamOver([back, screen])
		seam.check()
		expect(run()).toEqual([])
		back.state = 'off'
		screen.on = false
		seam.check()
		expect(run()).toEqual([])
		screen.on = true
		seam.check()
		expect(run()).toEqual(['a screen screen'])
		// A lens refused beside the screen, its sibling stepped down beside it: the screen off restarts the cameras once, the lens with them.
		const shown = onPhone('screen', 'live', tall)
		const cameras = seamOver([onPhone('back', 'live', fhd), refused('tele', ['screen']), shown])
		cameras.seam.starting('a', 'camera')
		shown.state = 'off'
		cameras.seam.check()
		expect(cameras.queue).toHaveLength(1)
		expect(cameras.run()).toEqual(['a camera tele'])
	})
	test('a feed refused beside peers it counted at their ceiling comes back once they go live smaller', () => {
		const cameras = [onPhone('back', 'starting', hd), onPhone('tele', 'starting', hd)]
		const screen = onPhone('screen', 'starting')
		const { seam, run } = seamOver([...cameras, screen])
		expect(seam.starting('a', 'screen')).toEqual(['back', 'tele'].map((stream) => ({ stream, ...fhd, starting: true })))
		screen.state = 'failed'
		screen.beside = ['back', 'tele']
		seam.check()
		expect(run()).toEqual([])
		for (const camera of cameras) camera.state = 'live'
		seam.check()
		expect(run()).toEqual(['a screen screen'])
	})
	test('a queued restart is due only against the latest start, and none is once the seam closes', () => {
		const back = onPhone('back', 'live', fhd)
		const { seam, queue, run } = seamOver([back, onPhone('screen', 'live', tall)])
		seam.starting('a', 'screen')
		back.state = 'off'
		seam.check()
		// The screen restarted for another reason before the step-up's turn: what it counted then is what is checked.
		expect(seam.starting('a', 'screen')).toEqual([])
		expect(run()).toEqual([])
		back.state = 'live'
		seam.starting('a', 'screen')
		back.state = 'off'
		seam.check()
		seam.close()
		expect(run()).toEqual([])
		seam.check()
		expect(queue).toEqual([])
	})
})
