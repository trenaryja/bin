//! C ABI for bun:ffi. Planes are row-major f32; callers allocate every output.

mod align;
mod color;
mod fill;
mod filter;
mod morphology;

use std::slice;

use filter::Kernel;

/// Runs `kernel` on the `width` × `height` plane at `source` and copies the result to `out`, which must hold as many values as the kernel returns.
fn plane_op(
    source: *const f32,
    out: *mut f32,
    width: u32,
    height: u32,
    kernel: impl FnOnce(&[f32], usize, usize) -> Vec<f32>,
) {
    let (width, height) = (width as usize, height as usize);
    let result = kernel(
        unsafe { slice::from_raw_parts(source, width * height) },
        width,
        height,
    );
    unsafe { slice::from_raw_parts_mut(out, result.len()) }.copy_from_slice(&result);
}

fn read<'a, T>(pointer: *const T, length: usize) -> &'a [T] {
    unsafe { slice::from_raw_parts(pointer, length) }
}

fn sizes(pointer: *const u32) -> [usize; 4] {
    let sizes = read(pointer, 4);
    [0, 1, 2, 3].map(|i| sizes[i] as usize)
}

#[unsafe(no_mangle)]
extern "C" fn photo_blur(source: *const f32, out: *mut f32, width: u32, height: u32, sigma: f64) {
    plane_op(source, out, width, height, |plane, width, height| {
        filter::blur(plane, width, height, sigma)
    });
}

#[unsafe(no_mangle)]
extern "C" fn photo_box_blur(
    source: *const f32,
    out: *mut f32,
    width: u32,
    height: u32,
    size: u32,
) {
    plane_op(source, out, width, height, |plane, width, height| {
        filter::box_mean(plane, width, height, size as usize)
    });
}

#[unsafe(no_mangle)]
extern "C" fn photo_normalized_blur(
    source: *const f32,
    weight: *const f32,
    out: *mut f32,
    width: u32,
    height: u32,
    sigma: f64,
) {
    plane_op(source, out, width, height, |plane, width, height| {
        filter::normalized_blur(plane, read(weight, plane.len()), width, height, sigma)
    });
}

#[unsafe(no_mangle)]
extern "C" fn photo_local_grain(
    gray: *const f32,
    out: *mut f32,
    width: u32,
    height: u32,
    sigma: f64,
) {
    plane_op(gray, out, width, height, |plane, width, height| {
        filter::local_grain(plane, width, height, sigma)
    });
}

#[unsafe(no_mangle)]
extern "C" fn photo_pyr_down(source: *const f32, out: *mut f32, width: u32, height: u32) {
    plane_op(source, out, width, height, filter::pyr_down);
}

/// `sizes` is [source width, source height, width, height]; `kernel` indexes linear, cubic, lanczos, area.
#[unsafe(no_mangle)]
extern "C" fn photo_resize(source: *const f32, out: *mut f32, sizes: *const u32, kernel: u32) {
    let sizes = self::sizes(sizes);
    plane_op(
        source,
        out,
        sizes[0] as u32,
        sizes[1] as u32,
        |plane, _, _| filter::resize(plane, sizes, Kernel::from_code(kernel)),
    );
}

/// `inverse` holds six affine coefficients mapping output (x, y, 1) to source.
#[unsafe(no_mangle)]
extern "C" fn photo_warp(
    source: *const f32,
    out: *mut f32,
    sizes: *const u32,
    inverse: *const f64,
    kernel: u32,
    constant: bool,
) {
    let sizes = self::sizes(sizes);
    let inverse = read(inverse, 6);
    let inverse = [0, 1, 2, 3, 4, 5].map(|i| inverse[i]);
    plane_op(
        source,
        out,
        sizes[0] as u32,
        sizes[1] as u32,
        |plane, _, _| filter::warp(plane, sizes, inverse, Kernel::from_code(kernel), constant),
    );
}

#[unsafe(no_mangle)]
extern "C" fn photo_bilateral(
    source: *const f32,
    out: *mut f32,
    width: u32,
    height: u32,
    radius: u32,
    sigma_color: f64,
    sigma_space: f64,
) {
    plane_op(source, out, width, height, |plane, width, height| {
        filter::bilateral(
            plane,
            width,
            height,
            radius as usize,
            sigma_color,
            sigma_space,
        )
    });
}

#[unsafe(no_mangle)]
extern "C" fn photo_distance(source: *const f32, out: *mut f32, width: u32, height: u32) {
    plane_op(source, out, width, height, morphology::distance);
}

#[unsafe(no_mangle)]
extern "C" fn photo_disc(
    source: *const f32,
    out: *mut f32,
    width: u32,
    height: u32,
    radius: f64,
    dilate: bool,
) {
    plane_op(source, out, width, height, |plane, width, height| {
        morphology::disc(plane, width, height, radius, dilate)
    });
}

#[unsafe(no_mangle)]
extern "C" fn photo_square(
    source: *const f32,
    out: *mut f32,
    width: u32,
    height: u32,
    size: u32,
    dilate: bool,
) {
    plane_op(source, out, width, height, |plane, width, height| {
        morphology::square(plane, width, height, size as usize, dilate)
    });
}

#[unsafe(no_mangle)]
extern "C" fn photo_open_close_gray(
    source: *const f32,
    out: *mut f32,
    width: u32,
    height: u32,
    radius: f64,
    levels: u32,
) {
    plane_op(source, out, width, height, |plane, width, height| {
        morphology::open_close_gray(plane, width, height, radius, levels as usize)
    });
}

#[unsafe(no_mangle)]
extern "C" fn photo_harmonic_fill(
    source: *const f32,
    known: *const f32,
    out: *mut f32,
    width: u32,
    height: u32,
    iterations: u32,
) {
    plane_op(source, out, width, height, |plane, width, height| {
        fill::harmonic_fill(
            plane,
            read(known, plane.len()),
            width,
            height,
            iterations as usize,
        )
    });
}

/// Converts three planes of `length` values into three others.
fn color_op(
    [first, second, third]: [*const f32; 3],
    [first_out, second_out, third_out]: [*mut f32; 3],
    length: u32,
    convert: fn([&[f32]; 3], [&mut [f32]; 3]),
) {
    let length = length as usize;
    let output = |pointer: *mut f32| unsafe { slice::from_raw_parts_mut(pointer, length) };
    convert(
        [
            read(first, length),
            read(second, length),
            read(third, length),
        ],
        [output(first_out), output(second_out), output(third_out)],
    );
}

#[unsafe(no_mangle)]
extern "C" fn photo_to_lab(
    red: *const f32,
    green: *const f32,
    blue: *const f32,
    lightness: *mut f32,
    a: *mut f32,
    b: *mut f32,
    length: u32,
) {
    color_op([red, green, blue], [lightness, a, b], length, color::to_lab);
}

#[unsafe(no_mangle)]
extern "C" fn photo_from_lab(
    lightness: *const f32,
    a: *const f32,
    b: *const f32,
    red: *mut f32,
    green: *mut f32,
    blue: *mut f32,
    length: u32,
) {
    color_op(
        [lightness, a, b],
        [red, green, blue],
        length,
        color::from_lab,
    );
}

/// `out` holds `shrunk(width, factor)` × `shrunk(height, factor)` values.
#[unsafe(no_mangle)]
extern "C" fn photo_shrink(
    source: *const f32,
    out: *mut f32,
    width: u32,
    height: u32,
    factor: u32,
) {
    plane_op(source, out, width, height, |plane, width, height| {
        filter::shrink(plane, width, height, factor as usize)
    });
}

/// Writes six affine coefficients to `matrix`; returns 0, or an `EccFailure` code.
#[unsafe(no_mangle)]
extern "C" fn photo_find_transform_ecc(
    template: *const f32,
    moving: *const f32,
    mask: *const f32,
    matrix: *mut f64,
    width: u32,
    height: u32,
) -> u32 {
    let (width, height) = (width as usize, height as usize);
    let length = width * height;
    match align::find_transform_ecc(
        read(template, length),
        read(moving, length),
        read(mask, length),
        width,
        height,
    ) {
        Ok(result) => {
            unsafe { slice::from_raw_parts_mut(matrix, 6) }.copy_from_slice(&result);
            0
        }
        Err(failure) => failure as u32,
    }
}

#[unsafe(no_mangle)]
extern "C" fn photo_optical_flow(
    reference: *const f32,
    moving: *const f32,
    flow_x: *mut f32,
    flow_y: *mut f32,
    width: u32,
    height: u32,
    window: f64,
) {
    let (width, height) = (width as usize, height as usize);
    let length = width * height;
    let flow = align::optical_flow(
        read(reference, length),
        read(moving, length),
        width,
        height,
        window,
    );
    for (pointer, plane) in [flow_x, flow_y].into_iter().zip(flow) {
        unsafe { slice::from_raw_parts_mut(pointer, length) }.copy_from_slice(&plane);
    }
}

/// `guide`, `target` and `out` each hold three planes back to back.
#[unsafe(no_mangle)]
extern "C" fn photo_guided_filter(
    guide: *const f32,
    target: *const f32,
    out: *mut f32,
    width: u32,
    height: u32,
    radius: u32,
    epsilon: f64,
) {
    let (width, height) = (width as usize, height as usize);
    let length = width * height;
    let planes = |pointer: *const f32| {
        let values = read(pointer, 3 * length);
        [0, 1, 2].map(|index| &values[index * length..(index + 1) * length])
    };
    let filtered = filter::guided_filter(
        planes(guide),
        planes(target),
        width,
        height,
        radius as usize,
        epsilon,
    );
    unsafe { slice::from_raw_parts_mut(out, 3 * length) }.copy_from_slice(&filtered.concat());
}
