import type { Devices } from './devices'
import type { Log } from './log'
import { leaking, type PhoneMemory } from './memory'
import { keepReading, type ReadingsHub } from './readingsHub'
import type { Rates, Reading } from './signals'
import { healthOf, healthWarnings, type PhoneHealth } from './status'

/** How often a streaming phone's battery and heat are read: both move over minutes, not seconds, and each read is one adb shell on the phone. */
const HEALTH_MS = 60_000
/** What a phone's health and its camera service's growth are told from: the sensors feed's names, none of which starts the phone's sensors program. */
const HEALTH_RATES: Rates = {
	named: [
		'battery$',
		'plugged',
		'temperature.battery',
		'thermal.native',
		'memory.free',
		'memory.camera',
		'swap.free',
	].map((name) => [name, HEALTH_MS] as const),
}
const KB = 1024

const mb = (kb: number) => `${Math.round(kb / 1024)} MB`

/** What a phone has left (available memory plus free swap) and what its camera service holds, from its readings; undefined where no camera provider showed up, as on a phone that names it otherwise. */
const memoryOf = (readings: ReadonlyMap<string, Reading['value']>): PhoneMemory | undefined => {
	const kb = (name: string) => Number(readings.get(name) ?? 0) / KB
	const cameraKb = kb('memory.camera')
	return cameraKb > 0 ? { leftKb: kb('memory.free') + kb('swap.free'), cameraKb } : undefined
}

/** Reads each streaming phone's health through `read` (the readings hub, as the reader `health`) every `HEALTH_MS`, from as soon as it goes `live` until `follow` finds `streaming` no longer names it; logs each warning once as it starts (again only after it clears), and calls `changed` on every health read. Without `read`, nothing is read. After `close`, `live` starts nothing. */
export const watchHealth = ({
	read,
	isPhone,
	streaming,
	log,
	changed,
}: {
	read?: ReadingsHub['read']
	isPhone: Devices['isPhone']
	/** The phones with a stream on now. */
	streaming: () => ReadonlySet<string>
	log: Log
	changed: () => void
}) => {
	/** Each phone being read; `failing`, waiting out a read that failed. */
	const reads = new Map<string, { stop: AbortController; failing: boolean }>()
	const health = new Map<string, PhoneHealth>()
	const warned = new Map<string, Set<string>>()
	const leakWarned = new Set<string>()
	/** Each phone's camera HAL size, and when, at its first read this session: what it grows from (closing its cameras frees none of it). */
	const opened = new Map<string, { kb: number; at: number }>()
	const listeners = new Set<(phone: string, memory: PhoneMemory) => void>()
	let closed = false
	const grew = (phone: string, memory: PhoneMemory) => {
		for (const listener of listeners) listener(phone, memory)
		const first = opened.get(phone)
		if (!first) opened.set(phone, { kb: memory.cameraKb, at: Date.now() })
		else if (!leakWarned.has(phone) && leaking(first.kb, memory)) {
			leakWarned.add(phone)
			const grown = memory.cameraKb - first.kb
			const minutesLeft = Math.round((memory.leftKb / grown) * ((Date.now() - first.at) / 60_000))
			log(
				`camera HAL grew ${mb(grown)} while streaming and the phone has ${mb(memory.leftKb)} left: at this pace it runs out in ~${minutesLeft} min and hangs; only restarting the phone frees it`,
				{ phone, level: 'warning' },
			)
		}
	}
	const judge = (phone: string, now: PhoneHealth) => {
		health.set(phone, now)
		const warnings = healthWarnings(now)
		const before = warned.get(phone) ?? new Set()
		for (const warning of warnings) if (!before.has(warning)) log(warning, { phone, level: 'warning' })
		warned.set(phone, new Set(warnings))
		changed()
	}
	const start = (from: ReadingsHub['read'], phone: string) => {
		const entry = { stop: new AbortController(), failing: false }
		reads.set(phone, entry)
		// A pass holds only what is due in it: the rest is the newest of each before.
		const newest = new Map<string, Reading['value']>()
		void keepReading(
			from,
			{ device: phone, rates: HEALTH_RATES, who: 'health', signal: entry.stop.signal },
			{
				heard: (pass) => {
					entry.failing = false
					for (const { name, value } of pass) newest.set(name, value)
					const memory = pass.some(({ name }) => name === 'memory.camera') ? memoryOf(newest) : undefined
					if (memory) grew(phone, memory)
					const now = healthOf(newest)
					if (now) judge(phone, now)
				},
				// Said by the feeds, which lose the phone with it.
				failed: () => {
					entry.failing = true
				},
			},
		)
	}
	const stop = (phone: string) => {
		reads.get(phone)?.stop.abort()
		reads.delete(phone)
	}
	return {
		/** `phone` has a live group: read from now on while it streams, and at once if its last read failed. */
		live: (phone: string) => {
			if (closed || !read || !isPhone(phone) || !streaming().has(phone) || reads.get(phone)?.failing === false) return
			stop(phone)
			start(read, phone)
		},
		/** Stops reading every phone `streaming` no longer names. */
		follow: () => {
			const on = streaming()
			for (const phone of reads.keys()) if (!on.has(phone)) stop(phone)
		},
		/** Calls `listener` with each memory reading of a phone's camera service. */
		memory: (listener: (phone: string, memory: PhoneMemory) => void) => void listeners.add(listener),
		read: () => health.entries(),
		/** `phone`'s last-read health, if any. */
		of: (phone: string) => health.get(phone),
		close: () => {
			closed = true
			for (const phone of reads.keys()) stop(phone)
		},
	}
}
