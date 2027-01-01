import * as R from 'remeda'

/** What several push, read in the order it came, until `end` or `fail`. */
export const channel = <T>() => {
	const queue: T[] = []
	const state: { wake: () => void; ended?: true; failed?: { error: unknown } } = { wake: R.doNothing() }
	const settle = (how: Partial<typeof state>) => {
		Object.assign(state, how)
		state.wake()
	}
	return {
		push: (item: T) => {
			queue.push(item)
			state.wake()
		},
		end: () => settle({ ended: true }),
		fail: (error: unknown) => settle({ failed: { error } }),
		read: async function* read() {
			for (;;) {
				const item = queue.shift()
				if (item !== undefined) yield item
				else if (state.failed) throw state.failed.error
				else if (state.ended) return
				else
					await new Promise<void>((resolve) => {
						state.wake = resolve
					})
			}
		},
	}
}
