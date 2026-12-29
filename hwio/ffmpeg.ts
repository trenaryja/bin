import * as R from 'remeda'

/** The owner's own ffmpeg: hwio ships none. */
export const ffmpegPath = () => {
	const path = Bun.which('ffmpeg')
	if (!path) throw new Error('ffmpeg is not on PATH: install it (macOS: brew install ffmpeg)')
	return path
}

/** `{ g: 120 }` as ffmpeg takes it: `-g 120`. */
export const ffmpegArgs = (options: Record<string, string | number>) =>
	R.entries(options).flatMap(([name, value]) => [`-${name}`, String(value)])
