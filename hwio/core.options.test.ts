import { describe, expect, test } from 'bun:test'
import * as R from 'remeda'
import { NO_BOUND, parseStreamOptions, UP_OPTIONS } from './core'

describe('parseStreamOptions', () => {
	const canvas = { width: 1920, height: 1080, fps: 60 }
	const defaults = R.mapValues(UP_OPTIONS, ({ default: value }) => value)
	const unsteered = { prefer: 'durable' as const, floors: {}, ceilings: {} }
	test('auto matches the canvas and leaves the bitrate to the phone', () =>
		expect(parseStreamOptions(defaults, canvas)).toEqual({
			width: 1920,
			height: 1080,
			fps: 60,
			bitrate: 0,
			orient: 'auto',
			relay: 'auto',
			codec: 'auto',
			dynamicRange: 'sdr',
			sync: 'aligned',
			steer: unsteered,
		}))
	test('max sends no bound at all, so each camera and encoder picks its own largest and fastest', () =>
		expect(parseStreamOptions({ ...defaults, size: 'max', fps: 'max', bitrate: 'max' }, canvas)).toMatchObject({
			width: NO_BOUND,
			height: NO_BOUND,
			fps: NO_BOUND,
			bitrate: NO_BOUND,
		}))
	test('explicit values convert', () =>
		expect(
			parseStreamOptions(
				{
					...defaults,
					size: '1280x720',
					fps: '30',
					bitrate: '2.5M',
					orient: 'landscape',
					relay: 'off',
					codec: 'hevc',
					'dynamic-range': 'hlg',
				},
				canvas,
			),
		).toEqual({
			width: 1280,
			height: 720,
			fps: 30,
			bitrate: 2_500_000,
			orient: '90',
			relay: 'off',
			codec: 'hevc',
			dynamicRange: 'hlg',
			sync: 'aligned',
			steer: unsteered,
		}))
	test('a leading zero is refused in size, fps and bitrate, as the patterns refuse it', () => {
		expect(() => parseStreamOptions({ ...defaults, fps: '030' }, canvas)).toThrow('bad --fps "030"')
		expect(() => parseStreamOptions({ ...defaults, size: '01280x720' }, canvas)).toThrow('bad --size "01280x720"')
		expect(() => parseStreamOptions({ ...defaults, fps: '030..60' }, canvas)).toThrow('bad --fps "030..60"')
		expect(() => parseStreamOptions({ ...defaults, size: '0x720..' }, canvas)).toThrow('bad --size "0x720.."')
	})
	test('an unknown dynamic range is refused, naming every one', () =>
		expect(() => parseStreamOptions({ ...defaults, 'dynamic-range': 'hdr' }, canvas)).toThrow(
			'bad --dynamic-range "hdr": expected sdr, auto, hlg, hdr10, hdr10+',
		))
	test('a bitrate of zero in any spelling is refused, naming auto as the repair', () => {
		for (const value of ['0', '00', '0M', '0.0k'])
			expect(() => parseStreamOptions({ ...defaults, bitrate: value }, canvas)).toThrow(`bad --bitrate "${value}"`)
		expect(() => parseStreamOptions({ ...defaults, bitrate: '00' }, canvas)).toThrow('auto')
	})
	test('the parser accepts exactly what each pattern accepts', () => {
		for (const name of ['size', 'fps', 'bitrate'] as const)
			for (const value of [
				'030',
				'01280x720',
				'08M',
				'0',
				'30',
				'1280x720',
				'auto',
				'max',
				'2.5M',
				'0x1',
				'x',
				'30..60',
				'30..',
				'1280x720..',
				'2M..',
				'0..',
				'..60',
				'30..',
				'auto..60',
				'30..60..90',
			]) {
				const parses = () => parseStreamOptions({ ...defaults, [name]: value }, canvas)
				if (UP_OPTIONS[name].pattern.test(value)) expect(parses).not.toThrow()
				else expect(parses).toThrow(`bad --${name} "${value}"`)
			}
	})
	test('a range asks auto held within it', () => {
		expect(parseStreamOptions({ ...defaults, fps: '90..', size: '2560x1440..' }, canvas)).toMatchObject({
			fps: 90,
			width: 2560,
			height: 1440,
			steer: { floors: { fps: 90, long: 2560, short: 1440 } },
		})
		expect(parseStreamOptions({ ...defaults, size: '640x360..1280x720', fps: '15..30' }, canvas)).toMatchObject({
			fps: 30,
			width: 1280,
			height: 720,
		})
	})
	test('a floor above the value it floors is refused, naming both', () =>
		expect(() => parseStreamOptions({ ...defaults, fps: '60..30' }, canvas)).toThrow(
			'bad --fps "60..30": its floor 60 is above its ceiling 30',
		))
	test('bad size is refused', () =>
		expect(() => parseStreamOptions({ ...defaults, size: '720p' }, canvas)).toThrow('--size'))
	test('bad bitrate is refused', () =>
		expect(() => parseStreamOptions({ ...defaults, bitrate: 'fast' }, canvas)).toThrow('--bitrate'))
	test('bad relay is refused', () =>
		expect(() => parseStreamOptions({ ...defaults, relay: 'gpu' }, canvas)).toThrow('--relay'))
	test('a sync that is neither aligned nor fastest is refused, naming both', () =>
		expect(() => parseStreamOptions({ ...defaults, sync: 'tight' }, canvas)).toThrow('aligned or fastest'))
	test('fastest is taken as is', () =>
		expect(parseStreamOptions({ ...defaults, sync: 'fastest' }, canvas).sync).toBe('fastest'))
	test('bad orientation is refused', () =>
		expect(() => parseStreamOptions({ ...defaults, orient: 'up' }, canvas)).toThrow('orientation'))
})
