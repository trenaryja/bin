import type { Key } from 'ink'

import * as R from 'remeda'

import type { KeyAction, KeybindingMap } from './types.ts'

type InputMatch = {
	action: KeyAction
}

const SPECIAL_KEY_MAP: Record<string, Exclude<keyof Key, 'eventType'>> = {
	enter: 'return',
	return: 'return',
	escape: 'escape',
	up: 'upArrow',
	down: 'downArrow',
	left: 'leftArrow',
	right: 'rightArrow',
	tab: 'tab',
	backspace: 'backspace',
	delete: 'delete',
}

export function matchInput(input: string, key: Key, bindings: KeybindingMap): InputMatch | undefined {
	for (const [action, binding] of R.entries(bindings)) if (matchesBinding(input, key, binding)) return { action }
	return undefined
}

function matchesBinding(input: string, key: Key, binding: string): boolean {
	// Special keys
	if (binding === 'space') return input === ' '
	if (binding === 'enter' || binding === 'return') return key.return

	const specialKey = SPECIAL_KEY_MAP[binding]
	// Character keys
	return (specialKey !== undefined && key[specialKey]) || input === binding
}

export function getBindingLabel(binding: string): string {
	const labels: Record<string, string> = {
		enter: '\u{23CE}',
		return: '\u{23CE}',
		space: '\u{2423}',
		escape: 'Esc',
		up: '\u{2191}',
		down: '\u{2193}',
		left: '\u{2190}',
		right: '\u{2192}',
		tab: 'Tab',
		backspace: '\u{232B}',
		delete: 'Del',
	}
	return labels[binding] ?? binding
}
