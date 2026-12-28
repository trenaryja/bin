/** How much camera-service memory growth, in kB/s, counts as the relay leaking: measured on the Pixel 4 XL, 177–245 kB/s per stream pair through the relay (wide+tele 60 fps: +193) against -17 straight to the encoder; the midpoint, rounded. */
export const GROWTH_KB_S = 100
/** How many memory readings (one a minute, `watch.ts`) are held: a slope needs the span, and older ones only dilute a change. */
export const MEMORY_SAMPLES = 6
/** How many readings, at least, before growth counts: the first reading follows the cameras opening, so a one-time allocation can't pass for a leak when judged on its second half (`growsThroughRelay`). */
const MIN_MEMORY_SAMPLES = 4

/** A camera service's size, kB, at a time, ms. */
export type MemorySample = { kb: number; at: number }

export const slope = (samples: readonly MemorySample[]) => {
	const first = samples[0]
	const last = samples.at(-1)
	return first && last && last.at > first.at ? (last.kb - first.kb) / ((last.at - first.at) / 1000) : 0
}

/** Whether `samples` (oldest first) show the camera service growing at `GROWTH_KB_S` or more, across all of them and again across the later half: a leak keeps growing, an allocation made as the cameras opened doesn't. */
export const growsThroughRelay = (samples: readonly MemorySample[]) =>
	samples.length >= MIN_MEMORY_SAMPLES &&
	slope(samples) >= GROWTH_KB_S &&
	slope(samples.slice(Math.floor(samples.length / 2))) >= GROWTH_KB_S
