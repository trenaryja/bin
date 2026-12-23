import { compileFunction } from 'node:vm'
import * as R from 'remeda'
import { engine } from './native'

/** An `Image` is a `Size` too: `blank(image)`, `resize(small, large, 'cubic')`. */
export type Size = { width: number; height: number }
/** Planar float image: color planes in 0–255 (RGB), masks one plane in 0–1. */
export type Image = Size & { planes: Float32Array[] }
export type Point = readonly [x: number, y: number]
export type Box = readonly [x: number, y: number, width: number, height: number]
export type Kernel = 'linear' | 'cubic' | 'lanczos'
/** Row-major 2×3 matrix: (x, y) maps to (xFromX·x + xFromY·y + xOffset, yFromX·x + yFromY·y + yOffset). */
export type Affine = readonly [
	xFromX: number,
	xFromY: number,
	xOffset: number,
	yFromX: number,
	yFromY: number,
	yOffset: number,
]

export const COLOR_CHANNELS = [0, 1, 2] as const

export const blank = ({ width, height }: Size, channels = 1, value = 0) => ({
	width,
	height,
	/** Fresh arrays are already 0: `fill(0)` costs ~1 ms per 3900² plane, and every `map` allocates here. */
	planes: R.times(channels, () =>
		value ? new Float32Array(width * height).fill(value) : new Float32Array(width * height),
	),
})

/** Plane `channel` of `image`, or its last plane: single-plane masks and weights apply to every channel. */
export const planeAt = (image: Image, channel = 0) => {
	const plane = image.planes[Math.min(channel, image.planes.length - 1)]
	if (!plane) throw new Error('image has no planes')
	return plane
}

const LOOP_ARGUMENTS = ['p0[i]', 'p0[i], p1[i]', 'p0[i], p1[i], p2[i]', 'p0[i], p1[i], p2[i], p3[i]']
const compile = (arity: number) =>
	compileFunction(`for (let i = 0; i < out.length; i++) out[i] = fn(${LOOP_ARGUMENTS[arity - 1]})`, [
		'fn',
		'out',
		'p0',
		'p1',
		'p2',
		'p3',
	])
const loops = new Map<string, ReturnType<typeof compile>>()

/**
 * One generated loop per callback source, so its call to `fn` sees one callee and the JIT inlines it.
 * - A shared loop sees every callback and goes megamorphic: a 3900² three-plane lerp took 296 ms shared vs 32 ms generated, after ~90 other callbacks.
 * - Exact arity: variadic callbacks like Math.max and R.sum turn padding undefineds into NaN.
 * - `compileFunction`, not `new Function`: JSC caches `new Function` by source, so every same-arity loop shared one body and went megamorphic (Bun 1.4.4: 60 ms vs 9 ms)
 */
const loopFor = (fn: (...values: number[]) => number, arity: number) => {
	const key = `${arity}:${fn.toString()}`
	const cached = loops.get(key)
	if (cached) return cached
	const loop = compile(arity)
	loops.set(key, loop)
	return loop
}

/** Per-pixel `fn` over up to four same-size images; single-plane inputs broadcast across channels. */
export const map = (images: readonly Image[], fn: (...values: number[]) => number) => {
	const [first] = images
	if (!first) throw new Error('map needs an image')
	const loop = loopFor(fn, images.length)
	const out = blank(first, Math.max(...R.map(images, (image) => image.planes.length)))
	for (const [channel, plane] of out.planes.entries())
		Reflect.apply(loop, undefined, [fn, plane, ...R.map(images, (image) => planeAt(image, channel))])
	return out
}

/** magick's default font lookup fails here; name one. */
export const FONT = '/System/Library/Fonts/Menlo.ttc'

export const magick = (args: readonly (string | number)[], input?: Uint8Array) => {
	const result = Bun.spawnSync(['magick', ...R.map(args, String)], { stdin: input })
	if (!result.success) throw new Error(`magick ${args.join(' ')}\n${result.stderr.toString()}`)
	return result.stdout
}

/** Parses the 8-bit PPM/PGM that `magick … ppm:-` / `pgm:-` prints. */
export const decode = (bytes: Uint8Array) => {
	const header = /^P([56])\s+(\d+)\s+(\d+)\s+255\s/.exec(new TextDecoder().decode(bytes.subarray(0, 50)))
	if (!header) throw new Error('expected 8-bit PPM/PGM')
	const channels = header[1] === '6' ? 3 : 1
	const image = blank({ width: Number(header[2]), height: Number(header[3]) }, channels)
	for (const [channel, plane] of image.planes.entries())
		for (let i = 0, offset = header[0].length + channel; i < plane.length; i++, offset += channels)
			plane[i] = bytes[offset] ?? 0
	return image
}

export const encode = ({ width, height, planes }: Image) => {
	const header = new TextEncoder().encode(`P${planes.length === 3 ? 6 : 5}\n${width} ${height}\n255\n`)
	const bytes = new Uint8ClampedArray(header.length + width * height * planes.length)
	bytes.set(header)
	for (const [channel, plane] of planes.entries())
		for (let i = 0, offset = header.length + channel; i < plane.length; i++, offset += planes.length)
			bytes[offset] = plane[i] ?? 0
	return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)
}

/** `-strip`: a source comment (gifski writes one) lands in the PPM header and breaks `decode`. */
export const read = (path: string) => decode(magick([path, '-strip', '-depth', 8, 'ppm:-']))
export const readMask = (path: string) =>
	map([decode(magick([path, '-strip', '-colorspace', 'gray', '-depth', 8, 'pgm:-']))], (value) => value / 255)
/**
 * `args` land between input and output: `-quality 95`, `-resize 50%`.
 * - PNG defaults to zlib level 1: a 3900² render encodes in 0.55 s vs 2.7 s at magick's default, 11% larger, same pixels.
 */
export const write = (path: string, image: Image, args: readonly (string | number)[] = []) =>
	magick(['-', '-define', 'png:compression-level=1', ...args, path], encode(image))
export const writeMask = (path: string, mask: Image) =>
	write(
		path,
		map([mask], (value) => value * 255),
	)

export const perPlane = (image: Image, fn: (plane: Float32Array) => Float32Array) => ({
	...image,
	planes: R.map(image.planes, fn),
})
export const channel = (image: Image, index: number) => ({ ...image, planes: image.planes.slice(index, index + 1) })
export const stack = (images: readonly [Image, ...Image[]]) => ({
	...images[0],
	planes: R.flatMap(images, (image) => image.planes),
})
export const average = (image: Image) =>
	map(
		R.times(image.planes.length, (index) => channel(image, index)),
		(...values) => R.sum(values) / values.length,
	)
/** Rec. 601 luma of an RGB image. */
export const luma = (image: Image) =>
	map(
		R.map(COLOR_CHANNELS, (index) => channel(image, index)),
		(red, green, blue) => 0.299 * red + 0.587 * green + 0.114 * blue,
	)
export const clamp = (value: number, low = 0, high = 1) => Math.min(Math.max(value, low), high)
export const lerp = (from: Image, to: Image, weight: Image) =>
	map([from, to, weight], (start, end, amount) => start + (end - start) * amount)
export const threshold = (image: Image, level = 0.5) => map([image], (value) => (value > level ? 1 : 0))
export const invert = (mask: Image) => map([mask], (value) => 1 - value)
export const hex = (color: string) => R.map([1, 3, 5], (offset) => Number.parseInt(color.slice(offset, offset + 2), 16))

export const crop = (image: Image, [x, y, width, height]: Box) =>
	perPlane({ ...image, width, height }, (plane) => {
		const out = new Float32Array(width * height)
		for (let row = 0; row < height; row++)
			out.set(plane.subarray((y + row) * image.width + x, (y + row) * image.width + x + width), row * width)
		return out
	})

export const paste = (target: Image, source: Image, [x, y]: Point) => ({
	...target,
	planes: target.planes.map((plane, index) => {
		const out = new Float32Array(plane)
		for (let row = 0; row < source.height; row++)
			out.set(
				planeAt(source, index).subarray(row * source.width, (row + 1) * source.width),
				(y + row) * target.width + x,
			)
		return out
	}),
})

/** Every plane through an engine kernel into a fresh plane of `size`. */
const native = (
	image: Image,
	kernel: (plane: Float32Array, out: Float32Array, index: number) => void,
	{ width, height }: Size = image,
) => ({
	width,
	height,
	planes: R.map(image.planes, (plane, index) => {
		const out = new Float32Array(width * height)
		kernel(plane, out, index)
		return out
	}),
})

/** Edges reflect as cv2 BORDER_REFLECT_101 throughout. */
export const boxBlur = (image: Image, size: number) =>
	native(image, (plane, out) => engine.photo_box_blur(plane, out, image.width, image.height, size))
export const blur = (image: Image, sigma: number) =>
	native(image, (plane, out) => engine.photo_blur(plane, out, image.width, image.height, sigma))

/** Blur of `image` weighted by `weight`: low-weight pixels take their high-weight neighbors' values. */
export const normalizedBlur = (image: Image, weight: Image, sigma: number) =>
	native(image, (plane, out, index) =>
		engine.photo_normalized_blur(plane, planeAt(weight, index), out, image.width, image.height, sigma),
	)

/** Order of the engine's `Kernel::from_code`. */
const KERNEL_CODES = { linear: 0, cubic: 1, lanczos: 2, area: 3 } as const
const resampleSizes = (image: Image, { width, height }: Size) =>
	Uint32Array.of(image.width, image.height, width, height)

/** cv2.resize pixel-center convention; `area` for shrinking. */
export const resize = (image: Image, size: Size, kernel: Kernel | 'area') =>
	native(image, (plane, out) => engine.photo_resize(plane, out, resampleSizes(image, size), KERNEL_CODES[kernel]), size)

/** cv2.pyrDown. */
export const pyrDown = (image: Image) =>
	native(image, (plane, out) => engine.photo_pyr_down(plane, out, image.width, image.height), {
		width: Math.ceil(image.width / 2),
		height: Math.ceil(image.height / 2),
	})

/** cv2.resize at 1/`factor` with INTER_AREA: whole blocks and a partial last one; `resize(…, 'area')` would stretch blocks to fit the rounded size. */
export const shrink = (image: Image, factor: number) =>
	native(image, (plane, out) => engine.photo_shrink(plane, out, image.width, image.height, factor), {
		width: Math.round(image.width / factor),
		height: Math.round(image.height / factor),
	})

/** Samples `image` at `inverse` · (x, y, 1) for every output pixel (cv2.warpAffine with WARP_INVERSE_MAP); `constant` reads 0 outside the source, `replicate` clamps. */
export const warp = (
	image: Image,
	inverse: Affine,
	{
		size = image,
		kernel = 'cubic',
		border = 'replicate',
	}: { size?: Size; kernel?: Kernel; border?: 'replicate' | 'constant' } = {},
) =>
	native(
		image,
		(plane, out) =>
			engine.photo_warp(
				plane,
				out,
				resampleSizes(image, size),
				Float64Array.from(inverse),
				KERNEL_CODES[kernel],
				border === 'constant',
			),
		size,
	)

/** Exact Euclidean distance from each pixel to the nearest pixel ≤ 0.5 (cv2.distanceTransform). */
export const distance = (mask: Image) =>
	native(mask, (plane, out) => engine.photo_distance(plane, out, mask.width, mask.height))

const disc = (mask: Image, radius: number, dilate: boolean) =>
	native(mask, (plane, out) => engine.photo_disc(plane, out, mask.width, mask.height, radius, dilate))
const square = (mask: Image, size: number, dilate: boolean) =>
	native(mask, (plane, out) => engine.photo_square(plane, out, mask.width, mask.height, size, dilate))

/** Binary morphology with a disc of `radius`; pixels > 0.5 are set. */
export const dilate = (mask: Image, radius: number) => disc(mask, radius, true)
export const erode = (mask: Image, radius: number) => disc(mask, radius, false)
export const open = (mask: Image, radius: number) => dilate(erode(mask, radius), radius)
export const close = (mask: Image, radius: number) => erode(dilate(mask, radius), radius)
/** Binary morphology with an odd `size` square. */
export const dilateSquare = (mask: Image, size: number) => square(mask, size, true)
export const erodeSquare = (mask: Image, size: number) => square(mask, size, false)

/** Disc opening then closing of a 0–1 image, quantized to `levels` steps. */
export const openCloseGray = (image: Image, radius: number, levels = 32) =>
	native(image, (plane, out) => engine.photo_open_close_gray(plane, out, image.width, image.height, radius, levels))

const OFFSETS = R.flatMap([-1, 0, 1], (dy) => R.map([-1, 0, 1], (dx) => [dx, dy] as const))
const NEIGHBORS = {
	4: R.filter(OFFSETS, ([dx, dy]) => Math.abs(dx) + Math.abs(dy) === 1),
	8: R.filter(OFFSETS, ([dx, dy]) => dx !== 0 || dy !== 0),
}

const UNLABELED = -1

/** Labels 1…count over pixels > 0.5, with each label's pixel count at `sizes[label]`; 0 is background. */
export const components = (mask: Image, connectivity: 4 | 8 = 8) => {
	const { width, height } = mask
	const labels = Int32Array.from(planeAt(mask), (value) => (value > 0.5 ? UNLABELED : 0))
	const sizes = [0]
	const neighbors = NEIGHBORS[connectivity]

	for (let start = 0; start < labels.length; start++) {
		if (labels[start] !== UNLABELED) continue
		const label = sizes.length
		labels[start] = label
		const pending = [start]
		let size = 0

		for (let index = pending.pop(); index !== undefined; index = pending.pop()) {
			size++
			const x = index % width
			const y = (index - x) / width

			for (const [dx, dy] of neighbors) {
				if (x + dx < 0 || y + dy < 0 || x + dx >= width || y + dy >= height) continue
				const neighbor = index + dy * width + dx
				if (labels[neighbor] !== UNLABELED) continue
				labels[neighbor] = label
				pending.push(neighbor)
			}
		}

		sizes.push(size)
	}

	return { labels, sizes, count: sizes.length - 1 }
}

/** Keeps the components `keep(size)` accepts. */
export const filterComponents = (mask: Image, keep: (size: number) => boolean, connectivity: 4 | 8 = 8) => {
	const { labels, sizes } = components(mask, connectivity)
	const kept = R.map(sizes, (size, label) => (label > 0 && keep(size) ? 1 : 0))
	return { ...mask, planes: [Float32Array.from(labels, (label) => kept[label] ?? 0)] }
}

/** Fills 4-connected background regions that don't touch the border and are under `maxArea`. */
export const fillHoles = (mask: Image, maxArea = Infinity) => {
	const { width } = mask
	const { labels, sizes } = components(invert(threshold(mask)), 4)
	const border = new Set(
		labels.filter((_, i) => i < width || i >= labels.length - width || i % width === 0 || i % width === width - 1),
	)
	/** Label 0 is the mask itself: the components are of its complement. */
	const filled = R.map(sizes, (size, label) => (label === 0 || (!border.has(label) && size < maxArea) ? 1 : 0))
	return { ...mask, planes: [Float32Array.from(labels, (label) => filled[label] ?? 0)] }
}

/** Even-odd scanline fill at pixel centers. */
export const fillPolygon = ({ width, height }: Size, points: readonly Point[]) => {
	const plane = new Float32Array(width * height)
	const edges = R.zip(points, [...R.drop(points, 1), ...R.take(points, 1)])

	for (let y = 0; y < height; y++) {
		const crossings = R.sort(
			R.filter(
				R.map(edges, ([[startX, startY], [endX, endY]]) =>
					startY <= y === endY <= y ? NaN : startX + ((y - startY) * (endX - startX)) / (endY - startY),
				),
				(x) => !Number.isNaN(x),
			),
			(a, b) => a - b,
		)
		for (const [start, end = -Infinity] of R.chunk(crossings, 2))
			plane.fill(1, y * width + Math.max(0, Math.ceil(start)), y * width + Math.min(width - 1, Math.floor(end)) + 1)
	}

	return { width, height, planes: [plane] }
}

const convertColor = (image: Image, convert: typeof engine.photo_to_lab) => {
	const out = blank(image, 3)
	convert(
		...R.map(COLOR_CHANNELS, (index) => planeAt(image, index)),
		...R.map(COLOR_CHANNELS, (index) => planeAt(out, index)),
		image.width * image.height,
	)
	return out
}

/** sRGB to CIE L* (0–100), a*, b* under D65, as cv2.COLOR_RGB2Lab. */
export const toLab = (image: Image) => convertColor(image, engine.photo_to_lab)
export const fromLab = (image: Image) => convertColor(image, engine.photo_from_lab)

/** Edge-preserving smoothing over a disc of `radius` (cv2.bilateralFilter). */
export const bilateral = (
	image: Image,
	{ radius, sigmaColor, sigmaSpace }: { radius: number; sigmaColor: number; sigmaSpace: number },
) =>
	native(image, (plane, out) =>
		engine.photo_bilateral(plane, out, image.width, image.height, radius, sigmaColor, sigmaSpace),
	)

/** Color guided filter (He et al.): `target` fitted as a local linear function of the RGB `guide` over a (2·`radius` + 1)² box; `epsilon` on the 0–1 scale. */
export const guidedFilter = (guide: Image, target: Image, { radius, epsilon }: { radius: number; epsilon: number }) => {
	const length = guide.width * guide.height

	const packed = (image: Image) => {
		const values = new Float32Array(3 * length)
		for (const index of COLOR_CHANNELS) values.set(planeAt(image, index), index * length)
		return values
	}

	const out = new Float32Array(3 * length)
	engine.photo_guided_filter(packed(guide), packed(target), out, guide.width, guide.height, radius, epsilon)
	return { ...guide, planes: R.map(COLOR_CHANNELS, (index) => out.subarray(index * length, (index + 1) * length)) }
}

/** Grain strength around each pixel: fine detail (gray minus its σ2 blur), RMS over `sigma`. Film grain on skin and glitter reads ~4–14; clean sky ~1. */
export const localGrain = (image: Image, sigma: number) => {
	const gray = average(image)
	return native(gray, (plane, out) => engine.photo_local_grain(plane, out, gray.width, gray.height, sigma))
}

/** Smooth fill of pixels where `known` ≤ 0.5: push-pull pyramid start, then Jacobi relaxation toward the Laplace solution. */
export const harmonicFill = (image: Image, known: Image, iterations = 300) =>
	native(image, (plane, out, index) =>
		engine.photo_harmonic_fill(plane, planeAt(known, index), out, image.width, image.height, iterations),
	)

const ECC_FAILURES: Record<number, string> = {
	1: 'ECC: NaN encountered',
	2: 'ECC stopped before converging: images uncorrelated or not overlapping',
}

/**
 * cv2.findTransformECC, MOTION_AFFINE with a 5-tap prefilter, on single-plane images.
 * - Fits where `mask` stays above 0.95 after the prefilter; returns the matrix taking `template` pixels to `moving` ones.
 */
export const findTransformECC = (template: Image, moving: Image, mask: Image): Affine => {
	const matrix = new Float64Array(6)
	const failure =
		ECC_FAILURES[
			engine.photo_find_transform_ecc(
				planeAt(template),
				planeAt(moving),
				planeAt(mask),
				matrix,
				template.width,
				template.height,
			)
		]
	if (failure) throw new Error(failure)
	const [xFromX = 1, xFromY = 0, xOffset = 0, yFromX = 0, yFromY = 1, yOffset = 0] = matrix
	return [xFromX, xFromY, xOffset, yFromX, yFromY, yOffset]
}

/**
 * Coarse-to-fine dense Lucas–Kanade on single-plane images: planes (dx, dy) with `moving`(p + flow) ≈ `reference`(p).
 * - `window` σ 8 tracked DIS medium on a 1024 px portrait face (p50/95/99 0.51/1.61/5.64 vs 0.49/1.27/5.39 px); σ 4 read 13.8 px at the 99th, σ 12 read 2.2.
 */
export const opticalFlow = (reference: Image, moving: Image, window = 8) => {
	const flow = blank(reference, 2)
	engine.photo_optical_flow(
		planeAt(reference),
		planeAt(moving),
		planeAt(flow, 0),
		planeAt(flow, 1),
		reference.width,
		reference.height,
		window,
	)
	return flow
}

type Samples = ArrayLike<number> & Iterable<number>

export const mean = (values: Samples) => {
	let sum = 0
	for (const value of values) sum += value
	return sum / values.length
}

export const deviation = (values: Samples) => {
	const center = mean(values)
	let sum = 0
	for (const value of values) sum += (value - center) ** 2
	return Math.sqrt(sum / values.length)
}

/** Linear interpolation between order statistics, as numpy.percentile. */
export const percentile = (values: Samples, percent: number) => {
	const sorted = Float64Array.from(values).toSorted()
	const position = (percent / 100) * (sorted.length - 1)
	const low = Math.floor(position)
	const [below = NaN, above = below] = sorted.subarray(low, low + 2)
	return below + (above - below) * (position - low)
}

/** Values of `plane` where `mask` > 0.5. */
export const masked = (plane: Float32Array, mask: Image) => {
	const inside = planeAt(mask)
	return plane.filter((_, i) => (inside[i] ?? 0) > 0.5)
}

/** Seeded mulberry32 stream. */
export const random = (seed: number) => {
	let state = seed >>> 0
	const uniform = () => {
		state = (state + 0x6d_2b_79_f5) >>> 0
		let mixed = Math.imul(state ^ (state >>> 15), state | 1)
		mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61)
		return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296
	}
	return {
		uniform,
		normal: () => Math.sqrt(-2 * Math.log(1 - uniform())) * Math.cos(2 * Math.PI * uniform()),
		integer: (low: number, high: number) => low + Math.floor(uniform() * (high - low)),
	}
}

export const noise = ({ width, height }: Size, stream: ReturnType<typeof random>) => {
	const plane = new Float32Array(width * height)
	for (let i = 0; i < plane.length; i++) plane[i] = stream.normal()
	return { width, height, planes: [plane] }
}
