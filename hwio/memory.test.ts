import { expect, test } from 'bun:test'
import { leaking, parseMemory } from './memory'

// A Pixel 4 XL's, read while it streamed two lenses.
const PIXEL_4_XL = `MemAvailable:    1258820 kB
SwapFree:        1483516 kB
VmRSS:\t  401912 kB
VmSwap:\t   27944 kB
`

test('reads what the phone has left and what its camera HAL holds', () => {
	expect(parseMemory(PIXEL_4_XL)).toEqual({ leftKb: 2_742_336, cameraKb: 429_856 })
	expect(parseMemory('MemAvailable:    1258820 kB\n')).toBeUndefined()
})

test('trips once the HAL has grown more than the phone has left', () => {
	expect(leaking(230_000, { leftKb: 2_000_000, cameraKb: 430_000 })).toBe(false)
	expect(leaking(230_000, { leftKb: 1_000_000, cameraKb: 1_300_000 })).toBe(true)
})
