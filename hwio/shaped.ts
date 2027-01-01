import * as R from 'remeda'
import type { Reading } from './signals'

/** Whether `name` is `head` or one it heads. */
export const heads = (head: string, name: string) => name === head || name.startsWith(`${head}.`)

type Value = Reading['value']
/** `entries`, readings by whole name, as a formula takes them: `tree`, each a variable and what it heads a map, a name that is also a reading staying the reading; `reading`, each by whole name, and by `heads` where one heads a single reading (`light`: `light.als`). */
export const shaped = (entries: readonly (readonly [string, Value])[], named: readonly string[]) => {
	const whole = new Map(entries)
	const tree: Record<string, unknown> = {}
	for (const [name, value] of entries) {
		const parts = name.split('.')
		if (parts.some((_, count) => count > 0 && whole.has(parts.slice(0, count).join('.')))) continue
		const under = parts.slice(0, -1).reduce<Record<string, unknown>>((node, part) => {
			const next = R.isPlainObject(node[part]) ? node[part] : {}
			node[part] = next
			return next
		}, tree)
		under[parts.at(-1) ?? ''] = value
	}
	const sole = named.flatMap((head) => {
		const headed = entries.filter(([name]) => heads(head, name))
		return !whole.has(head) && headed.length === 1 && headed[0] ? [[head, headed[0][1]] as const] : []
	})
	return { ...tree, reading: Object.fromEntries([...sole, ...entries]) }
}
