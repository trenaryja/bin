use rayon::prelude::*;

/// Squared distance standing in for "no background pixel on this line".
const FAR: f64 = 1e20;

pub fn transpose<T: Copy + Send + Sync + Default>(
    grid: &[T],
    width: usize,
    height: usize,
) -> Vec<T> {
    let mut out = vec![T::default(); grid.len()];
    out.par_chunks_mut(height)
        .enumerate()
        .for_each(|(x, column)| {
            for (y, value) in column.iter_mut().enumerate() {
                *value = grid[y * width + x];
            }
        });
    out
}

#[derive(Default)]
struct Envelope {
    values: Vec<f64>,
    vertices: Vec<usize>,
    bounds: Vec<f64>,
}

/// Felzenszwalb–Huttenlocher squared distance along one line, in place.
fn distance_line(line: &mut [f64], envelope: &mut Envelope) {
    let Envelope {
        values,
        vertices,
        bounds,
    } = envelope;
    values.clear();
    values.extend_from_slice(line);
    vertices.resize(line.len(), 0);
    bounds.resize(line.len() + 1, 0.0);
    let crossing = |values: &[f64], position: usize, vertex: usize| {
        let (position_float, vertex_float) = (position as f64, vertex as f64);
        (values[position] + position_float * position_float
            - values[vertex]
            - vertex_float * vertex_float)
            / (2.0 * (position_float - vertex_float))
    };
    let mut top = 0;
    vertices[0] = 0;
    bounds[0] = f64::NEG_INFINITY;
    bounds[1] = f64::INFINITY;
    for i in 1..line.len() {
        while crossing(values, i, vertices[top]) <= bounds[top] {
            top -= 1;
        }
        top += 1;
        vertices[top] = i;
        bounds[top] = crossing(values, i, vertices[top - 1]);
        bounds[top + 1] = f64::INFINITY;
    }
    top = 0;
    for (i, value) in line.iter_mut().enumerate() {
        while bounds[top + 1] < i as f64 {
            top += 1;
        }
        *value = (i as f64 - vertices[top] as f64).powi(2) + values[vertices[top]];
    }
}

/// Exact squared Euclidean distance from each pixel to the nearest pixel where `inside` is false.
fn squared_distance(
    mask: &[f32],
    width: usize,
    height: usize,
    inside: impl Fn(f32) -> bool + Sync,
) -> Vec<f64> {
    let grid: Vec<f64> = mask
        .par_iter()
        .map(|&value| if inside(value) { FAR } else { 0.0 })
        .collect();
    let mut columns = transpose(&grid, width, height);
    columns
        .par_chunks_mut(height)
        .for_each_init(Envelope::default, |envelope, line| {
            distance_line(line, envelope)
        });
    let mut rows = transpose(&columns, height, width);
    rows.par_chunks_mut(width)
        .for_each_init(Envelope::default, |envelope, line| {
            distance_line(line, envelope)
        });
    rows
}

/// Distance from each pixel to the nearest pixel ≤ 0.5 (cv2.distanceTransform).
pub fn distance(mask: &[f32], width: usize, height: usize) -> Vec<f32> {
    squared_distance(mask, width, height, |value| value > 0.5)
        .into_par_iter()
        .map(|squared| squared.sqrt() as f32)
        .collect()
}

/// Binary disc morphology through the distance transform; the disc is every offset within `radius`.
pub fn disc(mask: &[f32], width: usize, height: usize, radius: f64, dilate: bool) -> Vec<f32> {
    let squared = squared_distance(mask, width, height, |value| (value > 0.5) != dilate);
    let within = |squared: f64| (squared.sqrt() as f32) as f64 <= radius;
    squared
        .into_par_iter()
        .map(|squared| if within(squared) == dilate { 1.0 } else { 0.0 })
        .collect()
}

/// Min (or max) over a centered window of `2 * half + 1`, ignoring samples past the ends (van Herk/Gil-Werman).
fn line_extreme(
    source: &[f32],
    out: &mut [f32],
    half: usize,
    dilate: bool,
    scratch: &mut (Vec<f32>, Vec<f32>),
) {
    if half == 0 {
        out.copy_from_slice(source);
        return;
    }
    let (identity, pick): (f32, fn(f32, f32) -> f32) = if dilate {
        (f32::NEG_INFINITY, f32::max)
    } else {
        (f32::INFINITY, f32::min)
    };
    let size = 2 * half + 1;
    let length = (source.len() + 2 * half).div_ceil(size) * size;
    let padded = |i: usize| {
        if i >= half && i - half < source.len() {
            source[i - half]
        } else {
            identity
        }
    };
    let (prefix, suffix) = scratch;
    prefix.resize(length, 0.0);
    suffix.resize(length, 0.0);
    for i in 0..length {
        prefix[i] = if i % size == 0 {
            padded(i)
        } else {
            pick(prefix[i - 1], padded(i))
        };
    }
    for i in (0..length).rev() {
        suffix[i] = if i % size == size - 1 {
            padded(i)
        } else {
            pick(suffix[i + 1], padded(i))
        };
    }
    for (x, value) in out.iter_mut().enumerate() {
        *value = pick(suffix[x], prefix[x + size - 1]);
    }
}

fn rows_extreme(plane: &[f32], width: usize, half: usize, dilate: bool) -> Vec<f32> {
    let mut out = vec![0.0; plane.len()];
    out.par_chunks_mut(width)
        .zip(plane.par_chunks(width))
        .for_each_init(
            || (Vec::new(), Vec::new()),
            |scratch, (row, source)| line_extreme(source, row, half, dilate, scratch),
        );
    out
}

/// Binary morphology with an odd `size` square; pixels > 0.5 are set.
pub fn square(mask: &[f32], width: usize, height: usize, size: usize, dilate: bool) -> Vec<f32> {
    let half = size / 2;
    let horizontal = transpose(&rows_extreme(mask, width, half, dilate), width, height);
    transpose(
        &rows_extreme(&horizontal, height, half, dilate),
        height,
        width,
    )
    .into_par_iter()
    .map(|value| if value > 0.5 { 1.0 } else { 0.0 })
    .collect()
}

/// Largest `half` with `half² + dy²` ≤ `radius²`: the disc row `dy` away from center spans `2 * half + 1`.
fn disc_half_width(radius: f64, dy: isize) -> usize {
    let limit = radius * radius;
    let row = (dy * dy) as f64;
    let mut half = (limit - row).max(0.0).sqrt().floor() as usize;
    while ((half + 1) * (half + 1)) as f64 + row <= limit {
        half += 1;
    }
    while half > 0 && (half * half) as f64 + row > limit {
        half -= 1;
    }
    half
}

/// Grayscale disc erosion or dilation, ignoring samples past the image: one row pass per distinct disc row width.
fn disc_extreme(plane: &[f32], width: usize, height: usize, radius: f64, dilate: bool) -> Vec<f32> {
    let reach = radius.floor() as isize;
    let rows: Vec<(isize, usize)> = (-reach..=reach)
        .map(|dy| (dy, disc_half_width(radius, dy)))
        .collect();
    let pick: fn(f32, f32) -> f32 = if dilate { f32::max } else { f32::min };
    let mut out = vec![
        if dilate {
            f32::NEG_INFINITY
        } else {
            f32::INFINITY
        };
        plane.len()
    ];
    let mut halves: Vec<usize> = rows.iter().map(|&(_, half)| half).collect();
    halves.sort_unstable();
    halves.dedup();
    for half in halves {
        let horizontal = rows_extreme(plane, width, half, dilate);
        let offsets: Vec<isize> = rows
            .iter()
            .filter(|&&(_, other)| other == half)
            .map(|&(dy, _)| dy)
            .collect();
        out.par_chunks_mut(width).enumerate().for_each(|(y, row)| {
            for dy in &offsets {
                let source = y as isize + dy;
                if !(0..height as isize).contains(&source) {
                    continue;
                }
                let source = source as usize * width;
                for (value, &sample) in row.iter_mut().zip(&horizontal[source..source + width]) {
                    *value = pick(*value, sample);
                }
            }
        });
    }
    out
}

/// Disc opening then closing of a 0–1 image, quantized to what thresholding at `levels` evenly spaced levels would give.
pub fn open_close_gray(
    plane: &[f32],
    width: usize,
    height: usize,
    radius: f64,
    levels: usize,
) -> Vec<f32> {
    let closed = [false, true, true, false]
        .into_iter()
        .fold(plane.to_vec(), |image, dilate| {
            disc_extreme(&image, width, height, radius, dilate)
        });
    closed
        .into_par_iter()
        .map(|value| {
            let count = (0..levels)
                .filter(|&level| value as f64 > (level as f64 + 0.5) / levels as f64)
                .count();
            count as f32 / levels as f32
        })
        .collect()
}
