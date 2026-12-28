import { expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rememberedFile } from './remembered'

const scratch = () => join(mkdtempSync(join(tmpdir(), 'hwio-remembered-')), 'learned.json')

test('caps saved are the caps loaded', () => {
	const remembered = rememberedFile(scratch())
	const learned = {
		ceilings: { 'my-phone:ultrawide+wide': { fps: 30, long: 1280, short: 720, thermal: 0 } },
		relays: { 'desk-phone:tele+wide': 'off' as const },
	}
	remembered.save(learned)
	expect(remembered.load()).toEqual(learned)
})

test('a file of caps alone, from before relay paths, loads as those caps', () => {
	const path = scratch()
	const ceilings = { 'my-phone:wide': { fps: 30, long: 1280, short: 720, thermal: 0 } }
	writeFileSync(path, JSON.stringify(ceilings))
	expect(rememberedFile(path).load()).toEqual({ ceilings, relays: {} })
})

test('a missing or malformed file is nothing learned', () => {
	const path = scratch()
	const nothing = { ceilings: {}, relays: {} }
	expect(rememberedFile(path).load()).toEqual(nothing)
	writeFileSync(path, '{"my-phone:wide": {"fps": "fast"}}')
	expect(rememberedFile(path).load()).toEqual(nothing)
})
