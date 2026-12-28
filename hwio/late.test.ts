import { expect, test } from 'bun:test'
import { LATE_MS, lateness } from './late'

test('a feed is late once its frames queue past its quickest, and told again only once that queue could drain', () => {
	const late = lateness({ floorMs: 30_000 })
	expect(late.heard('a', 300, 0)).toBe(false)
	expect(late.heard('a', 300 + LATE_MS, 100)).toBe(false)
	expect(late.heard('a', 300 + 1000, 200)).toBe(true)
	expect(late.congested('a', 200, 10_000)).toBe(true)
	expect(late.heard('a', 300 + 2000, 1000)).toBe(false)
	expect(late.heard('a', 300 + 2000, 1200)).toBe(true)
	expect(late.congested('b', 200, 10_000)).toBe(false)
})

test("a feed's floor rises once its quickest frame ages out, so drift isn't read as queueing", () => {
	const late = lateness({ floorMs: 1000 })
	late.heard('a', 100, 0)
	late.heard('a', 600, 500)
	expect(late.heard('a', 700, 1500)).toBe(false)
})

test('a restart starts the floor over', () => {
	const late = lateness()
	late.heard('a', 100, 0)
	late.forget('a')
	expect(late.heard('a', 5000, 10)).toBe(false)
})
