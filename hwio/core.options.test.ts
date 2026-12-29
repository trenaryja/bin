import { describe, expect, test } from 'bun:test'
import * as R from 'remeda'
import { NO_BOUND, parseStreamOptions, UP_OPTIONS } from './core'

describe('parseStreamOptions', () => {
	const auto = { width: 1920, height: 1080, fps: 60 }
	const defaults = R.mapValues(UP_OPTIONS, ({ default: value }) => value)
	const unsteered = { prefer: 'durable' as const, floors: {}, ceilings: {} }
	test('auto asks for the size and rate given and leaves the bitrate to the phone', () =>
		expect(parseStreamOptions(defaults, auto)).toEqual({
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
		expect(parseStreamOptions({ ...defaults, size: 'max', fps: 'max', bitrate: 'max' }, auto)).toMatchObject({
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
				auto,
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
		expect(() => parseStreamOptions({ ...defaults, fps: '030' }, auto)).toThrow('bad --fps "030"')
		expect(() => parseStreamOptions({ ...defaults, size: '01280x720' }, auto)).toThrow('bad --size "01280x720"')
		expect(() => parseStreamOptions({ ...defaults, fps: '030..60' }, auto)).toThrow('bad --fps "030..60"')
		expect(() => parseStreamOptions({ ...defaults, size: '0x720..' }, auto)).toThrow('bad --size "0x720.."')
	})
	test('an unknown dynamic range is refused, naming every one', () =>
		expect(() => parseStreamOptions({ ...defaults, 'dynamic-range': 'hdr' }, auto)).toThrow(
			'bad --dynamic-range "hdr": expected sdr, auto, hlg, hdr10, hdr10+',
		))
	test('a bitrate of zero in any spelling is refused, naming auto as the repair', () => {
		for (const value of ['0', '00', '0M', '0.0k'])
			expect(() => parseStreamOptions({ ...defaults, bitrate: value }, auto)).toThrow(`bad --bitrate "${value}"`)
		expect(() => parseStreamOptions({ ...defaults, bitrate: '00' }, auto)).toThrow('auto')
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
				const parses = () => parseStreamOptions({ ...defaults, [name]: value }, auto)
				if (UP_OPTIONS[name].pattern.test(value)) expect(parses).not.toThrow()
				else expect(parses).toThrow(`bad --${name} "${value}"`)
			}
	})
	test('a range asks auto held within it', () => {
		expect(parseStreamOptions({ ...defaults, fps: '90..', size: '2560x1440..' }, auto)).toMatchObject({
			fps: 90,
			width: 2560,
			height: 1440,
			steer: { floors: { fps: 90, long: 2560, short: 1440 } },
		})
		expect(parseStreamOptions({ ...defaults, size: '640x360..1280x720', fps: '15..30' }, auto)).toMatchObject({
			fps: 30,
			width: 1280,
			height: 720,
		})
	})
	test('a floor above the value it floors is refused, naming both', () =>
		expect(() => parseStreamOptions({ ...defaults, fps: '60..30' }, auto)).toThrow(
			'bad --fps "60..30": its floor 60 is above its ceiling 30',
		))
	test('bad size is refused', () =>
		expect(() => parseStreamOptions({ ...defaults, size: '720p' }, auto)).toThrow('--size'))
	test('bad bitrate is refused', () =>
		expect(() => parseStreamOptions({ ...defaults, bitrate: 'fast' }, auto)).toThrow('--bitrate'))
	test('bad relay is refused', () =>
		expect(() => parseStreamOptions({ ...defaults, relay: 'gpu' }, auto)).toThrow('--relay'))
	test('a sync that is neither aligned nor fastest is refused, naming both', () =>
		expect(() => parseStreamOptions({ ...defaults, sync: 'tight' }, auto)).toThrow('aligned or fastest'))
	test('fastest is taken as is', () =>
		expect(parseStreamOptions({ ...defaults, sync: 'fastest' }, auto).sync).toBe('fastest'))
	test('bad orientation is refused', () =>
		expect(() => parseStreamOptions({ ...defaults, orient: 'up' }, auto)).toThrow('orientation'))
})
