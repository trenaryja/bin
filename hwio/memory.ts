/**
 * A camera HAL that grows with every frame streamed until the phone hangs, measured on a Pixel 4 XL (Android 13):
 * - ~3.7 kB per frame to a GPU, CPU or composer consumer (tele 720p: 116 kB/s at 30 fps, 220 at 60); flat to a video-encoder one
 * - Closing the cameras frees none of it; left streaming for hours it held 4 GB, swap ran out, then the phone froze
 * - Pixel 5a, 7 Pro and 10 Pro XL held flat streaming two lenses each (3 min, same session)
 */

/** Prints what `parseMemory` reads: the phone's free memory and swap, and every camera provider process's size (`[.]` keeps pgrep from matching this shell's own command line). */
export const MEMORY_COMMAND =
	'grep -E "^(MemAvailable|SwapFree):" /proc/meminfo; for p in $(pgrep -f "camera[.]provider"); do grep -E "^(VmRSS|VmSwap):" /proc/$p/status; done'

/** What a phone has left (available memory plus free swap), and what its camera HAL holds (resident plus swapped), in kB. */
export type PhoneMemory = { leftKb: number; cameraKb: number }

/** `MEMORY_COMMAND`'s output; undefined when no camera provider showed up, as on a phone that names it otherwise. */
export const parseMemory = (text: string): PhoneMemory | undefined => {
	const sum = (pattern: RegExp) =>
		text
			.matchAll(pattern)
			.map(([, kb]) => Number(kb))
			.reduce((total, kb) => total + kb, 0)
	const cameraKb = sum(/^Vm(?:RSS|Swap):\s+(\d+) kB/gmu)
	return cameraKb > 0 ? { leftKb: sum(/^(?:MemAvailable|SwapFree):\s+(\d+) kB/gmu), cameraKb } : undefined
}

/** Whether the camera HAL has grown more since `openKb` than the phone has left: trips while half the room it started with is still free, so a reading a minute late lands well before the hang. */
export const leaking = (openKb: number, { leftKb, cameraKb }: PhoneMemory) => cameraKb - openKb > leftKb
