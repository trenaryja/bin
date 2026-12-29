import type { Devices } from './devices'
import type { Log } from './log'
import { leaking, type PhoneMemory } from './memory'
import { healthWarnings, type PhoneHealth } from './status'

/** How often a streaming phone's battery and heat are read: both move over minutes, not seconds, and each read is one adb shell on the phone. */
const HEALTH_MS = 60_000

const mb = (kb: number) => `${Math.round(kb / 1024)} MB`

/** Reads each of `phones()`'s battery and heat every `HEALTH_MS`, and as soon as one goes `live`; logs each warning once as it starts (again only after it clears), and calls `changed` on every read. Until `close`. */
export const watchHealth = ({
	phones,
	driverOf,
	log,
	changed,
}: {
	phones: () => Set<string>
	driverOf: Devices['driverOf']
	log: Log
	changed: () => void
}) => {
	/** Each phone's adb serial as its last group went live: where its health is read. */
	const serials = new Map<string, string>()
	const health = new Map<string, PhoneHealth>()
	const warned = new Map<string, Set<string>>()
	const leakWarned = new Set<string>()
	/** Each phone's camera HAL size, and when, at its first read this session: what it grows from (closing its cameras frees none of it). */
	const opened = new Map<string, { kb: number; at: number }>()
	const heard = new Set<(phone: string, memory: PhoneMemory) => void>()
	const check = async (phone: string) => {
		const serial = serials.get(phone)
		const reading = serial === undefined ? undefined : await driverOf(phone).health(serial)
		const memory = reading?.memory
		if (memory) for (const listener of heard) listener(phone, memory)
		const first = opened.get(phone)
		if (memory && !first) opened.set(phone, { kb: memory.cameraKb, at: Date.now() })
		else if (memory && first && !leakWarned.has(phone) && leaking(first.kb, memory)) {
			leakWarned.add(phone)
			const grown = memory.cameraKb - first.kb
			const minutesLeft = Math.round((memory.leftKb / grown) * ((Date.now() - first.at) / 60_000))
			log(
				`camera HAL grew ${mb(grown)} while streaming and the phone has ${mb(memory.leftKb)} left: at this pace it runs out in ~${minutesLeft} min and hangs; only restarting the phone frees it`,
				{ phone, level: 'warning' },
			)
		}
		const read = reading?.health
		if (!read) return
		health.set(phone, read)
		const warnings = healthWarnings(read)
		const before = warned.get(phone) ?? new Set()
		for (const warning of warnings) if (!before.has(warning)) log(warning, { phone, level: 'warning' })
		warned.set(phone, new Set(warnings))
		changed()
	}
	const timer = setInterval(() => {
		for (const phone of phones()) void check(phone)
	}, HEALTH_MS)
	return {
		live: (phone: string, serial: string) => {
			serials.set(phone, serial)
			void check(phone)
		},
		/** Calls `listener` with each memory reading of a phone's camera service. */
		memory: (listener: (phone: string, memory: PhoneMemory) => void) => void heard.add(listener),
		read: () => health.entries(),
		/** `phone`'s last-read health, if any. */
		of: (phone: string) => health.get(phone),
		close: () => clearInterval(timer),
	}
}
