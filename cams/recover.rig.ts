import * as R from 'remeda'
import type { Recovery } from './caps'
import { UP_OPTIONS } from './core'
import type { Learned } from './remembered'
import { parseSteer } from './steer'

/** Shared fixtures of the recovery tests (recover.test.ts, caps.test.ts). */
export const defaults = R.mapValues(UP_OPTIONS, ({ default: value }) => value)
export const enqueue = async (_what: string, run: () => Promise<void>) => run()

/** One phone streaming `wide` capped at 24 fps and arriving at 24, with `fps` as its --fps (`30..` floors it at 30). */
export const rig = (fps: string, rates: number[] = [60, 30, 24], thermal = 1) => {
	const restarts: string[][] = []
	const logs: string[] = []
	const runner = { set: (streams: readonly string[]) => Promise.resolve(void restarts.push([...streams])) }
	const saved: Learned[] = []
	const recovery: Recovery = {
		feeds: new Map(),
		groups: new Map([['p', { phone: 'p', streams: ['wide'], runner }]]),
		chosen: new Map([['p wide', { width: 1280, height: 720, fps: 24, rates, sizes: [{ long: 1280, short: 720 }] }]]),
		ceilings: new Map([['p:wide', { fps: 24, long: 1280, short: 720, thermal }]]),
		relays: new Map(),
		memory: new Map(),
		remembered: { load: () => ({ ceilings: {}, relays: {} }), save: (learned) => void saved.push(learned), where: 'x' },
		stalled: new Set(),
		lifted: new Set(),
		stepped: new Map(),
		retries: new Map(),
		capRetries: new Map(),
		confirmed: new Set(),
		asked: new Map([['p:wide', { fps: 60, long: 1280, short: 720 }]]),
		refused: new Map(),
		refusedHot: new Map(),
		health: () => undefined,
		steer: () => parseSteer({ ...defaults, fps }),
		relay: () => 'auto',
		dynamicRange: () => 'sdr',
		log: (line) => void logs.push(line),
		changed: () => {},
	}
	return { recovery, restarts, logs, saved }
}
