import * as R from 'remeda'
import { FONT, magick } from './image'

/** Labeled grid in full-resolution coordinates over a copy scaled by `factor`, for reading positions off a preview. */
export const grid = (source: string, out: string, factor = 0.25) => {
	const size = /^(\d+) (\d+)/.exec(new TextDecoder().decode(magick([source, '-format', '%w %h', 'info:'])))
	if (!size) throw new Error(`${source}: no size`)
	const [width, height] = R.map([size[1], size[2]] as const, (length) => Math.round(Number(length) * factor))
	const step = Math.round(200 * factor)
	const at = (length: number, spacing: number) => R.times(Math.ceil(length / spacing), (i) => i * spacing)
	const lines = [
		...R.map(at(width, step), (x) => `line ${x},0 ${x},${height}`),
		...R.map(at(height, step), (y) => `line 0,${y} ${width},${y}`),
	]
	const labels = R.flatMap(at(width, 2 * step), (x) =>
		R.map(at(height, 2 * step), (y) => `text ${x + 2},${y + 12} '${Math.floor(x / factor)},${Math.floor(y / factor)}'`),
	)
	magick([
		source,
		'-filter',
		'Box',
		'-resize',
		`${width}x${height}!`,
		'-stroke',
		'yellow',
		'-draw',
		lines.join(' '),
		'-stroke',
		'none',
		'-fill',
		'yellow',
		'-font',
		FONT,
		'-pointsize',
		11,
		'-draw',
		labels.join(' '),
		out,
	])
	return out
}
