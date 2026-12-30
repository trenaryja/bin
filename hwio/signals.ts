import { freemem, loadavg, totalmem } from 'node:os'
import { z } from 'zod'
import type { OptionShape } from './steer'
import { systemMs, TIME_OPTION, type TrueClock } from './time'

/** The feed every device has: what it reports of itself, as readings (`Reading`), not frames. */
export const SENSORS = 'sensors'

/** `--every`: how often a device's signals are read. */
export const EVERY_OPTION = {
	default: '1',
	pattern: /^\d+(?:\.\d+)?$/,
	expected: 'seconds, 0 or more',
	help: "seconds between two readings of a device's sensors feed; 0 = as fast as the device answers. at 1 a MacBook's 60 readings cost under 1% of one core (measured, M4)",
} as const satisfies OptionShape

/** The options a sensors feed is read with. */
export const READ_OPTIONS = { every: EVERY_OPTION, time: TIME_OPTION } as const

/**
 * One thing a device reports of itself, read once.
 * - `name` says what, then which: `battery`, `temperature.cpu`, `fan.1`; the which is the device's own word for it.
 * - `unit` is UCUM's code (`Cel`, `%`, `V`, `A`, `W`, `lx`, `By`, `min`, `/min`), none for a count, a word or a yes/no.
 * - `atMs` is when, on this computer's clock (`systemMs`), give or take `withinMs`.
 */
export type Signal = {
	name: string
	value: number | boolean | string
	unit?: string
	atMs: number
	withinMs: number
}
/** A signal as its reader finds it, before `timed` says when. */
export type Found = Omit<Signal, 'atMs' | 'withinMs'>

const stamper = () => {
	const startMs = systemMs()
	return (found: readonly Found[]): Signal[] => {
		const withinMs = (systemMs() - startMs) / 2
		return found.map((signal) => ({ ...signal, atMs: startMs + withinMs, withinMs }))
	}
}
/** What `read` found, dated to the middle of the time it took, give or take half of it. */
export const timed = (read: () => readonly Found[]) => stamper()(read())
/** `timed`, of a read that waits. */
export const timedLater = async (read: () => Promise<readonly Found[]>) => {
	const stamp = stamper()
	return stamp(await read())
}

/** A sensor's own label as the last part of a signal's name: `PMU tdie2` -> `pmu-tdie2`. */
export const slug = (label: string) =>
	label
		.toLowerCase()
		.replaceAll(/[^a-z0-9]+/g, '-')
		.replaceAll(/^-|-$/g, '')

/** `signals` with each name borne once: a second of the same name is numbered (`-2`), in the order given. */
export const numbered = <T extends Found>(signals: readonly T[]) => {
	const taken = new Map<string, number>()
	return signals.map((signal) => {
		const count = (taken.get(signal.name) ?? 0) + 1
		taken.set(signal.name, count)
		return count === 1 ? signal : { ...signal, name: `${signal.name}-${count}` }
	})
}

/** What every system tells of the computer it runs: its load (the runnable processes, a minute's mean; none on Windows) and its memory. */
export const systemSignals = () =>
	timed(() => [
		...(process.platform === 'win32' ? [] : [{ name: 'load', value: loadavg()[0] ?? 0 }]),
		{ name: 'memory.free', value: freemem(), unit: 'By' },
		{ name: 'memory.total', value: totalmem(), unit: 'By' },
	])

/** A signal as `hwio cat <device>:sensors` prints it, one a line: dated in true time (UTC), `errorMs` how far off that can be, absent while no time server answered. */
export const Reading = z.object({
	at: z.iso.datetime(),
	errorMs: z.number().optional(),
	device: z.string(),
	name: z.string(),
	value: z.union([z.number(), z.boolean(), z.string()]),
	unit: z.string().optional(),
})
export type Reading = z.infer<typeof Reading>

/** How a device's readings are asked for: a pass every `everyMs` until `signal` aborts, or `once`; dated by `clock`. */
export type ReadingsArgs = { device: string; everyMs: number; once: boolean; clock: TrueClock; signal: AbortSignal }

/** `signals` as readings of `device`, dated by `clock`. */
export const readingsOf = (device: string, signals: readonly Signal[], clock: TrueClock): Reading[] =>
	signals.map(({ name, value, unit, atMs, withinMs }) => ({
		...clock.at(atMs, withinMs),
		device,
		name,
		value,
		...(unit && { unit }),
	}))

/** Each pass of `read` as readings, the passes `everyMs` apart from start to start, back to back when one takes longer. */
export async function* poll(
	read: () => Signal[] | Promise<Signal[]>,
	{ device, everyMs, once, clock, signal }: ReadingsArgs,
) {
	while (!signal.aborted) {
		const startMs = performance.now()
		yield readingsOf(device, await read(), clock)
		if (once) return
		await new Promise<void>((resolve) => {
			const timer = setTimeout(resolve, Math.max(0, everyMs - (performance.now() - startMs)))
			signal.addEventListener(
				'abort',
				() => {
					clearTimeout(timer)
					resolve()
				},
				{ once: true },
			)
		})
	}
}
