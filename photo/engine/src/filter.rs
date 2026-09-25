use rayon::prelude::*;

/// cv2 BORDER_REFLECT_101.
pub fn reflect(index: isize, length: usize) -> usize {
    let length = length as isize;
    if length == 1 {
        return 0;
    }
    let mut index = index;
    loop {
        if index < 0 {
            index = -index;
        } else if index >= length {
            index = 2 * length - 2 - index;
        } else {
            return index as usize;
        }
    }
}

/// Row of `plane` padded by `radius` reflected pixels on each side.
fn padded_row(plane: &[f32], width: usize, y: usize, radius: usize) -> Vec<f32> {
    (0..width + 2 * radius)
        .map(|x| plane[y * width + reflect(x as isize - radius as isize, width)])
        .collect()
}

/// Separable correlation (cv2.sepFilter2D): `row_kernel` along rows, then `column_kernel` down columns; odd lengths.
pub fn separable(
    plane: &[f32],
    width: usize,
    height: usize,
    row_kernel: &[f32],
    column_kernel: &[f32],
) -> Vec<f32> {
    let radius = row_kernel.len() / 2;
    let mut horizontal = vec![0.0; plane.len()];
    horizontal
        .par_chunks_mut(width)
        .enumerate()
        .for_each(|(y, row)| {
            let line = padded_row(plane, width, y, radius);
            for (x, value) in row.iter_mut().enumerate() {
                *value = row_kernel
                    .iter()
                    .zip(&line[x..])
                    .map(|(weight, sample)| weight * sample)
                    .sum();
            }
        });
    let radius = column_kernel.len() / 2;
    let mut out = vec![0.0; plane.len()];
    out.par_chunks_mut(width).enumerate().for_each(|(y, row)| {
        for (tap, weight) in column_kernel.iter().enumerate() {
            let source = reflect((y + tap) as isize - radius as isize, height) * width;
            for (value, sample) in row.iter_mut().zip(&horizontal[source..source + width]) {
                *value += weight * sample;
            }
        }
    });
    out
}

/// Rows per parallel task in the vertical running sum; each band re-primes its sums.
const BAND: usize = 64;

/// Running-sum box mean of odd `size`.
pub fn box_mean(plane: &[f32], width: usize, height: usize, size: usize) -> Vec<f32> {
    let radius = size / 2;
    let scale = size as f64;
    let mut horizontal = vec![0.0; plane.len()];
    horizontal
        .par_chunks_mut(width)
        .enumerate()
        .for_each(|(y, row)| {
            let line = padded_row(plane, width, y, radius);
            let mut sum: f64 = line[..size - 1].iter().map(|&value| value as f64).sum();
            for (x, value) in row.iter_mut().enumerate() {
                sum += line[x + size - 1] as f64;
                *value = (sum / scale) as f32;
                sum -= line[x] as f64;
            }
        });
    let mut out = vec![0.0; plane.len()];
    out.par_chunks_mut(width * BAND)
        .enumerate()
        .for_each(|(band, rows)| {
            let first = (band * BAND) as isize;
            let mut sums = vec![0.0f64; width];
            for y in first - radius as isize..first + radius as isize {
                let source = reflect(y, height) * width;
                for (sum, &value) in sums.iter_mut().zip(&horizontal[source..source + width]) {
                    *sum += value as f64;
                }
            }
            for (offset, row) in rows.chunks_mut(width).enumerate() {
                let y = first + offset as isize;
                let entering = reflect(y + radius as isize, height) * width;
                let leaving = reflect(y - radius as isize, height) * width;
                for (x, value) in row.iter_mut().enumerate() {
                    sums[x] += horizontal[entering + x] as f64;
                    *value = (sums[x] / scale) as f32;
                    sums[x] -= horizontal[leaving + x] as f64;
                }
            }
        });
    out
}

/// Matches JS `Math.round`, which rounds halves up rather than away from zero.
pub fn round_half_up(value: f64) -> f64 {
    (value + 0.5).floor()
}

fn gaussian_kernel(sigma: f64) -> Vec<f32> {
    let radius = round_half_up(sigma * 4.0).max(1.0) as usize;
    let raw: Vec<f32> = (0..=2 * radius)
        .map(|i| (-(i as f64 - radius as f64).powi(2) / (2.0 * sigma * sigma)).exp() as f32)
        .collect();
    let total: f64 = raw.iter().map(|&value| value as f64).sum();
    raw.iter()
        .map(|&value| (value as f64 / total) as f32)
        .collect()
}

/// Widths of three box passes matching a Gaussian's variance (Kovesi).
fn box_widths(sigma: f64) -> [usize; 3] {
    let ideal = (4.0 * sigma * sigma + 1.0).sqrt().floor() as usize;
    let lower = if ideal % 2 == 1 { ideal } else { ideal - 1 };
    let lower_float = lower as f64;
    let lower_count = round_half_up(
        (12.0 * sigma * sigma - 3.0 * lower_float * lower_float - 12.0 * lower_float - 9.0)
            / (-4.0 * lower_float - 4.0),
    );
    [0.0, 1.0, 2.0].map(|pass| if pass < lower_count { lower } else { lower + 2 })
}

/// Exact kernel below σ 3, three box passes above: an exact kernel costs 8σ taps per pixel.
pub fn blur(plane: &[f32], width: usize, height: usize, sigma: f64) -> Vec<f32> {
    if sigma < 3.0 {
        let kernel = gaussian_kernel(sigma);
        return separable(plane, width, height, &kernel, &kernel);
    }
    box_widths(sigma)
        .iter()
        .fold(plane.to_vec(), |blurred, &size| {
            box_mean(&blurred, width, height, size)
        })
}

/// Blur of `plane` weighted by `weight`: low-weight pixels take their high-weight neighbors' values.
pub fn normalized_blur(
    plane: &[f32],
    weight: &[f32],
    width: usize,
    height: usize,
    sigma: f64,
) -> Vec<f32> {
    let weighted: Vec<f32> = plane
        .iter()
        .zip(weight)
        .map(|(value, amount)| value * amount)
        .collect();
    let sums = blur(&weighted, width, height, sigma);
    let totals = blur(weight, width, height, sigma);
    sums.iter()
        .zip(&totals)
        .map(|(sum, total)| sum / total.max(1e-4))
        .collect()
}

/// Grain strength around each pixel: fine detail (gray minus its σ2 blur), RMS over `sigma`.
pub fn local_grain(gray: &[f32], width: usize, height: usize, sigma: f64) -> Vec<f32> {
    let smooth = blur(gray, width, height, 2.0);
    let detail: Vec<f32> = gray
        .iter()
        .zip(&smooth)
        .map(|(value, soft)| (value - soft).powi(2))
        .collect();
    blur(&detail, width, height, sigma)
        .iter()
        .map(|value| value.sqrt())
        .collect()
}

/// cv2's 5-tap kernel for pyrDown, and for GaussianBlur at size 5, σ 0.
pub const BINOMIAL: [f32; 5] = [1.0 / 16.0, 4.0 / 16.0, 6.0 / 16.0, 4.0 / 16.0, 1.0 / 16.0];

/// cv2.pyrDown: output is ⌈width/2⌉ × ⌈height/2⌉.
pub fn pyr_down(plane: &[f32], width: usize, height: usize) -> Vec<f32> {
    let blurred = separable(plane, width, height, &BINOMIAL, &BINOMIAL);
    let half_width = width.div_ceil(2);
    (0..half_width * height.div_ceil(2))
        .map(|i| blurred[2 * (i / half_width) * width + 2 * (i % half_width)])
        .collect()
}

pub struct Level {
    pub values: Vec<f32>,
    pub width: usize,
    pub height: usize,
}

/// `plane` then successive pyr_down halvings, the last one the first whose short side is ≤ `smallest`.
pub fn pyramid(plane: &[f32], width: usize, height: usize, smallest: usize) -> Vec<Level> {
    let mut levels = vec![Level {
        values: plane.to_vec(),
        width,
        height,
    }];
    while let Some(next) = levels
        .last()
        .filter(|level| level.width.min(level.height) > smallest)
        .map(|level| Level {
            values: pyr_down(&level.values, level.width, level.height),
            width: level.width.div_ceil(2),
            height: level.height.div_ceil(2),
        })
    {
        levels.push(next);
    }
    levels
}

/// Output length of `shrink` along an axis, as JS `Math.round`.
pub fn shrunk(length: usize, factor: usize) -> usize {
    round_half_up(length as f64 / factor as f64) as usize
}

/// cv2.resize at 1/`factor` with INTER_AREA: whole `factor`² blocks, the last row and column of blocks averaging what they cover.
pub fn shrink(plane: &[f32], width: usize, height: usize, factor: usize) -> Vec<f32> {
    let (out_width, out_height) = (shrunk(width, factor), shrunk(height, factor));
    let columns = width.min(out_width * factor);
    let mut out = vec![0.0f32; out_width * out_height];
    out.par_chunks_mut(out_width)
        .enumerate()
        .for_each(|(out_y, row)| {
            let mut counts = vec![0.0f32; out_width];
            for y in out_y * factor..height.min((out_y + 1) * factor) {
                for (x, &value) in plane[y * width..y * width + columns].iter().enumerate() {
                    row[x / factor] += value;
                    counts[x / factor] += 1.0;
                }
            }
            for (value, count) in row.iter_mut().zip(counts) {
                *value /= count;
            }
        });
    out
}

#[derive(Clone, Copy)]
pub enum Kernel {
    Linear,
    Cubic,
    Lanczos,
    /// Averages the covered source span; downscale only.
    Area,
}

impl Kernel {
    pub fn from_code(code: u32) -> Self {
        [Kernel::Linear, Kernel::Cubic, Kernel::Lanczos, Kernel::Area][code as usize]
    }

    fn radius(self) -> usize {
        match self {
            Kernel::Linear => 1,
            Kernel::Cubic => 2,
            Kernel::Lanczos => 4,
            Kernel::Area => 0,
        }
    }

    fn weight(self, x: f64) -> f64 {
        let distance = x.abs();
        let sinc = |x: f64| {
            if x == 0.0 {
                1.0
            } else {
                (std::f64::consts::PI * x).sin() / (std::f64::consts::PI * x)
            }
        };
        match self {
            Kernel::Linear => (1.0 - distance).max(0.0),
            Kernel::Cubic if distance < 1.0 => (1.25 * distance - 2.25) * distance * distance + 1.0,
            Kernel::Cubic if distance < 2.0 => {
                ((-0.75 * distance + 3.75) * distance - 6.0) * distance + 3.0
            }
            Kernel::Lanczos if distance < 4.0 => sinc(x) * sinc(x / 4.0),
            _ => 0.0,
        }
    }
}

/// Taps per output index along one axis, cv2 pixel-center convention.
struct Taps {
    indices: Vec<usize>,
    weights: Vec<f32>,
    count: usize,
}

fn axis_taps(source_length: usize, target_length: usize, kernel: Kernel) -> Taps {
    let scale = source_length as f64 / target_length as f64;
    let radius = kernel.radius() as isize;
    let count = match kernel {
        Kernel::Area => scale.ceil() as usize + 1,
        _ => 2 * radius as usize,
    };
    let mut indices = vec![0; target_length * count];
    let mut weights = vec![0.0f32; target_length * count];
    for target in 0..target_length {
        let center = (target as f64 + 0.5) * scale - 0.5;
        let start = match kernel {
            Kernel::Area => (target as f64 * scale).floor() as isize,
            _ => center.floor() as isize - radius + 1,
        };
        let mut total = 0.0;
        for tap in 0..count {
            let index = start + tap as isize;
            let weight = match kernel {
                Kernel::Area => (((index + 1) as f64).min((target + 1) as f64 * scale)
                    - (index as f64).max(target as f64 * scale))
                .max(0.0),
                _ => kernel.weight(center - index as f64),
            };
            indices[target * count + tap] = index.clamp(0, source_length as isize - 1) as usize;
            weights[target * count + tap] = weight as f32;
            total += weight;
        }
        for weight in &mut weights[target * count..(target + 1) * count] {
            *weight = (*weight as f64 / total) as f32;
        }
    }
    Taps {
        indices,
        weights,
        count,
    }
}

pub fn resize(
    plane: &[f32],
    [source_width, source_height, width, height]: [usize; 4],
    kernel: Kernel,
) -> Vec<f32> {
    let columns = axis_taps(source_width, width, kernel);
    let rows = axis_taps(source_height, height, kernel);
    let mut horizontal = vec![0.0f32; width * source_height];
    horizontal
        .par_chunks_mut(width)
        .enumerate()
        .for_each(|(y, row)| {
            let source = &plane[y * source_width..(y + 1) * source_width];
            for (x, value) in row.iter_mut().enumerate() {
                let taps = x * columns.count..(x + 1) * columns.count;
                *value = columns.indices[taps.clone()]
                    .iter()
                    .zip(&columns.weights[taps])
                    .map(|(&index, weight)| weight * source[index])
                    .sum();
            }
        });
    let mut out = vec![0.0f32; width * height];
    out.par_chunks_mut(width).enumerate().for_each(|(y, row)| {
        for tap in y * rows.count..(y + 1) * rows.count {
            let source = rows.indices[tap] * width;
            for (value, sample) in row.iter_mut().zip(&horizontal[source..source + width]) {
                *value += rows.weights[tap] * sample;
            }
        }
    });
    out
}

/// Subpixel steps per pixel in the warp's weight table, as cv2's INTER_TAB_SIZE.
const WARP_STEPS: usize = 32;

/// Samples `plane` at `inverse` · (x, y, 1) for every output pixel (cv2.warpAffine with WARP_INVERSE_MAP); a constant border reads 0 outside the source, otherwise edges clamp.
pub fn warp(
    plane: &[f32],
    [source_width, source_height, width, height]: [usize; 4],
    inverse: [f64; 6],
    kernel: Kernel,
    constant: bool,
) -> Vec<f32> {
    let radius = kernel.radius() as isize;
    let taps = 2 * radius as usize;
    let table: Vec<f32> = (0..=WARP_STEPS)
        .flat_map(|step| {
            let row: Vec<f64> = (0..taps)
                .map(|tap| {
                    kernel
                        .weight(step as f64 / WARP_STEPS as f64 + radius as f64 - 1.0 - tap as f64)
                })
                .collect();
            let total: f64 = row.iter().sum();
            row.into_iter().map(move |value| (value / total) as f32)
        })
        .collect();
    let [x_from_x, x_from_y, x_offset, y_from_x, y_from_y, y_offset] = inverse;
    let place = |index: isize, length: usize| {
        if (0..length as isize).contains(&index) {
            Some(index as usize)
        } else if constant {
            None
        } else {
            Some(index.clamp(0, length as isize - 1) as usize)
        }
    };
    let mut out = vec![0.0f32; width * height];
    out.par_chunks_mut(width).enumerate().for_each(|(y, row)| {
        for (x, value) in row.iter_mut().enumerate() {
            let source_x = x_from_x * x as f64 + x_from_y * y as f64 + x_offset;
            let source_y = y_from_x * x as f64 + y_from_y * y as f64 + y_offset;
            let left = source_x.floor() as isize;
            let top = source_y.floor() as isize;
            if constant
                && (left + radius < 0
                    || top + radius < 0
                    || left - radius >= source_width as isize
                    || top - radius >= source_height as isize)
            {
                continue;
            }
            let column_weights = &table
                [round_half_up((source_x - left as f64) * WARP_STEPS as f64) as usize * taps..];
            let row_weights = &table
                [round_half_up((source_y - top as f64) * WARP_STEPS as f64) as usize * taps..];
            let columns: Vec<Option<usize>> = (0..taps)
                .map(|tap| place(left - radius + 1 + tap as isize, source_width))
                .collect();
            let mut sum = 0.0;
            for (row_tap, row_weight) in row_weights[..taps].iter().enumerate() {
                let Some(source_row) = place(top - radius + 1 + row_tap as isize, source_height)
                else {
                    continue;
                };
                let line = &plane[source_row * source_width..];
                let row_sum: f64 = columns
                    .iter()
                    .zip(column_weights)
                    .filter_map(|(column, &weight)| {
                        column.map(|column| weight as f64 * line[column] as f64)
                    })
                    .sum();
                sum += *row_weight as f64 * row_sum;
            }
            *value = sum as f32;
        }
    });
    out
}

/// Edge-preserving smoothing over a disc of `radius` (cv2.bilateralFilter).
pub fn bilateral(
    plane: &[f32],
    width: usize,
    height: usize,
    radius: usize,
    sigma_color: f64,
    sigma_space: f64,
) -> Vec<f32> {
    let reach = radius as isize;
    let taps: Vec<(isize, isize, f32)> = (-reach..=reach)
        .flat_map(|dy| (-reach..=reach).map(move |dx| (dx, dy)))
        .filter(|&(dx, dy)| (((dx * dx + dy * dy) as f64).sqrt()) <= radius as f64)
        .map(|(dx, dy)| {
            (
                dx,
                dy,
                (-((dx * dx + dy * dy) as f64) / (2.0 * sigma_space * sigma_space)).exp() as f32,
            )
        })
        .collect();
    let color_scale = (-1.0 / (2.0 * sigma_color * sigma_color)) as f32;
    let columns: Vec<usize> = (-reach..width as isize + reach)
        .map(|x| reflect(x, width))
        .collect();
    let mut out = vec![0.0f32; plane.len()];
    out.par_chunks_mut(width).enumerate().for_each(|(y, row)| {
        let rows: Vec<usize> = (-reach..=reach)
            .map(|dy| reflect(y as isize + dy, height) * width)
            .collect();
        for (x, value) in row.iter_mut().enumerate() {
            let center = plane[y * width + x];
            let (mut sum, mut total) = (0.0f32, 0.0f32);
            for &(dx, dy, space) in &taps {
                let sample = plane
                    [rows[(dy + reach) as usize] + columns[(x as isize + dx + reach) as usize]];
                let weight = space * ((sample - center).powi(2) * color_scale).exp();
                sum += weight * sample;
                total += weight;
            }
            *value = sum / total;
        }
    });
    out
}

/// Color guided filter (He et al.): each `target` plane fitted as a local linear function of the three `guide` planes over a (2·`radius` + 1)² box; values 0–255, `epsilon` on the 0–1 scale.
pub fn guided_filter(
    guide: [&[f32]; 3],
    target: [&[f32]; 3],
    width: usize,
    height: usize,
    radius: usize,
    epsilon: f64,
) -> [Vec<f32>; 3] {
    let mean = |plane: &[f32]| box_mean(plane, width, height, 2 * radius + 1);
    let unit = |plane: &[f32]| {
        plane
            .iter()
            .map(|value| value / 255.0)
            .collect::<Vec<f32>>()
    };
    let product = |first: &[f32], second: &[f32]| {
        first
            .iter()
            .zip(second)
            .map(|(a, b)| a * b)
            .collect::<Vec<f32>>()
    };
    let (guide, target) = (guide.map(unit), target.map(unit));
    let mean_guide = guide.each_ref().map(|plane| mean(plane));
    let mean_target = target.each_ref().map(|plane| mean(plane));
    let pairs: [(usize, usize); 9] = std::array::from_fn(|index| (index / 3, index % 3));
    let guide_products = pairs.map(|(i, j)| mean(&product(&guide[i], &guide[j])));
    let cross_products = pairs.map(|(i, j)| mean(&product(&guide[i], &target[j])));
    let cyclic = |row: usize, column: usize| (row % 3) * 3 + column % 3;
    // Per pixel: 9 gains (guide channel i to target channel j at i·3 + j), then 3 offsets.
    let coefficients: Vec<[f32; 12]> = (0..width * height)
        .into_par_iter()
        .map(|pixel| {
            let variance: [f64; 9] = std::array::from_fn(|index| {
                let (i, j) = pairs[index];
                guide_products[index][pixel] as f64
                    - mean_guide[i][pixel] as f64 * mean_guide[j][pixel] as f64
                    + if i == j { epsilon } else { 0.0 }
            });
            let cofactor: [f64; 9] = std::array::from_fn(|index| {
                let (i, j) = pairs[index];
                variance[cyclic(i + 1, j + 1)] * variance[cyclic(i + 2, j + 2)]
                    - variance[cyclic(i + 1, j + 2)] * variance[cyclic(i + 2, j + 1)]
            });
            let determinant =
                variance[0] * cofactor[0] + variance[1] * cofactor[1] + variance[2] * cofactor[2];
            let mut out = [0.0f32; 12];
            for (index, &(i, j)) in pairs.iter().enumerate() {
                let sum: f64 = (0..3)
                    .map(|k| {
                        cofactor[i * 3 + k]
                            * (cross_products[k * 3 + j][pixel] as f64
                                - mean_guide[k][pixel] as f64 * mean_target[j][pixel] as f64)
                    })
                    .sum();
                out[index] = (sum / determinant) as f32;
            }
            for j in 0..3 {
                out[9 + j] = (0..3).fold(mean_target[j][pixel] as f64, |offset, i| {
                    offset - out[i * 3 + j] as f64 * mean_guide[i][pixel] as f64
                }) as f32;
            }
            out
        })
        .collect();
    let smoothed: Vec<Vec<f32>> = (0..12)
        .map(|index| {
            mean(
                &coefficients
                    .iter()
                    .map(|pixel| pixel[index])
                    .collect::<Vec<f32>>(),
            )
        })
        .collect();
    std::array::from_fn(|j| {
        (0..width * height)
            .into_par_iter()
            .map(|pixel| {
                let fitted: f64 = (0..3)
                    .map(|i| smoothed[i * 3 + j][pixel] as f64 * guide[i][pixel] as f64)
                    .sum();
                (255.0 * (fitted + smoothed[9 + j][pixel] as f64)) as f32
            })
            .collect()
    })
}
