import * as R from 'remeda'
import { BASIC_STREAMS, type Feed, feedName, nextOrient, type Stream } from './core'
import type { Session } from './session'
import {
	describeFeed,
	type FeedState,
	type FeedStatus,
	healthWarnings,
	type PhoneHealth,
	type SessionStatus,
} from './status'

export type Cursor = { row: number; column: number }

/** A menu key's effect: a cursor move, a toggle of the cursor's feed, the cursor phone's next orientation, or quit. */
export type MenuKey = Partial<Cursor> | 'toggle' | 'rotate' | 'quit'
const KEYS: Record<string, MenuKey> = {
	'\u{1B}[A': { row: -1 },
	k: { row: -1 },
	'\u{1B}[B': { row: 1 },
	j: { row: 1 },
	'\u{1B}[D': { column: -1 },
	h: { column: -1 },
	'\u{1B}[C': { column: 1 },
	l: { column: 1 },
	' ': 'toggle',
	r: 'rotate',
	q: 'quit',
	'\u{3}': 'quit',
}

/** A raw-mode stdin chunk -> its keys' effects, in order; one chunk holds several when typed fast or pasted. Unknown keys drop. */
export const menuKeys = (chunk: string): MenuKey[] =>
	(chunk.match(/\u{1B}\[.|[\s\S]/gu) ?? []).flatMap((key) => KEYS[key] ?? [])

const MARK: Record<FeedState, string> = { off: '○', starting: '◌', live: '●', retrying: '✕', failed: '⊘' }
const COLOR: Record<FeedState, number> = { off: 2, starting: 33, live: 32, retrying: 31, failed: 31 }
const CELL = 16

const shortSize = (chosen: FeedStatus['chosen']) =>
	chosen ? `${Math.min(chosen.width, chosen.height)}p${chosen.fps}` : ''

const shortHealth = ({ battery, charging, temperatureC, thermal }: PhoneHealth) =>
	`${battery}%${charging ? '⚡' : ''} ${temperatureC.toFixed(1)}°C ${thermal}`

export const menuColumns = ({ feeds }: Pick<SessionStatus, 'feeds'>) =>
	R.unique([...BASIC_STREAMS, ...feeds.map(({ feed }) => feed.stream)])

/** The `cams up` menu: a row per phone, a column per stream, each cell its feed's state (`●` live, `◌` starting, `✕` retrying, `○` off) with the cursor's inverted, then health, keys and every warning; `color` adds ANSI. */
export const menuLines = (
	phones: readonly string[],
	{ feeds, phones: health, orient }: SessionStatus,
	cursor: Cursor,
	color: boolean,
) => {
	const paint = (code: number, text: string) => (color ? `\u{1B}[${code}m${text}\u{1B}[0m` : text)
	const label = Math.max(0, ...phones.map((phone) => phone.length))
	const statusOf = (phone: string, stream: Stream) =>
		feeds.find(({ feed }) => feed.phone === phone && feed.stream === stream) ?? {
			feed: { phone, stream },
			on: false,
			state: 'off' as const,
		}
	const columns = menuColumns({ feeds })
	const rows = phones.map((phone, row) => {
		const cells = columns.map((stream, column) => {
			const status = statusOf(phone, stream)
			const text = `${MARK[status.state]} ${stream} ${status.state === 'live' ? shortSize(status.chosen) : ''}`.padEnd(
				CELL,
			)
			const here = row === cursor.row && column === cursor.column
			return paint(here ? 7 : COLOR[status.state], text)
		})
		const read = health[phone]
		const reading = read ? paint(healthWarnings(read).length > 0 ? 31 : 2, shortHealth(read)) : ''
		const turn = paint(2, `↻${orient[phone] ?? 'auto'}`.padEnd(8))
		return `  ${phone.padEnd(label)}  ${cells.join(' ')} ${turn} ${reading}`.trimEnd()
	})
	const warnings = R.entries(health).flatMap(([phone, read]) =>
		healthWarnings(read).map((warning) => paint(31, `  ⚠ ${phone}: ${warning}`)),
	)
	const phone = phones[cursor.row]
	const stream = columns[cursor.column]
	const focus = phone && stream ? statusOf(phone, stream) : undefined
	return [
		...rows,
		'',
		paint(
			2,
			`  ←↑↓→ move · space toggle · r rotate · q quit${focus ? ` · ${feedName(focus.feed)}: ${describeFeed(focus)}` : ''}`,
		),
		...warnings,
	]
}

/** Space presses on one feed within this window count together, so a quick double-tap restarts nothing. */
const DEBOUNCE_MS = 300

/** `cams up`'s live menu on a TTY (stderr): every phone × stream, toggled with space while the session streams. Lines from `log` print above it. Resolves on q or Ctrl+C; the returned `log` is the one to print through meanwhile. */
export const runMenu = (phones: readonly string[], session: Session) => {
	const out = process.stderr
	const cursor: Cursor = { row: 0, column: 0 }
	let drawn = 0
	const allPhones = () => [...new Set([...phones, ...session.status().feeds.map(({ feed }) => feed.phone)])]
	const clear = () => {
		if (drawn > 0) out.write(`\u{1B}[${drawn}F\u{1B}[J`)
		drawn = 0
	}
	const draw = () => {
		clear()
		const lines = menuLines(allPhones(), session.status(), cursor, true)
		out.write(`${lines.join('\n')}\n`)
		drawn = lines.length
	}
	const log = (line: string) => {
		clear()
		out.write(`\u{1B}[?7h${line}\n\u{1B}[?7l`)
		draw()
	}

	const pending = new Map<string, { feed: Feed; flips: number }>()
	let timer: ReturnType<typeof setTimeout> | undefined
	const flush = () => {
		const feeds = pending
			.values()
			.filter(({ flips }) => flips % 2 === 1)
			.map(({ feed }) => feed)
			.toArray()
		pending.clear()
		if (feeds.length > 0) session.set(feeds, 'toggle').catch((error: unknown) => log(String(error)))
	}

	const done = new Promise<void>((resolve) => {
		const unwatch = session.watch(draw)
		const onKey = (data: Buffer) => {
			// One chunk can hold several keys (typed fast, or pasted): each escape sequence or character is its own.
			for (const key of menuKeys(data.toString())) if (press(key)) return
			draw()
		}
		const press = (action: MenuKey) => {
			if (action === 'quit') {
				process.stdin.off('data', onKey)
				process.stdin.setRawMode(false)
				process.stdin.pause()
				clearTimeout(timer)
				unwatch()
				out.write('\u{1B}[?7h')
				resolve()
				return true
			}
			const columns = menuColumns(session.status())
			if (action === 'rotate') {
				const phone = allPhones()[cursor.row]
				const status = session.status()
				if (phone)
					session
						.orient(phone, nextOrient(status.orient[phone] ?? 'auto'))
						.catch((error: unknown) => log(String(error)))
			} else if (action === 'toggle') {
				const phone = allPhones()[cursor.row]
				const stream = columns[cursor.column]
				if (!phone || !stream) return false
				const feed = { phone, stream }
				const entry = pending.get(feedName(feed)) ?? { feed, flips: 0 }
				entry.flips++
				pending.set(feedName(feed), entry)
				clearTimeout(timer)
				timer = setTimeout(flush, DEBOUNCE_MS)
			} else {
				const rows = allPhones().length
				cursor.row = Math.min(Math.max(cursor.row + (action.row ?? 0), 0), rows - 1)
				cursor.column = Math.min(Math.max(cursor.column + (action.column ?? 0), 0), columns.length - 1)
			}
			return false
		}
		// No autowrap while the menu shows: a long line can't wrap and throw off the redraw's line count.
		out.write('\u{1B}[?7l')
		process.stdin.setRawMode(true)
		process.stdin.resume()
		process.stdin.on('data', onKey)
		draw()
	})
	return { log, done }
}
