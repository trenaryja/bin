import { expect, test } from 'bun:test'
import { mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { rememberedFile } from './remembered'

const scratch = () => join(mkdtempSync(join(tmpdir(), 'cams-remembered-')), 'learned.json')

test('caps saved are the caps loaded', () => {
	const remembered = rememberedFile(scratch())
	const learned = {
		ceilings: { 'pixel-5a:ultrawide+wide': { fps: 30, long: 1280, short: 720, thermal: 0 } },
		relays: { 'pixel-4-xl:tele+wide': 'off' as const },
	}
	remembered.save(learned)
	expect(remembered.load()).toEqual(learned)
})

test('a file of caps alone, from before relay paths, loads as those caps', () => {
	const path = scratch()
	const ceilings = { 'pixel-5a:wide': { fps: 30, long: 1280, short: 720, thermal: 0 } }
	writeFileSync(path, JSON.stringify(ceilings))
	expect(rememberedFile(path).load()).toEqual({ ceilings, relays: {} })
})

test('a missing or malformed file is nothing learned', () => {
	const path = scratch()
	const nothing = { ceilings: {}, relays: {} }
	expect(rememberedFile(path).load()).toEqual(nothing)
	writeFileSync(path, '{"pixel-5a:wide": {"fps": "fast"}}')
	expect(rememberedFile(path).load()).toEqual(nothing)
})
