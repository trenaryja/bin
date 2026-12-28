import { expect, test } from 'bun:test'
import { formatLog } from './log'

const time = new Date('2026-12-17T01:30:00.000Z')

test('text names what a line is about, and marks warnings', () => {
	expect(formatLog('text', 'thermal severe', { level: 'warning', phone: 'my-phone' }, time)).toBe(
		'[my-phone] ⚠ thermal severe',
	)
	expect(formatLog('text', 'mic 48000Hz', { phone: 'my-phone', stream: 'mic' }, time)).toBe(
		'[my-phone mic] mic 48000Hz',
	)
	expect(formatLog('text', 'Streaming', {}, time)).toBe('Streaming')
})

test('json lines carry VictoriaLogs field names', () =>
	expect(JSON.parse(formatLog('json', 'stalled', { phone: 'spare-phone' }, time))).toEqual({
		_time: '2026-12-17T01:30:00.000Z',
		_msg: 'stalled',
		level: 'info',
		app: 'hwio',
		phone: 'spare-phone',
	}))
