import { mkdirSync } from 'node:fs'
import { join, parse } from 'node:path'
import * as R from 'remeda'
import { z } from 'zod'
import type { Box, Image, Point, Size } from './image'
import {
	average,
	blank,
	blur,
	channel,
	clamp,
	close,
	COLOR_CHANNELS,
	crop,
	deviation,
	dilate,
	dilateSquare,
	distance,
	encode,
	erode,
	erodeSquare,
	fillPolygon,
	findTransformECC,
	FONT,
	guidedFilter,
	harmonicFill,
	invert,
	lerp,
	luma,
	magick,
	map,
	masked,
	mean,
	noise,
	open,
	opticalFlow,
	paste,
	percentile,
	planeAt,
	random,
	read,
	readMask,
	resize,
	shrink,
	stack,
	threshold,
	toLab,
	warp,
	write,
	writeMask,
} from './image'

const POINT = z.tuple([z.number(), z.number()]).readonly()
const BOX = z.tuple([z.number(), z.number(), z.number(), z.number()]).readonly()
const JOB = z.object({
	source: z.string().describe('photo the job crops'),
	crop: BOX.describe('[x, y, width, height] sent to the generator'),
	replace: z.string().nullish().describe('mask of what the generator replaces; null for a recolor'),
	grow: z.number().default(1).describe('disc diameter the replaced area grows by'),
	polygons: z.array(z.array(POINT)).optional().describe('[[x, y], …] areas replaced on top of the mask'),
	face: BOX.describe('[x, y, width, height] diff measures'),
	protect: z.array(POINT).describe('[[x, y], …] polygon merge keeps from the source'),
	recolor: z.boolean().optional().describe('restore source detail under a recolor instead of adding grain'),
})
export type Job = z.infer<typeof JOB> & { name: string }

/** Job fields and what they mean, for help text. */
export const formatJobFields = () =>
	R.entries(JOB.shape)
		.map(([field, schema]) => `  ${field.padEnd(10)}${schema.description}`)
		.join('\n')

/** Reads job `name` from a file of `{ "<job>": { …fields, "extends"?: "<job>" } }`, parents first. */
export const loadJob = async (path: string, name: string) => {
	const entries = z
		.record(z.string(), z.looseObject({ extends: z.string().optional() }))
		.parse(await Bun.file(path).json())

	const resolve = (key: string): Record<string, unknown> => {
		const entry = entries[key]
		if (!entry) throw new Error(`${path} has no job "${key}"`)
		const { extends: parent, ...fields } = entry
		return { ...(parent && resolve(parent)), ...fields }
	}

	const job = JOB.safeParse(resolve(name))
	if (!job.success) throw new Error(`${path} job "${name}":\n${z.prettifyError(job.error)}`)
	return { ...job.data, name }
}

const sizeOf = ([_left, _top, width, height]: Box) => ({ width, height })
const inCrop = (polygon: readonly Point[], [left, top]: Box) => R.map(polygon, ([x, y]) => [x - left, y - top] as const)
const cropOf = (job: Job) => crop(read(job.source), job.crop)

const outputPath = (directory: string, file: string) => {
	mkdirSync(directory, { recursive: true })
	return join(directory, file)
}

/** Affine ECC at 1/`factor` size; ECC is gain/offset invariant, so the generator's tone shift doesn't throw it. */
const register = (reference: Image, moving: Image, { known, factor = 4 }: { known: Image; factor?: number }) => {
	const prepare = (image: Image) => blur(shrink(luma(image), factor), 1.5)
	const [xFromX, xFromY, xOffset, yFromX, yFromY, yOffset] = findTransformECC(
		prepare(reference),
		prepare(moving),
		threshold(shrink(known, factor)),
	)
	const matrix = [xFromX, xFromY, xOffset * factor, yFromX, yFromY, yOffset * factor] as const
	return { aligned: warp(moving, matrix, { size: reference, kernel: 'lanczos' }), matrix }
}

/** Per-channel low-frequency gain from the shared area, harmonic-filled across the replaced area. */
const matchTone = (reference: Image, generated: Image, known: Image) => {
	const logGain = map([shrink(reference, 8), shrink(generated, 8)], (target, source) =>
		Math.log((target + 4) / (source + 4)),
	)
	const filled = blur(harmonicFill(logGain, threshold(shrink(known, 8), 0.99), 1500), 2)
	return map([generated, resize(filled, reference, 'cubic')], (value, gain) => value * Math.exp(gain))
}

/** A recolor returned at lower res: map the source into its colors and add back only the band the resize lost; the guided result alone flattens dark, low-texture cloth. */
const restoreDetail = (reference: Image, generated: Image, native: Size) => {
	const guided = guidedFilter(reference, generated, { radius: 8, epsilon: 1e-4 })
	const lost = resize(resize(guided, native, 'area'), reference, 'lanczos')
	return map([generated, guided, lost], (value, detailed, resampled) => value + detailed - resampled)
}

const replaceMask = (job: Job) => {
	if (!job.replace) return blank(sizeOf(job.crop))
	const replaced = R.reduce(
		job.polygons ?? [],
		(mask, polygon) => map([mask, fillPolygon(mask, inCrop(polygon, job.crop))], Math.max),
		crop(readMask(job.replace), job.crop),
	)
	return dilate(replaced, (job.grow - 1) / 2)
}

const fineDetail = (image: Image) => map([image, blur(image, 1.5)], (value, smooth) => value - smooth)

const grain = (image: Image, region: Image) => {
	const fine = fineDetail(image)
	return R.map(COLOR_CHANNELS, (index) => deviation(masked(planeAt(fine, index), region)))
}

/** Seeded noise topping the generated area's grain up to the photo's. */
const addGrain = (reference: Image, generated: Image, keep: Image) => {
	const wanted = grain(reference, keep)
	const present = grain(generated, invert(keep))
	const stream = random(3)
	return stack(
		R.map(COLOR_CHANNELS, (index) => {
			const missing = Math.sqrt(Math.max(wanted[index] ** 2 - present[index] ** 2, 0))
			return map([channel(generated, index), noise(generated, stream)], (value, sample) => value + sample * missing)
		}),
	)
}

/** Where the generator left the photo alone: low-frequency match, never the replaced area; eroded so the blend band stays inside it. */
const agreement = (reference: Image, generated: Image, replaced: Image) => {
	const difference = map([reference, generated], (from, to) => from - to)
	const matching = map([average(map([blur(difference, 4)], Math.abs))], (value) => (value < 12 ? 1 : 0))
	const unreplaced = map([close(open(matching, 15), 15), replaced], (inside, isReplaced) => inside * (1 - isReplaced))
	return erode(unreplaced, 15)
}

/** Writes the crop to send the generator; returns its path. */
export const upload = (job: Job, directory: string) => {
	const path = outputPath(directory, `${job.name}-upload.jpg`)
	write(path, cropOf(job), ['-quality', 95, '-sampling-factor', '4:2:0'])
	return path
}

/** Folds the generator's `file` back into the source: registered, tone-matched, grained, and blended only where it changed; returns a summary. */
export const merge = (job: Job, file: string, directory: string) => {
	const [x, y] = job.crop
	const size = sizeOf(job.crop)
	const source = read(job.source)
	const reference = crop(source, job.crop)
	const native = read(file)
	const raw = map([resize(native, size, 'lanczos')], (value) => Math.round(clamp(value, 0, 255)))
	const replaced = replaceMask(job)
	const rough = register(reference, raw, { known: erodeSquare(invert(replaced), 61) })
	const { aligned, matrix } = register(reference, raw, { known: agreement(reference, rough.aligned, replaced) })
	const keep = agreement(reference, aligned, replaced)
	const toned = matchTone(reference, aligned, keep)
	const generated = job.recolor ? restoreDetail(reference, toned, native) : addGrain(reference, toned, keep)

	const protect = fillPolygon(size, inCrop(job.protect, job.crop))
	const clearOfReplaced = map([distance(invert(replaceMask({ ...job, grow: 1 })))], (value) => clamp(value / 15))
	const kept = map([blur(keep, 6), blur(dilateSquare(protect, 37), 6), protect], Math.max)
	const original = map([kept, clearOfReplaced], (value, clear) => value * clear)
	const face = masked(planeAt(original), protect)

	const stem = parse(file).name
	const out = outputPath(directory, `${stem}-merged.png`)
	write(out, paste(source, map([lerp(generated, reference, original)], Math.floor), [x, y]))
	writeMask(join(directory, `keep-${stem}.png`), original)
	const rounded = R.map(matrix, (value) => Math.round(value * 1e4) / 1e4)
	const touched = face.filter((value) => value < 0.999).length
	return `${stem}: warp ${JSON.stringify(R.chunk(rounded, 3))}, face pixels touched by the generator: ${touched} of ${face.length} -> ${out}`
}

/** Google's polynomial fit of the Turbo colormap: per RGB channel, coefficients of t⁰…t⁵. */
const TURBO = [
	[0.13572138, 4.6153926, -42.66032258, 132.13108234, -152.94239396, 59.28637943],
	[0.09140261, 2.19418839, 4.84296658, -14.18503333, 4.27729857, 2.82956604],
	[0.1066733, 12.64194608, -60.58204836, 110.36276771, -89.90310912, 27.34824973],
] as const

const blurredLab = (image: Image) => toLab(blur(image, 1))

/** How much the generator changed the face, at the generator's native size: feature motion left after best alignment, color shift, detail kept; returns the report. */
export const diff = (job: Job, file: string, directory: string) => {
	const [x, y, width, height] = job.crop
	const generated = read(file)
	const scale = generated.height / height
	const reference = map([resize(cropOf(job), generated, 'area')], Math.round)
	const [faceX, faceY, faceWidth, faceHeight] = job.face
	const [left, top, right, bottom] = R.map(
		[faceX - x, faceY - y, faceX + faceWidth - x, faceY + faceHeight - y] as const,
		(value) => Math.trunc(value * scale),
	)
	const inBox = paste(blank(generated), blank({ width: right - left, height: bottom - top }, 1, 1), [left, top])
	const face = map([inBox, resize(replaceMask(job), generated, 'linear')], (boxed, replaced) =>
		boxed && replaced < 0.5 ? 1 : 0,
	)
	const registered = register(reference, generated, { known: face, factor: 1 })
	const aligned = map([registered.aligned], (value) => Math.round(clamp(value, 0, 255)))
	const [xFromX, xFromY, xOffset, yFromX, yFromY, yOffset] = registered.matrix
	const flow = opticalFlow(luma(reference), luma(aligned))
	const motion = map([channel(flow, 0), channel(flow, 1)], Math.hypot)
	const labDifference = map([blurredLab(aligned), blurredLab(reference)], (after, before) => after - before)
	const toneShift = R.map(COLOR_CHANNELS, (index) => mean(masked(planeAt(labDifference, index), face)))
	const [shiftL, shiftA, shiftB] = toneShift
	const deltaE = map(
		R.map(COLOR_CHANNELS, (index) => channel(labDifference, index)),
		(lightness, a, b) => Math.hypot(lightness - shiftL, a - shiftA, b - shiftB),
	)
	const detail = (image: Image) =>
		deviation(Float32Array.from(R.flatMap(fineDetail(image).planes, (plane) => [...masked(plane, face)])))
	const faceMotion = masked(planeAt(motion), face)
	const faceDeltaE = masked(planeAt(deltaE), face)
	const share = (limit: number) =>
		((faceDeltaE.filter((value) => value > limit).length / faceDeltaE.length) * 100).toFixed(0)

	const pad = Math.floor((right - left) / 4)
	const [boxLeft, boxTop] = [Math.max(left - pad, 0), Math.max(top - pad, 0)]

	const box = (image: Image) => {
		const region = crop(image, [
			boxLeft,
			boxTop,
			Math.min(right + pad, generated.width) - boxLeft,
			Math.min(bottom + pad, generated.height) - boxTop,
		])
		return map([resize(region, { width: 2 * region.width, height: 2 * region.height }, 'cubic')], (value) =>
			clamp(value, 0, 255),
		)
	}

	const background = luma(reference)
	const heat = (values: Image, ceiling: number) =>
		stack(
			R.map(TURBO, (coefficients) =>
				map(
					[background, values],
					(gray, value) =>
						0.35 * gray +
						0.65 * 255 * coefficients.reduceRight((sum, coefficient) => sum * clamp(value / ceiling) + coefficient, 0),
				),
			),
		)
	const panels = R.map([reference, aligned, heat(deltaE, 20), heat(motion, 6)], box)
	const labels = ['original', 'generated, aligned', 'color change dE 0-20', 'feature motion 0-6px']
	const annotations = R.flatMap(labels, (text, index) => ['-annotate', `+${12 + index * panels[0].width}+36`, text])
	const compare = outputPath(directory, `${job.name}-compare.jpg`)
	magick(
		['ppm:-', '+append', '-font', FONT, '-pointsize', 30, '-fill', 'white', ...annotations, '-quality', 92, compare],
		Buffer.concat(R.map(panels, encode)),
	)
	/** Lossless: GIF palettes shift 5–19% of values by more than 6 levels between frames, which reads as change. */
	const flicker = join(directory, `${job.name}-flicker.webp`)
	magick(
		['-delay', 70, '-loop', 0, 'ppm:-', '-define', 'webp:lossless=true', flicker],
		Buffer.concat(R.map(R.take(panels, 2), encode)),
	)

	const faceMotion99 = percentile(faceMotion, 99)
	return [
		`${parse(file).name} (${generated.width}px vs ${width}px uploaded, face ${right - left}px wide)`,
		`  framing: scale ${Math.sqrt(Math.abs(xFromX * yFromY - xFromY * yFromX)).toFixed(3)}, shift [${xOffset.toFixed(1)}, ${yOffset.toFixed(1)}] px`,
		`  feature motion after alignment: median ${percentile(faceMotion, 50).toFixed(1)}px, 95th pct ${percentile(faceMotion, 95).toFixed(1)}px, 99th ${faceMotion99.toFixed(1)}px (= ${((faceMotion99 / (right - left)) * 100).toFixed(1)}% of face width)`,
		`  overall tone shift (Lab L/a/b): [${R.map(toneShift, (value) => value.toFixed(1)).join(', ')}]`,
		`  local color change after tone shift: median dE ${percentile(faceDeltaE, 50).toFixed(1)}; pixels dE>5: ${share(5)}%, dE>10: ${share(10)}%`,
		`  fine detail vs original at same size: ${((detail(aligned) / detail(reference)) * 100).toFixed(0)}%`,
		`  -> ${compare}, ${flicker}`,
	].join('\n')
}
