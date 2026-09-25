import { dlopen } from 'bun:ffi'
import library from '../target/release/libphoto.dylib' with { type: 'file' }

const PLANE = ['ptr', 'ptr', 'u32', 'u32'] as const

export const engine = dlopen(library, {
	photo_blur: { args: [...PLANE, 'f64'], returns: 'void' },
	photo_box_blur: { args: [...PLANE, 'u32'], returns: 'void' },
	photo_normalized_blur: { args: ['ptr', 'ptr', 'ptr', 'u32', 'u32', 'f64'], returns: 'void' },
	photo_local_grain: { args: [...PLANE, 'f64'], returns: 'void' },
	photo_pyr_down: { args: PLANE, returns: 'void' },
	photo_resize: { args: ['ptr', 'ptr', 'ptr', 'u32'], returns: 'void' },
	photo_warp: { args: ['ptr', 'ptr', 'ptr', 'ptr', 'u32', 'bool'], returns: 'void' },
	photo_bilateral: { args: [...PLANE, 'u32', 'f64', 'f64'], returns: 'void' },
	photo_distance: { args: PLANE, returns: 'void' },
	photo_disc: { args: [...PLANE, 'f64', 'bool'], returns: 'void' },
	photo_square: { args: [...PLANE, 'u32', 'bool'], returns: 'void' },
	photo_open_close_gray: { args: [...PLANE, 'f64', 'u32'], returns: 'void' },
	photo_harmonic_fill: { args: ['ptr', 'ptr', 'ptr', 'u32', 'u32', 'u32'], returns: 'void' },
	photo_to_lab: { args: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'u32'], returns: 'void' },
	photo_from_lab: { args: ['ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'ptr', 'u32'], returns: 'void' },
	photo_shrink: { args: [...PLANE, 'u32'], returns: 'void' },
	photo_find_transform_ecc: { args: ['ptr', 'ptr', 'ptr', 'ptr', 'u32', 'u32'], returns: 'u32' },
	photo_optical_flow: { args: ['ptr', 'ptr', 'ptr', 'ptr', 'u32', 'u32', 'f64'], returns: 'void' },
	photo_guided_filter: { args: ['ptr', 'ptr', 'ptr', 'u32', 'u32', 'u32', 'f64'], returns: 'void' },
}).symbols
