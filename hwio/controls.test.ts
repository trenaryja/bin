import { describe, expect, test } from 'bun:test'
import { controlMemory, parseSettings, refusedSetting, setLine } from './controls'

const wire = (...words: string[]) => parseSettings(words).map(({ key, wire: value }) => `${key}=${value}`)

describe('parseSettings', () => {
	test('reads each form people type into what the phone reads', () => {
		expect(wire('zoom=2x', 'zoom=0.6×', 'ev=+1', 'iso=800')).toEqual(['zoom=2', 'zoom=0.6', 'ev=1', 'iso=800'])
		expect(wire('shutter=1/50', 'shutter=10ms', 'shutter=0.004s')).toEqual([
			'shutter=0.02',
			'shutter=0.01',
			'shutter=0.004',
		])
		expect(wire('focus=50cm', 'focus=2m', 'focus=inf', 'focus=3d', 'focus=lock')).toEqual([
			'focus=2',
			'focus=0.5',
			'focus=0',
			'focus=3',
			'focus=lock',
		])
		expect(wire('wb=5600K', 'wb=daylight', 'point=0.5,0.25', 'point=0.5,0.5,0.1')).toEqual([
			'wb=5600',
			'wb=daylight',
			'point=0.5,0.25',
			'point=0.5,0.5,0.1',
		])
	})
	test('refuses with what a setting takes', () => {
		expect(() => parseSettings(['bokeh=2'])).toThrow('no setting "bokeh" — settings: zoom, ev')
		expect(() => parseSettings(['blur=2'])).toThrow('blur takes on, off')
		expect(() => parseSettings(['torch=1.5'])).toThrow('torch takes on, off, or a brightness')
		expect(() => parseSettings(['stabilize=max'])).toThrow('stabilize takes off, on, preview')
		expect(() => parseSettings(['zoom'])).toThrow('zoom needs a value')
		expect(() => parseSettings(['zoom=0'])).toThrow('zoom=0: zoom takes a ratio')
		expect(() => parseSettings(['focus=2ft'])).toThrow('focus takes auto, lock, or a distance')
		expect(() => parseSettings(['point=1.5,0'])).toThrow('point takes auto, or x,y')
		expect(() => parseSettings(['torch=bright'])).toThrow('torch takes on, off')
	})
})

describe('controlMemory', () => {
	test('replays each feed’s settings oldest first, forgetting what was reset', () => {
		const memory = controlMemory()
		expect(memory.ask('5a', 'wide', parseSettings(['zoom=2x', 'focus=2m']), 1500)).toBe(
			'set wide 1500 0,1 zoom=2 focus=0.5',
		)
		memory.ask('5a', 'ultrawide', parseSettings(['zoom=0.6x']), 0)
		memory.ask('5a', 'wide', parseSettings(['focus=auto']), 0)
		memory.ask('7', 'tele', parseSettings(['torch=on']), 0)
		expect(memory.replay('5a', ['wide', 'ultrawide'])).toEqual([
			'set wide 0 0,1 zoom=2',
			'set ultrawide 0 0,1 zoom=0.6',
		])
		expect(memory.of('5a', 'wide')).toEqual({ zoom: '2x' })
	})
	test('a line carries its ease samples', () =>
		expect(setLine('wide', parseSettings(['ev=-1']), 250.4, [0, 0.8, 1])).toBe('set wide 250 0,0.8,1 ev=-1'))
	test('forgets what the camera refused, unless asked again since', () => {
		const memory = controlMemory()
		memory.ask('7', 'ultrawide', parseSettings(['flicker=60', 'noise=hq']), 0)
		memory.ask('7', 'tele', parseSettings(['flicker=50']), 0)
		const refusal = refusedSetting('ignored flicker=60: camera 0 has no 60 Hz anti-banding')
		expect(refusal).toEqual({ key: 'flicker', wire: '60' })
		if (refusal) memory.forget('7', ['ultrawide', 'tele'], refusal)
		expect(memory.of('7', 'ultrawide')).toEqual({ noise: 'hq' })
		expect(memory.of('7', 'tele')).toEqual({ flicker: '50' })
		expect(refusedSetting('ignored "set wide": bad line')).toBeUndefined()
	})
})

describe('raw request keys', () => {
	test('pass through by name, vendor keys too', () =>
		expect(wire('android.hotPixel.mode=0', 'com.google.foo.bar=1,2')).toEqual([
			'android.hotPixel.mode=0',
			'com.google.foo.bar=1,2',
		]))
	test('carry rectangles, sizes and metering regions as typed', () =>
		expect(
			wire('android.scaler.cropRegion=0,0,100,100', 'android.x.size=1920x1080', 'android.control.aeRegions=0,0,9,9,1'),
		).toEqual([
			'android.scaler.cropRegion=0,0,100,100',
			'android.x.size=1920x1080',
			'android.control.aeRegions=0,0,9,9,1',
		]))
	test('refuse values that would break the line', () =>
		expect(() => parseSettings(['android.edge.mode=a b'])).toThrow('takes a number'))
	test('default forgets the key', () => {
		const memory = controlMemory()
		memory.ask('5a', 'wide', parseSettings(['android.hotPixel.mode=0']), 0)
		memory.ask('5a', 'wide', parseSettings(['android.hotPixel.mode=default']), 0)
		expect(memory.replay('5a', ['wide'])).toEqual([])
	})
	test('refusals name dotted keys', () =>
		expect(refusedSetting('ignored android.edge.mode=9: camera 0 …')).toEqual({ key: 'android.edge.mode', wire: '9' }))
})

describe('default and clamps', () => {
	test('every named control takes =default: its reset, or nothing sent when it has none', () => {
		expect(wire('ev=default', 'torch=default', 'zoom=default')).toEqual(['ev=0', 'torch=off', 'zoom=default'])
		expect(setLine('wide', parseSettings(['zoom=default']), 0)).toBe('')
		expect(setLine('wide', parseSettings(['zoom=default', 'ev=default']), 0)).toBe('set wide 0 0,1 ev=0')
	})
	test('default forgets the remembered value', () => {
		const memory = controlMemory()
		memory.ask('5a', 'wide', parseSettings(['ev=1', 'zoom=2x']), 0)
		memory.ask('5a', 'wide', parseSettings(['ev=default', 'zoom=default']), 0)
		expect(memory.of('5a', 'wide')).toEqual({})
	})
	test('remembers what the camera clamped to, not what was typed', () => {
		const memory = controlMemory()
		memory.ask('5a', 'wide', parseSettings(['ev=270.9371383361489']), 0)
		const clamp = refusedSetting('camera 0 ev reaches -3-3 stops; 270.9 clamped to 3')
		expect(clamp).toEqual({ key: 'ev', wire: '270.9', kept: '3' })
		if (clamp) memory.forget('5a', ['wide'], clamp)
		expect(memory.of('5a', 'wide')).toEqual({ ev: '3' })
		expect(memory.replay('5a', ['wide'])).toEqual(['set wide 0 0,1 ev=3'])
	})
})
