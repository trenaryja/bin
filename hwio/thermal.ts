import type { Chosen } from './android'
import type { Held } from './core'
import type { Steer } from './steer'

/** A rate and size a set of cameras is held to while their phone is too hot to feed them. */
export type Cap = { fps: number; long: number; short: number }

/** The caps a set has stepped down through under heat, oldest first (the last one applies), and since when its phone has read below thermal severe. Kept apart from learned caps: they are never remembered. */
export type Stepped = { caps: Cap[]; cool?: number }

/** How long a phone must read below thermal severe before a stepped-down set climbs back one step: a phone that sheds load cools a level within a minute (Pixel 5a and 7 Pro, severe -> moderate, measured). */
export const COOL_HOLD_MS = 60_000

/** The share of a rate a direct-to-encoder set may arrive at before it counts as collapsed rather than short: measured 2.5 of 60 fps (4%) on the Pixel 4 XL's two direct lenses against 42–55% for a phone at capacity (Pixel 5a) and 67–85% throttled by heat; between them, rounded. */
export const COLLAPSE_SHARE = 0.25

/**
 * The next cap down for a feed its phone can't hold, from what its `camera` chose: the next lower of its own rates that meets the fps floor, once rates run out the next smaller of its own sizes that meets the size floor; undefined when nothing is left to lower.
 * - `prefer` quality waits at full rate under heat instead (undefined), unless `forced`: the hardware refused or failed outright, so waiting can't help.
 */
export const nextStep = (
	camera: Pick<Chosen, 'width' | 'height' | 'fps' | 'rates' | 'sizes'>,
	{ prefer, floors }: Steer,
	forced = false,
) => {
	if (prefer === 'quality' && !forced) return
	const long = Math.max(camera.width, camera.height)
	const short = Math.min(camera.width, camera.height)
	const fps = camera.rates.find((rate) => rate < camera.fps && rate >= (floors.fps ?? 0))
	if (fps !== undefined) return { fps, long, short }
	const size = camera.sizes.find(
		(step) =>
			step.long * step.short < long * short && step.long >= (floors.long ?? 0) && step.short >= (floors.short ?? 0),
	)
	return size && { fps: camera.fps, long: size.long, short: size.short }
}

/** Whether `stepped` climbs back one step at `now`: its phone has read below severe for `COOL_HOLD_MS`. Tracks the hold in `stepped.cool`. */
export const climbs = (stepped: Stepped, hot: boolean, now: number) => {
	if (hot) {
		delete stepped.cool
		return false
	}
	stepped.cool ??= now
	if (now - stepped.cool < COOL_HOLD_MS) return false
	delete stepped.cool
	return true
}

/** Whether a set run straight to the encoder arriving at `arriving` of `asked` fps collapsed because of the direct path, and so goes back through the relay: not while its phone is hot, where heat throttles it either way. */
export const directCollapsed = ({ asked, arriving, hot }: { asked: number; arriving: number; hot: boolean }) =>
	!hot && arriving < asked * COLLAPSE_SHARE

/** Adds `cap` as `key`'s newest step in `stepped`, its cool hold starting over. A step only tightens: it stacks the lower of `cap` and the newest step on each axis, and nothing when that is the newest itself, so a hold asked at each start stacks no repeats and never loosens what a stall step taught. */
export const stepTo = (stepped: Map<string, Stepped>, key: string, cap: Cap) => {
	const caps = stepped.get(key)?.caps ?? []
	const newest = caps.at(-1)
	const step = newest
		? {
				fps: Math.min(newest.fps, cap.fps),
				long: Math.min(newest.long, cap.long),
				short: Math.min(newest.short, cap.short),
			}
		: cap
	if (newest?.fps === step.fps && newest.long === step.long && newest.short === step.short) return
	stepped.set(key, { caps: [...caps, step] })
}

/** The cap a screen starting beside its phone's cameras (`held`, their encoders) takes while the phone reads thermal severe (`hot`): the rate and size of the fastest and largest of them, raised to the floors, since the encoder budget is measured cool and a 60 fps screen beside two 720p15 lenses on a severe Pixel 5a stalled both (measured). Undefined while cool, beside none, or for prefer=quality, which keeps waiting at full rate (`nextStep`). */
export const screenCap = (
	held: readonly Pick<Held, 'width' | 'height' | 'fps'>[],
	hot: boolean,
	{ prefer, floors }: Steer,
): Cap | undefined => {
	if (!hot || held.length === 0 || prefer === 'quality') return
	return {
		fps: Math.max(floors.fps ?? 0, ...held.map(({ fps }) => fps)),
		long: Math.max(floors.long ?? 0, ...held.map(({ width, height }) => Math.max(width, height))),
		short: Math.max(floors.short ?? 0, ...held.map(({ width, height }) => Math.min(width, height))),
	}
}

/** Drops `key`'s newest step from `stepped`, and the entry once none is left. */
export const climbOne = (stepped: Map<string, Stepped>, key: string) => {
	const caps = stepped.get(key)?.caps.slice(0, -1) ?? []
	if (caps.length === 0) stepped.delete(key)
	else stepped.set(key, { caps })
}
