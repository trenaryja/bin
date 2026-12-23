import { expect, test } from 'bun:test'
import { formatLog } from './log'

const time = new Date('2026-12-17T01:30:00.000Z')

test('text names what a line is about, and marks warnings', () => {
	expect(formatLog('text', 'thermal severe', { level: 'warning', phone: 'pixel-5a' }, time)).toBe(
		'[pixel-5a] ⚠ thermal severe',
	)
	expect(formatLog('text', 'mic 48000Hz', { phone: 'pixel-5a', stream: 'mic' }, time)).toBe(
		'[pixel-5a mic] mic 48000Hz',
	)
	expect(formatLog('text', 'Streaming', {}, time)).toBe('Streaming')
})

test('json lines carry VictoriaLogs field names', () =>
	expect(JSON.parse(formatLog('json', 'stalled', { phone: 'pixel-7-pro' }, time))).toEqual({
		_time: '2026-12-17T01:30:00.000Z',
		_msg: 'stalled',
		level: 'info',
		app: 'cams',
		phone: 'pixel-7-pro',
	}))
