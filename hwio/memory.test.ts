import { expect, test } from 'bun:test'
import { leaking } from './memory'

test('trips once the HAL has grown more than the phone has left', () => {
	expect(leaking(230_000, { leftKb: 2_000_000, cameraKb: 430_000 })).toBe(false)
	expect(leaking(230_000, { leftKb: 1_000_000, cameraKb: 1_300_000 })).toBe(true)
})
