import { messageOf } from '@trenaryja/config'
import type { Log } from './log'

/** How long `on` waits for its feeds to go live (or fail) before answering anyway: a cold 1080p start measured 2–5 s. */
export const SETTLE_MS = 15_000

/** Runs work one at a time, in order; a failure is logged and the next still runs. `idle` resolves once all queued is done. */
export const serialQueue = (log: Log) => {
	let queue = Promise.resolve()
	return {
		/** Runs `work` after everything queued before it; one still running after `SETTLE_MS` is logged by `label`, since every later change waits behind it. */
		enqueue: (label: string, work: () => Promise<void>) => {
			const next = queue.then(async () => {
				const slow = setTimeout(
					() => log(`still ${label} after ${SETTLE_MS / 1000} s; later changes wait behind it`),
					SETTLE_MS,
				)
				try {
					await work()
				} finally {
					clearTimeout(slow)
				}
			})
			queue = next.catch((error: unknown) => log(messageOf(error)))
			return next
		},
		idle: () => queue,
	}
}
