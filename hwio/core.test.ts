import { describe, expect, test } from 'bun:test'
import {
	BASIC_STREAMS,
	canStream,
	complete,
	fallbackStreams,
	formatStatus,
	type Group,
	groupOf,
	isAudioName,
	nextOrient,
	parseFeed,
	parseOrient,
	type PhoneCameras,
	SERVER,
	SERVER_OPTIONS,
	soundOf,
	staleJars,
	startsAfter,
	STREAM_NAMES,
	uniqueFeeds,
} from './core'
import { displayOf } from './display'
import { menuKeys, menuLines } from './menu'
import { gridCells } from './obs'

// `HwioServer list` on a Pixel 7 Pro (trimmed) and a Pixel 4 XL, whose HAL streams one camera at a time.
const PIXEL_7_PRO: PhoneCameras = {
	cameras: [
		{
			id: '0',
			facing: 'back',
			sizes: ['1920x1080'],
			fps: [30, 60],
			highSpeed: ['1920x1080@240'],
			dynamicRange: ['sdr', 'hlg'],
		},
		{ id: '1', facing: 'front', sizes: ['1920x1080'], fps: [30], highSpeed: [], dynamicRange: ['sdr', 'hlg'] },
	],
	concurrent: [['0', '1']],
	lenses: [
		{ name: 'back', id: '0', physical: null, facing: 'back', equivalentMm: 24, zoom: 1 },
		{ name: 'ultrawide', id: '0', physical: '3', facing: 'back', equivalentMm: 13, zoom: 0.54 },
		{ name: 'wide', id: '0', physical: '2', facing: 'back', equivalentMm: 24, zoom: 1 },
		{ name: 'tele', id: '0', physical: '4', facing: 'back', equivalentMm: 116, zoom: 4.83 },
		{ name: 'front', id: '1', physical: null, facing: 'front', equivalentMm: 21, zoom: 1 },
	],
	encoders: { h264: ['High'], hevc: ['Main', 'Main10'] },
}
const PIXEL_4_XL: PhoneCameras = { ...PIXEL_7_PRO, concurrent: [] }

describe('parseFeed', () => {
	test('stream defaults to back', () => expect(parseFeed('my-phone')).toEqual({ phone: 'my-phone', stream: 'back' }))
	test('a lens is a stream', () =>
		expect(parseFeed('spare-phone:front-ultrawide')).toEqual({ phone: 'spare-phone', stream: 'front-ultrawide' }))
	test('ip:port phone keeps its port', () =>
		expect(parseFeed('192.0.2.16:34281:front')).toEqual({ phone: '192.0.2.16:34281', stream: 'front' }))
	test('the mic is a feed', () => expect(parseFeed('my-phone:mic')).toEqual({ phone: 'my-phone', stream: 'mic' }))
	test('a malformed stream is refused (a well-formed unknown lens is the phone’s to refuse)', () =>
		expect(() => parseFeed('my-phone:Tele!')).toThrow('bad feed'))
	test('a feed named twice counts once', () =>
		expect(uniqueFeeds(['a', 'a:back', 'a:mic'].map(parseFeed))).toEqual([
			{ phone: 'a', stream: 'back' },
			{ phone: 'a', stream: 'mic' },
		]))
})

describe('SERVER.parseArgs', () => {
	test("a running server's streams", () =>
		expect(SERVER.parseArgs('0a1b2c3d size=1920x1080 fps=60 bitrate=0 orient=auto tele mic')).toEqual({
			scid: '0a1b2c3d',
			streams: ['tele', 'mic'],
		}))
	test('its args round-trip', () =>
		expect(
			SERVER.parseArgs(
				SERVER.streamArgs(
					'0a1b2c3d',
					{
						width: 1920,
						height: 1080,
						fps: 60,
						bitrate: 0,
						orient: 'follow',
						relay: 'auto',
						codec: 'auto',
						dynamicRange: 'sdr',
						sync: 'aligned',
					},
					['back', 'ultrawide'],
				).join(' '),
			),
		).toEqual({ scid: '0a1b2c3d', streams: ['back', 'ultrawide'] }))
	test('each per-phone option is one server argument', () => {
		const args = SERVER.streamArgs(
			'0a1b2c3d',
			{
				width: 1,
				height: 1,
				fps: 1,
				bitrate: 0,
				orient: 'auto',
				relay: 'auto',
				codec: 'auto',
				dynamicRange: 'sdr',
				sync: 'aligned',
			},
			['back'],
		)
		const named = args.flatMap((arg) => /^([a-z-]+)=/.exec(arg)?.[1] ?? [])
		expect(named.toSorted()).toEqual([...SERVER_OPTIONS].toSorted())
	})
	test('a list run is no stream', () => expect(SERVER.parseArgs('list')).toBeUndefined())
	test("the encoders a phone's other groups hold ride as one held= argument, never read back as a stream", () => {
		const options = {
			width: 1,
			height: 1,
			fps: 1,
			bitrate: 0,
			orient: 'auto',
			relay: 'auto',
			codec: 'auto',
			dynamicRange: 'sdr',
			sync: 'aligned',
		} as const
		const held = [
			{ stream: 'back', width: 1920, height: 1080, fps: 60 },
			{ stream: 'front', width: 1080, height: 1920, fps: 30, starting: true },
		] as const
		const args = SERVER.streamArgs('0a1b2c3d', { ...options, held }, ['screen'])
		expect(args.filter((arg) => arg.startsWith('held='))).toEqual([
			'held=back:1920x1080@60,front:1080x1920@30:starting',
		])
		expect(SERVER.parseArgs(args.join(' '))).toEqual({ scid: '0a1b2c3d', streams: ['screen'] })
		expect(SERVER.streamArgs('0a1b2c3d', { ...options, held: [] }, ['screen'])).toEqual(
			SERVER.streamArgs('0a1b2c3d', options, ['screen']),
		)
	})
	test('any lens reports what it chose, turned upright', () =>
		expect(SERVER.chosen('front-ultrawide 1080x1920 30fps 8Mbps rates=30,24,15 sizes=1920x1080,1280x720')).toEqual({
			stream: 'front-ultrawide',
			width: 1080,
			height: 1920,
			fps: 30,
			rates: [30, 24, 15],
			sizes: [
				{ long: 1920, short: 1080 },
				{ long: 1280, short: 720 },
			],
		}))
	test('a server without the size list offers only the size it chose', () =>
		expect(SERVER.chosen('wide 1080x1920 60fps 4Mbps rates=60')?.sizes).toEqual([{ long: 1920, short: 1080 }]))
	test('a server without the rate list offers only what it chose', () =>
		expect(SERVER.chosen('wide 1920x1080 60fps 4Mbps')?.rates).toEqual([60]))
	test('a camera reports the path its frames took, and what keeps a relay from being skipped', () => {
		expect(SERVER.path('tele path=direct')).toEqual({ stream: 'tele', path: 'direct', needs: undefined })
		expect(SERVER.path('wide path=relay needs=turn')).toEqual({ stream: 'wide', path: 'relay', needs: 'turn' })
		expect(SERVER.path('wide path=relay needs=clock')?.needs).toBe('clock')
		expect(SERVER.path('wide path=relay')?.needs).toBeUndefined()
		expect(SERVER.path('wide 1920x1080 30fps 4Mbps rates=30')).toBeUndefined()
		expect(SERVER.chosen('wide path=relay')).toBeUndefined()
	})
	test('the mic line is not a camera', () => expect(SERVER.chosen('mic 48000Hz 128kbps')).toBeUndefined())
	test("a refusal beside other groups' encoders names them on its own line, read by its tag, never from the error's words", () => {
		expect(SERVER.refusedBeside(`${SERVER.beside} back,tele`)).toEqual(['back', 'tele'])
		expect(SERVER.refusedBeside(`${SERVER.beside} screen`)).toEqual(['screen'])
		for (const line of [
			"this phone's encoder can't keep up with these cameras beside the screen; turn off screen, or stream fewer cameras",
			SERVER.beside,
			`${SERVER.beside} back,`,
			`${SERVER.beside} back tele`,
			'wide 1920x1080 30fps 4Mbps rates=30',
		])
			expect(SERVER.refusedBeside(line)).toBeUndefined()
	})
})

describe('screen streams', () => {
	test('the screen and what it plays are feeds like a lens', () =>
		expect(['my-phone:screen', 'my-phone:screen-audio'].map(parseFeed)).toEqual([
			{ phone: 'my-phone', stream: 'screen' },
			{ phone: 'my-phone', stream: 'screen-audio' },
		]))
	test('each runs alone, so toggling one never restarts the cameras or the other', () =>
		expect(['screen', 'screen-audio', 'mic', 'back', 'tele'].map(groupOf)).toEqual([
			'screen',
			'screen-audio',
			'mic',
			'camera',
			'camera',
		]))
	test('the screen muxes as video, its audio as audio', () => {
		expect(SERVER.pid('screen')).toBe(SERVER.pid('back'))
		expect(SERVER.pid('screen-audio')).toBe(SERVER.pid('mic'))
	})
	test('a pipe of the screen carries what it plays; a camera, the mic', () => {
		expect(soundOf(parseFeed('my-phone:screen'))).toBe('screen-audio')
		expect(soundOf(parseFeed('my-phone:tele'))).toBe('mic')
	})
	test('a sound has no sound of its own', () => {
		expect(soundOf(parseFeed('my-phone:screen-audio'))).toBeUndefined()
		expect(soundOf(parseFeed('my-phone:mic'))).toBeUndefined()
	})
	test('the table names each stream once: completion, the refusal and the audio names follow it', () => {
		expect(STREAM_NAMES).toEqual(['back', 'front', 'mic', 'screen', 'screen-audio'])
		expect(() => parseFeed('my-phone:Bad')).toThrow(`being ${STREAM_NAMES.join(', ')} or another`)
		expect(STREAM_NAMES.filter((stream) => isAudioName(`my-phone ${stream}`))).toEqual(['mic', 'screen-audio'])
		expect(BASIC_STREAMS).toEqual(['back', 'front', 'mic'])
	})
	test('the screen reports what it chose like a camera; its audio does not', () => {
		expect(SERVER.chosen('screen 880x1920 60fps 4Mbps rates=60,30,20,15,12,10,6,5,4,3,2,1')).toEqual({
			stream: 'screen',
			width: 880,
			height: 1920,
			fps: 60,
			rates: [60, 30, 20, 15, 12, 10, 6, 5, 4, 3, 2, 1],
			sizes: [{ long: 1920, short: 880 }],
		})
		expect(SERVER.chosen('screen-audio 48000Hz 128kbps')).toBeUndefined()
	})
	test('the screen says its display went off or on; nothing else reads as that', () => {
		expect(displayOf('screen display off')).toEqual({ stream: 'screen', off: true })
		expect(displayOf('screen display on')).toEqual({ stream: 'screen', off: false })
		expect(displayOf('screen 880x1920 60fps 4Mbps')).toBeUndefined()
	})
	test('its audio stays out of the OBS grid; the screen is in it', () => {
		expect(isAudioName('my-phone screen-audio')).toBe(true)
		expect(isAudioName('my-phone mic')).toBe(true)
		expect(isAudioName('my-phone screen')).toBe(false)
	})
})

describe('orientation', () => {
	test('words name the pinned turns', () => {
		expect(parseOrient('landscape')).toBe('90')
		expect(parseOrient('portrait')).toBe('0')
		expect(parseOrient('follow')).toBe('follow')
	})
	test('anything else is refused, naming the choices', () => expect(() => parseOrient('sideways')).toThrow('landscape'))
	test('r cycles back round to auto', () => expect(nextOrient('270')).toBe('auto'))
})

describe('menuKeys', () => {
	test('one chunk, several keys, in order', () =>
		expect(menuKeys('jj \u{1B}[Cx')).toEqual([{ row: 1 }, { row: 1 }, 'toggle', { column: 1 }]))
})

describe('menu', () => {
	const live = {
		feed: { phone: 'my-phone', stream: 'back' },
		on: true,
		state: 'live',
		chosen: { width: 1920, height: 1080, fps: 60 },
	} as const
	const failing = {
		feed: { phone: 'desk-phone', stream: 'mic' },
		on: true,
		state: 'retrying',
		error: 'phone asleep',
	} as const
	const tele = {
		feed: { phone: 'desk-phone', stream: 'tele' },
		on: true,
		state: 'failed',
		error: 'no tele camera on this phone',
	} as const
	const hot = { battery: 79, charging: false, temperatureC: 38.8, thermal: 'severe' } as const
	test('the menu is a phone × stream grid with health, and names the cursor feed', () =>
		expect(
			menuLines(
				['my-phone', 'desk-phone'],
				{ feeds: [live, failing, tele], phones: { 'my-phone': hot }, orient: { 'my-phone': '90' } },
				{ row: 1, column: 2 },
				false,
			),
		).toEqual([
			'  my-phone    ● back 1080p60   ○ front          ○ mic            ○ tele           ↻90      79% 38.8°C severe',
			'  desk-phone  ○ back           ○ front          ✕ mic            ⊘ tele           ↻auto',
			'',
			'  ←↑↓→ move · space toggle · r rotate · q quit · desk-phone mic: retrying: phone asleep',
			'  ⚠ my-phone: thermal severe: Android throttles the camera (fps drops) — cool it, plug it in, or turn a feed off',
		]))
})

describe('canStream', () => {
	test('one camera always streams', () => expect(canStream(PIXEL_4_XL, ['front'])).toBe(true))
	test('back + front need a concurrent combo', () => {
		expect(canStream(PIXEL_7_PRO, ['back', 'front'])).toBe(true)
		expect(canStream(PIXEL_4_XL, ['back', 'front'])).toBe(false)
	})
	test('a missing facing never streams', () =>
		expect(canStream({ ...PIXEL_7_PRO, cameras: PIXEL_7_PRO.cameras.slice(0, 1), concurrent: [] }, ['front'])).toBe(
			false,
		))
})

test('formatStatus', () =>
	expect(
		formatStatus([
			{ serial: 's1', model: 'Pixel_7_Pro', cameras: PIXEL_7_PRO },
			{ serial: 's2', model: 'Pixel_4_XL', cameras: PIXEL_4_XL },
			{ serial: 's3', model: '', error: 'offline' },
		]),
	).toBe(
		[
			'Pixel_7_Pro (s1): back 1×, ultrawide 0.54×, wide 1×, tele 4.83×, front 1× — back + front at once',
			'Pixel_4_XL (s2): back 1×, ultrawide 0.54×, wide 1×, tele 4.83×, front 1× — back or front, not both',
			's3 (s3): offline',
		].join('\n'),
	))

describe('complete', () => {
	const phones = ['my-phone', 'spare-phone']
	test('first word offers the commands', () =>
		expect(complete([''], phones)).toEqual([
			'up',
			'on',
			'off',
			'ls',
			'watch',
			'cat',
			'url',
			'snap',
			'orient',
			'set',
			'status',
			'config',
			'obs',
			'completions',
		]))
	test('config offers its switches and every up option', () => {
		const offered = complete(['config', '--'], phones)
		for (const flag of ['--schema', '--json', '--relay', '--scene']) expect(offered).toContain(flag)
	})
	test('set offers feeds, then settings', () => {
		expect(complete(['set', 'spare'], phones)).toContain('spare-phone:front')
		expect(complete(['set', 'spare-phone', ''], phones)).toContain('focus=')
	})
	test('up offers each phone and facing', () =>
		expect(complete(['up', 'spare'], phones)).toContain('spare-phone:front'))
	test('a camera already given is not offered again', () =>
		expect(complete(['up', 'my-phone:back', ''], phones)).not.toContain('my-phone:back'))
	test('a dash offers the command flags', () => expect(complete(['status', '-'], phones)).toEqual(['--json', '--help']))
	test('a value flag takes the next word', () => expect(complete(['up', '--fps', ''], phones)).toEqual([]))
	test('on offers mics too', () => expect(complete(['on', 'my'], phones)).toContain('my-phone:mic'))
	test('on offers screens and what they play', () => {
		expect(complete(['on', 'my'], phones)).toContain('my-phone:screen')
		expect(complete(['on', 'my'], phones)).toContain('my-phone:screen-audio')
	})
	test('orient offers phones, then orientations', () => {
		expect(complete(['orient', ''], phones)).toEqual(phones)
		expect(complete(['orient', 'my-phone', ''], phones)).toContain('landscape')
	})
	test('completions offers the shells', () => expect(complete(['completions', ''], phones)).toEqual(['zsh']))
})

describe('gridCells', () => {
	test('two cameras sit side by side', () =>
		expect(gridCells(2, 1920, 1080).map(({ positionX, positionY }) => [positionX, positionY])).toEqual([
			[0, 0],
			[960, 0],
		]))
	test('three cameras fill a 2×2 grid row by row', () =>
		expect(gridCells(3, 1920, 1080)[2]).toEqual({ boundsWidth: 960, boundsHeight: 540, positionX: 0, positionY: 540 }))
})

describe('fallbackStreams', () => {
	test('one stream too many falls back to what last went live', () => {
		expect(fallbackStreams(['tele', 'ultrawide', 'wide'], ['tele', 'ultrawide'])).toEqual(['tele', 'ultrawide'])
	})
	test('with nothing smaller that worked, drops the last stream', () => {
		expect(fallbackStreams(['tele', 'ultrawide', 'wide'], [])).toEqual(['tele', 'ultrawide'])
		expect(fallbackStreams(['front', 'wide'], ['tele'])).toEqual(['front'])
	})
	test('one refused stream leaves nothing', () => {
		expect(fallbackStreams(['wide'], ['wide'])).toEqual([])
	})
})

describe('staleJars', () => {
	const files = [
		'hwio-0000000a.jar',
		'hwio-0000000a-scrcpy.jar',
		'hwio-0000000b.jar',
		'hwio-0000000b-scrcpy.jar',
		'scrcpy-server.jar',
		'hwio-demo.jar',
	]
	test("keeps a running server's pair and anything not an hwio run jar", () => {
		expect(staleJars(files, ['0000000a'], [])).toEqual(['hwio-0000000b.jar', 'hwio-0000000b-scrcpy.jar'])
	})
	test('nothing running: every run jar is stale', () => {
		expect(staleJars(files, [], [])).toHaveLength(4)
	})
	test("a sibling runner's restart spares the camera runner's jars while its server is down", () => {
		// The camera server exited (nothing running holds 0a); the mic runner (0b) sweeps.
		expect(staleJars(files, [], ['0000000a', '0000000b'])).toEqual([])
		expect(staleJars(files, ['0000000b'], ['0000000a', '0000000b'])).toEqual([])
		expect(staleJars(files, [], ['0000000b'])).toEqual(['hwio-0000000a.jar', 'hwio-0000000a-scrcpy.jar'])
	})
})

describe('the encoder budget', () => {
	test('a screen starts after the cameras, which take the encoder first; nothing else waits', () => {
		expect(startsAfter('screen')).toBe('camera')
		for (const group of ['camera', 'mic', 'screen-audio'] satisfies Group[]) expect(startsAfter(group)).toBeUndefined()
	})
})
