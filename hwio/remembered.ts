import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { z } from 'zod'

/** Where hwio keeps what outlives a run. */
export const CACHE_DIR = join(homedir(), '.cache/hwio')

/** A rate and size a set of streams held; `thermal` (`THERMAL` index) the phone's heat when learned, so cooling can lift it. One learned cool (0) is the phone's limit, not its heat's: remembered across sessions (`Remembered`). */
export const Ceiling = z.object({
	fps: z.number(),
	long: z.number(),
	short: z.number(),
	thermal: z.number().int().min(0),
})

/** The most a set of streams may ask for once its phone's hardware refused more (`SERVER.exit.overloaded`): a fact of the phone, not of a moment, so never climbed past. Bounds only the side it stepped down: a rate, or a size (`long` and `short`); an absent side is unbounded. */
export const Refusal = z.object({
	fps: z.number().optional(),
	long: z.number().optional(),
	short: z.number().optional(),
})
export type Ceiling = z.infer<typeof Ceiling>

/** What a phone learned to keep between sessions, each by `ceilingKey`: caps learned cool, the relay path (`on`, `off`) a set runs best on, and what its hardware refused. Losing it costs only relearning (~10 s of a short feed per cap; minutes of memory readings per path; a refusal's restart, ~35 s where the camera service restarts). */
export const Learned = z.object({
	ceilings: z.record(z.string(), Ceiling),
	relays: z.record(z.string(), z.enum(['on', 'off'])),
	refused: z.record(z.string(), Refusal).optional(),
})
export type Learned = z.infer<typeof Learned>

/** Where what a phone learned lives between sessions. */
export type Remembered = {
	load: () => Learned
	save: (learned: Learned) => void
	/** Where they are, for a person to edit: named whenever one applies. */
	where: string
}

/** What phones learned (caps, relay paths), by `<phone>:<streams>`: a cache, since losing it costs only relearning. */
const LEARNED_PATH = join(CACHE_DIR, 'learned.json')

/** `Remembered` kept as JSON at `path`; an unreadable or malformed file reads as nothing learned, and a file of caps alone (from before relay paths) as those caps. */
export const rememberedFile = (path = LEARNED_PATH): Remembered => ({
	load: () => {
		try {
			const read: unknown = JSON.parse(readFileSync(path, 'utf8'))
			const caps = z.record(z.string(), Ceiling).safeParse(read)
			return caps.success ? { ceilings: caps.data, relays: {} } : Learned.parse(read)
		} catch {
			return { ceilings: {}, relays: {} }
		}
	},
	save: (learned) => {
		mkdirSync(dirname(path), { recursive: true })
		writeFileSync(path, `${JSON.stringify(learned, undefined, '\t')}\n`)
	},
	where: path.replace(homedir(), '~'),
})
