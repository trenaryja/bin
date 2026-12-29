import * as R from 'remeda'
import { toolPath } from './tools'

/** `{ g: 120 }` as ffmpeg takes it: `-g 120`. */
export const ffmpegArgs = (options: Record<string, string | number>) =>
	R.entries(options).flatMap(([name, value]) => [`-${name}`, String(value)])

/** ffmpeg's names of the formats a camera packs its picture in to fit more down its cable; the rest are raw. */
export const PACKED = ['mjpeg', 'h264', 'hevc']

/** All ffmpeg says when run with `args`: what it lists goes to stdout or stderr by the option. */
export const ffmpegOutput = async (args: readonly string[]) => {
	const child = Bun.spawn([toolPath('ffmpeg'), '-hide_banner', '-nostdin', ...args], {
		stdin: 'ignore',
		stdout: 'pipe',
		stderr: 'pipe',
	})
	return (await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text()])).join('')
}
