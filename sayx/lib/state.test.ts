import { describe, expect, test } from 'bun:test'
import * as R from 'remeda'

import { DEFAULT_CONFIG } from './config.ts'
import { type Action, type AppState, createInitialState, reduce, VISIBLE_ROWS } from './state.ts'
import type { SayxConfig } from './types.ts'

const testConfig: SayxConfig = {
	defaultLanguage: 'en',
	defaultRate: 175,
	defaultVisualization: 'waves',
	highlightDelay: 400,
	rateMin: 50,
	rateMax: 500,
	rateStep: 25,
	rateBigStep: 100,
	deterministicPhrases: ['Phrase one.', 'Phrase two.', 'Phrase three.'],
	keybindings: DEFAULT_CONFIG.keybindings,
	voices: {
		Albert: { bio: 'Classic voice', tags: ['classic', 'robotic'] },
		Samantha: { bio: 'Default voice', tags: ['natural', 'female'] },
	},
	favorites: [],
}

const configWithFavorites: SayxConfig = {
	...testConfig,
	favorites: [
		{ voice: 'Samantha', rate: 200 },
		{ voice: 'Albert', rate: 150 },
	],
}

const state = (overrides: Partial<AppState> = {}) => ({ ...createInitialState(testConfig), ...overrides })
const apply = (initial: AppState, ...actions: Action[]) => R.reduce(actions, reduce, initial)

describe('createInitialState', () => {
	test('starts on voices tab, clean, with config rate and first phrase when no favorites', () => {
		const next = createInitialState(testConfig)
		expect(next.activeTab).toBe('voices')
		expect(next.focusArea).toBe('list')
		expect(next.activeTags).toEqual(['lang/en'])
		expect(next.rate).toBe(175)
		expect(next.currentText).toBe('Phrase one.')
		expect(next.dirty).toBe(false)
	})

	test('starts on favorites tab when favorites exist', () => {
		const next = createInitialState(configWithFavorites)
		expect(next.activeTab).toBe('favorites')
	})
})

describe('tab navigation', () => {
	test('TAB_NEXT cycles voices → favorites → settings → voices', () => {
		let next = state({ activeTab: 'voices' })
		next = reduce(next, { type: 'TAB_NEXT' })
		expect(next.activeTab).toBe('favorites')
		next = reduce(next, { type: 'TAB_NEXT' })
		expect(next.activeTab).toBe('settings')
		next = reduce(next, { type: 'TAB_NEXT' })
		expect(next.activeTab).toBe('voices')
	})

	test('TAB_PREV cycles backwards', () => {
		let next = state({ activeTab: 'voices' })
		next = reduce(next, { type: 'TAB_PREV' })
		expect(next.activeTab).toBe('settings')
		next = reduce(next, { type: 'TAB_PREV' })
		expect(next.activeTab).toBe('favorites')
	})

	test('SWITCH_TAB sets specific tab', () => {
		const next = reduce(state(), { type: 'SWITCH_TAB', tab: 'settings' })
		expect(next.activeTab).toBe('settings')
	})
})

describe('focus management', () => {
	test('FOCUS sets focus area', () => {
		const next = reduce(state(), { type: 'FOCUS', area: 'search' })
		expect(next.focusArea).toBe('search')
	})

	test('NAVIGATE_UP from cursor 0 on voices tab moves focus to tags', () => {
		const next = reduce(state({ voiceCursor: 0 }), { type: 'NAVIGATE_UP' })
		expect(next.focusArea).toBe('tags')
		expect(next.voiceCursor).toBe(0)
	})

	test('NAVIGATE_UP from cursor > 0 decrements cursor', () => {
		const next = reduce(state({ voiceCursor: 5 }), { type: 'NAVIGATE_UP' })
		expect(next.voiceCursor).toBe(4)
		expect(next.focusArea).toBe('list')
	})

	test('NAVIGATE_UP on favorites tab decrements favCursor', () => {
		const next = reduce(
			state({
				activeTab: 'favorites',
				favCursor: 2,
				favorites: [
					{ voice: 'A', rate: 100 },
					{ voice: 'B', rate: 100 },
					{ voice: 'C', rate: 100 },
				],
			}),
			{ type: 'NAVIGATE_UP' },
		)
		expect(next.favCursor).toBe(1)
	})

	test('NAVIGATE_UP on favorites at 0 clamps to 0', () => {
		const next = reduce(state({ activeTab: 'favorites', favCursor: 0, favorites: [{ voice: 'A', rate: 100 }] }), {
			type: 'NAVIGATE_UP',
		})
		expect(next.favCursor).toBe(0)
	})

	test('NAVIGATE_DOWN increments voice cursor', () => {
		const next = reduce(state({ voiceCursor: 3 }), { type: 'NAVIGATE_DOWN', voiceCount: 10 })
		expect(next.voiceCursor).toBe(4)
	})

	test('NAVIGATE_DOWN scrolls viewport when cursor passes bottom', () => {
		const next = reduce(state({ voiceCursor: 17, scrollOffset: 0 }), { type: 'NAVIGATE_DOWN', voiceCount: 30 })
		expect(next.voiceCursor).toBe(18)
		expect(next.scrollOffset).toBe(1)
	})

	test('NAVIGATE_UP scrolls viewport when cursor passes top', () => {
		const next = reduce(state({ voiceCursor: 5, scrollOffset: 5 }), { type: 'NAVIGATE_UP' })
		expect(next.voiceCursor).toBe(4)
		expect(next.scrollOffset).toBe(4)
	})

	test('NAVIGATE_DOWN clamps to last voice', () => {
		const next = reduce(state({ voiceCursor: 9 }), { type: 'NAVIGATE_DOWN', voiceCount: 10 })
		expect(next.voiceCursor).toBe(9)
	})

	test('NAVIGATE_DOWN with empty voice list is a no-op', () => {
		const next = state({ voiceCursor: 0 })
		expect(reduce(next, { type: 'NAVIGATE_DOWN', voiceCount: 0 })).toEqual(next)
	})

	test('NAVIGATE_DOWN on settings tab is a no-op', () => {
		const next = state({ activeTab: 'settings', voiceCursor: 0 })
		expect(reduce(next, { type: 'NAVIGATE_DOWN', voiceCount: 10 })).toEqual(next)
	})
})

describe('search and filters', () => {
	test('SET_SEARCH updates query and resets cursor', () => {
		const next = reduce(state({ voiceCursor: 5, scrollOffset: 3 }), { type: 'SET_SEARCH', query: 'fred' })
		expect(next.searchQuery).toBe('fred')
		expect(next.voiceCursor).toBe(0)
		expect(next.scrollOffset).toBe(0)
	})

	test('SET_TAGS updates tags and resets cursor', () => {
		const next = reduce(state({ voiceCursor: 5 }), { type: 'SET_TAGS', tags: ['classic', 'robotic'] })
		expect(next.activeTags).toEqual(['classic', 'robotic'])
		expect(next.voiceCursor).toBe(0)
	})
})

describe('rate adjustment', () => {
	test.each([
		['increases', 175, 25, 200],
		['clamps to max', 490, 25, 500],
		['clamps to min', 60, -25, 50],
	] as const)('ADJUST_RATE %s', (_, rate, delta, expected) => {
		expect(reduce(state({ rate }), { type: 'ADJUST_RATE', delta, min: 50, max: 500 }).rate).toBe(expected)
	})
})

describe('playback', () => {
	test('PLAY_TEXT sets playing state and increments playCount', () => {
		const next = reduce(state(), { type: 'PLAY_TEXT', text: 'Hello world', voice: 'Samantha' })
		expect(next.playing).toBe(true)
		expect(next.playingVoice).toBe('Samantha')
		expect(next.currentText).toBe('Hello world')
		expect(next.playCount).toBe(1)
	})

	test('PLAY_TEXT increments playCount on each call', () => {
		const next = apply(
			state(),
			{ type: 'PLAY_TEXT', text: 'Hello', voice: 'A' },
			{ type: 'PLAY_TEXT', text: 'Hello', voice: 'A' },
			{ type: 'PLAY_TEXT', text: 'Hello', voice: 'A' },
		)
		expect(next.playCount).toBe(3)
	})

	test.each(['STOP', 'PLAYBACK_ENDED'] as const)('%next clears playing state', (type) => {
		const next = reduce(state({ playing: true, playingVoice: 'Albert' }), { type })
		expect(next.playing).toBe(false)
		expect(next.playingVoice).toBe('')
	})

	test('PICK_QUOTE sets text source and starts playing', () => {
		const next = reduce(state(), { type: 'PICK_QUOTE', voice: 'Samantha' })
		expect(next.textSource).toBe('quote')
		expect(next.playing).toBe(true)
		expect(next.playingVoice).toBe('Samantha')
		expect(next.currentText.length).toBeGreaterThan(0)
	})
})

describe('deterministic cycling', () => {
	test('CYCLE_DETERMINISTIC advances to next phrase', () => {
		const next = reduce(state({ textSource: 'deterministic', detIndex: 0 }), {
			type: 'CYCLE_DETERMINISTIC',
			phrases: testConfig.deterministicPhrases,
		})
		expect(next.detIndex).toBe(1)
		expect(next.currentText).toBe('Phrase two.')
	})

	test('CYCLE_DETERMINISTIC wraps around', () => {
		const next = reduce(state({ textSource: 'deterministic', detIndex: 2 }), {
			type: 'CYCLE_DETERMINISTIC',
			phrases: testConfig.deterministicPhrases,
		})
		expect(next.detIndex).toBe(3)
		expect(next.currentText).toBe('Phrase one.')
	})

	test('CYCLE_DETERMINISTIC resets index when switching from another source', () => {
		const next = reduce(state({ textSource: 'wikipedia', detIndex: 5 }), {
			type: 'CYCLE_DETERMINISTIC',
			phrases: testConfig.deterministicPhrases,
		})
		expect(next.detIndex).toBe(0)
		expect(next.textSource).toBe('deterministic')
		expect(next.currentText).toBe('Phrase one.')
	})
})

describe('favorites', () => {
	test('TOGGLE_FAVORITE adds a new favorite', () => {
		const next = reduce(state({ rate: 200 }), { type: 'TOGGLE_FAVORITE', voiceName: 'Albert' })
		expect(next.favorites).toHaveLength(1)
		expect(next.favorites[0]).toEqual({ voice: 'Albert', rate: 200 })
		expect(next.dirty).toBe(true)
		expect(next.statusMsg).toContain('Added Albert')
	})

	test('TOGGLE_FAVORITE removes existing favorite', () => {
		const next = reduce(state({ favorites: [{ voice: 'Albert', rate: 200 }] }), {
			type: 'TOGGLE_FAVORITE',
			voiceName: 'Albert',
		})
		expect(next.favorites).toHaveLength(0)
		expect(next.dirty).toBe(true)
		expect(next.statusMsg).toContain('Removed Albert')
	})

	test('REMOVE_FAVORITE removes by index', () => {
		const next = reduce(
			state({
				favorites: [
					{ voice: 'A', rate: 100 },
					{ voice: 'B', rate: 200 },
					{ voice: 'C', rate: 300 },
				],
			}),
			{ type: 'REMOVE_FAVORITE', index: 1 },
		)
		expect(next.favorites).toEqual([
			{ voice: 'A', rate: 100 },
			{ voice: 'C', rate: 300 },
		])
		expect(next.dirty).toBe(true)
	})

	test('REMOVE_FAVORITE clamps favCursor', () => {
		const next = reduce(
			state({
				favorites: [
					{ voice: 'A', rate: 100 },
					{ voice: 'B', rate: 200 },
				],
				favCursor: 1,
			}),
			{ type: 'REMOVE_FAVORITE', index: 1 },
		)
		expect(next.favCursor).toBe(0)
	})

	test('REMOVE_FAVORITE on last item sets cursor to 0', () => {
		const next = reduce(state({ favorites: [{ voice: 'A', rate: 100 }], favCursor: 0 }), {
			type: 'REMOVE_FAVORITE',
			index: 0,
		})
		expect(next.favorites).toHaveLength(0)
		expect(next.favCursor).toBe(0)
	})
})

describe('save and dirty state', () => {
	test('SAVE_DONE clears dirty flag', () => {
		const next = reduce(state({ dirty: true }), { type: 'SAVE_DONE', configPath: '/tmp/config.json' })
		expect(next.dirty).toBe(false)
		expect(next.statusMsg).toContain('/tmp/config.json')
	})

	test('SAVE_FAILED keeps dirty flag', () => {
		const next = reduce(state({ dirty: true }), { type: 'SAVE_FAILED' })
		expect(next.dirty).toBe(true)
		expect(next.statusMsg).toBe('Failed to save config')
	})
})

describe('overlays', () => {
	test('OPEN_CUSTOM_TEXT sets overlay and pre-fills input', () => {
		const next = reduce(state({ customText: 'hello' }), { type: 'OPEN_CUSTOM_TEXT' })
		expect(next.overlay).toBe('custom-text')
		expect(next.customInput).toBe('hello')
	})

	test('DISMISS_OVERLAY clears overlay', () => {
		const next = reduce(state({ overlay: 'custom-text' }), { type: 'DISMISS_OVERLAY' })
		expect(next.overlay).toBeNull()
	})

	test('SUBMIT_CUSTOM_TEXT sets text source and closes overlay', () => {
		const next = reduce(state({ overlay: 'custom-text' }), { type: 'SUBMIT_CUSTOM_TEXT', text: 'custom words' })
		expect(next.overlay).toBeNull()
		expect(next.textSource).toBe('custom')
		expect(next.currentText).toBe('custom words')
		expect(next.customText).toBe('custom words')
	})
})

describe('status messages', () => {
	test('STATUS sets message', () => {
		const next = reduce(state(), { type: 'STATUS', msg: 'hello' })
		expect(next.statusMsg).toBe('hello')
	})

	test('CLEAR_STATUS clears message', () => {
		const next = reduce(state({ statusMsg: 'hello' }), { type: 'CLEAR_STATUS' })
		expect(next.statusMsg).toBe('')
	})
})

describe('cursor clamping', () => {
	test('CLAMP_CURSORS clamps voice cursor to voice count', () => {
		const next = reduce(state({ voiceCursor: 50 }), { type: 'CLAMP_CURSORS', voiceCount: 10, favCount: 5 })
		expect(next.voiceCursor).toBe(9)
	})

	test('CLAMP_CURSORS clamps fav cursor to fav count', () => {
		const next = reduce(state({ favCursor: 5 }), { type: 'CLAMP_CURSORS', voiceCount: 10, favCount: 3 })
		expect(next.favCursor).toBe(2)
	})

	test('CLAMP_CURSORS adjusts scroll offset when cursor is above viewport', () => {
		const next = reduce(state({ voiceCursor: 2, scrollOffset: 5 }), {
			type: 'CLAMP_CURSORS',
			voiceCount: 10,
			favCount: 0,
		})
		expect(next.scrollOffset).toBe(2)
	})

	test('CLAMP_CURSORS adjusts scroll offset when cursor is below viewport', () => {
		const next = reduce(state({ voiceCursor: 25, scrollOffset: 0 }), {
			type: 'CLAMP_CURSORS',
			voiceCount: 30,
			favCount: 0,
		})
		expect(next.scrollOffset).toBe(25 - VISIBLE_ROWS + 1)
	})

	test('CLAMP_CURSORS handles empty voice list', () => {
		const next = reduce(state({ voiceCursor: 5 }), { type: 'CLAMP_CURSORS', voiceCount: 0, favCount: 0 })
		expect(next.voiceCursor).toBe(0)
	})
})

describe('multi-step workflows', () => {
	test('search → navigate → play flow', () => {
		const next = apply(
			state(),
			{ type: 'FOCUS', area: 'search' },
			{ type: 'SET_SEARCH', query: 'fred' },
			{ type: 'FOCUS', area: 'list' },
			{ type: 'PLAY_TEXT', text: 'Hello', voice: 'Fred' },
		)
		expect(next.searchQuery).toBe('fred')
		expect(next.focusArea).toBe('list')
		expect(next.playing).toBe(true)
		expect(next.playingVoice).toBe('Fred')
	})

	test('favorite → save → change rate → favorite again at new rate', () => {
		const next = apply(
			state(),
			{ type: 'TOGGLE_FAVORITE', voiceName: 'Albert' },
			{ type: 'SAVE_DONE', configPath: '/tmp/x' },
			{ type: 'ADJUST_RATE', delta: 100, min: 50, max: 500 },
			{ type: 'TOGGLE_FAVORITE', voiceName: 'Samantha' },
		)
		expect(next.favorites).toHaveLength(2)
		expect(next.favorites[0]?.rate).toBe(175)
		expect(next.favorites[1]?.rate).toBe(275)
		expect(next.dirty).toBe(true)
	})
})
