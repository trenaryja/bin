import { describe, expect, test } from 'bun:test'

import { recentBytes } from './hub'

describe('recentBytes', () => {
	test('counts only the frames within the window, so the backlog allowed follows the feed’s bitrate', () => {
		const add = recentBytes(1000)
		expect(add(0, 100)).toBe(100)
		expect(add(500, 50)).toBe(150)
		expect(add(1000, 10)).toBe(60)
		expect(add(3000, 7)).toBe(7)
	})
})
