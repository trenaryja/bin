use rayon::prelude::*;

use crate::filter::{BINOMIAL, Kernel, blur, pyramid, resize, round_half_up, separable};

const DERIVATIVE: [f32; 3] = [-0.5, 0.0, 0.5];
const IDENTITY: [f32; 1] = [1.0];
/// Row-major 2×3 slot of each ECC parameter, which run a00, a10, a01, a11, a02, a12.
const PARAMETER_SLOTS: [usize; 6] = [0, 3, 1, 4, 2, 5];
const ECC_ITERATIONS: usize = 300;
const ECC_EPSILON: f64 = 1e-7;
const FLOW_ITERATIONS: usize = 5;
/// Added to the structure tensor's diagonal so flat areas stay put instead of dividing by ~0.
const FLOW_DAMPING: f64 = 1.0;

fn tap(plane: &[f32], width: usize, height: usize, x: isize, y: isize) -> f64 {
    if x < 0 || y < 0 || x as usize >= width || y as usize >= height {
        return 0.0;
    }
    plane[y as usize * width + x as usize] as f64
}

/// Zero outside; clamp the coordinates first for a replicated border.
fn bilinear(plane: &[f32], width: usize, height: usize, x: f64, y: f64) -> f64 {
    let (left, top) = (x.floor(), y.floor());
    let (fraction_x, fraction_y) = (x - left, y - top);
    let sample =
        |dx: isize, dy: isize| tap(plane, width, height, left as isize + dx, top as isize + dy);
    (1.0 - fraction_y) * ((1.0 - fraction_x) * sample(0, 0) + fraction_x * sample(1, 0))
        + fraction_y * ((1.0 - fraction_x) * sample(0, 1) + fraction_x * sample(1, 1))
}

fn dot(first: &[f64; 6], second: &[f64; 6]) -> f64 {
    first.iter().zip(second).map(|(a, b)| a * b).sum()
}

/// Gauss–Jordan without pivoting, safe for a symmetric positive-definite matrix; one solution per right-hand side.
fn solve(matrix: &[[f64; 6]; 6], right_sides: [&[f64; 6]; 2]) -> [[f64; 6]; 2] {
    let mut rows: [[f64; 8]; 6] = std::array::from_fn(|row| {
        std::array::from_fn(|column| match column {
            0..6 => matrix[row][column],
            _ => right_sides[column - 6][row],
        })
    });
    for pivot in 0..6 {
        let divisor = rows[pivot][pivot];
        rows[pivot] = rows[pivot].map(|value| value / divisor);
        let pivot_row = rows[pivot];
        for (index, row) in rows.iter_mut().enumerate() {
            if index == pivot {
                continue;
            }
            let factor = row[pivot];
            for (value, above) in row.iter_mut().zip(pivot_row) {
                *value -= factor * above;
            }
        }
    }
    [0, 1].map(|side| rows.map(|row| row[6 + side]))
}

#[derive(Clone, Copy, Default)]
struct Warped {
    image: f32,
    gradient_x: f32,
    gradient_y: f32,
    inside: bool,
}

#[derive(Default)]
struct Moments {
    count: f64,
    image_sum: f64,
    image_squares: f64,
    template_sum: f64,
    template_squares: f64,
}

impl Moments {
    fn merge(self, other: Self) -> Self {
        Self {
            count: self.count + other.count,
            image_sum: self.image_sum + other.image_sum,
            image_squares: self.image_squares + other.image_squares,
            template_sum: self.template_sum + other.template_sum,
            template_squares: self.template_squares + other.template_squares,
        }
    }
}

/// Gauss–Newton normal equations; the Hessian's lower triangle is filled after the sum.
#[derive(Default)]
struct Normal {
    hessian: [[f64; 6]; 6],
    image_projection: [f64; 6],
    template_projection: [f64; 6],
    correlation: f64,
}

impl Normal {
    fn merge(mut self, other: Self) -> Self {
        for (row, other_row) in self.hessian.iter_mut().zip(other.hessian) {
            for (value, other_value) in row.iter_mut().zip(other_row) {
                *value += other_value;
            }
        }
        for (value, other_value) in self.image_projection.iter_mut().zip(other.image_projection) {
            *value += other_value;
        }
        for (value, other_value) in self
            .template_projection
            .iter_mut()
            .zip(other.template_projection)
        {
            *value += other_value;
        }
        self.correlation += other.correlation;
        self
    }
}

pub enum EccFailure {
    NotANumber = 1,
    Uncorrelated = 2,
}

/// cv2.findTransformECC, MOTION_AFFINE with a 5-tap prefilter: Gauss–Newton on the enhanced correlation coefficient.
/// `mask` marks usable `moving` pixels; returns the row-major 2×3 matrix taking `template` pixels to `moving` ones.
pub fn find_transform_ecc(
    template: &[f32],
    moving: &[f32],
    mask: &[f32],
    width: usize,
    height: usize,
) -> Result<[f64; 6], EccFailure> {
    let smooth = |plane: &[f32]| separable(plane, width, height, &BINOMIAL, &BINOMIAL);
    let reference = smooth(template);
    let image = smooth(moving);
    // cv2 scales the smoothed mask by 0.5/0.95 and rounds, trimming a pixel off its edge.
    let valid: Vec<f32> = smooth(mask)
        .iter()
        .map(|&value| if value > 0.95 { 1.0 } else { 0.0 })
        .collect();
    let gradient = |row_kernel: &[f32], column_kernel: &[f32]| -> Vec<f32> {
        separable(&image, width, height, row_kernel, column_kernel)
            .iter()
            .zip(&valid)
            .map(|(slope, inside)| slope * inside)
            .collect()
    };
    let gradient_x = gradient(&DERIVATIVE, &IDENTITY);
    let gradient_y = gradient(&IDENTITY, &DERIVATIVE);
    let (mut left, mut top, mut right, mut bottom) = (f64::MAX, f64::MAX, f64::MIN, f64::MIN);
    for (i, _) in valid
        .iter()
        .enumerate()
        .filter(|&(_, &inside)| inside != 0.0)
    {
        let (x, y) = ((i % width) as f64, (i / width) as f64);
        (left, top, right, bottom) = (left.min(x), top.min(y), right.max(x), bottom.max(y));
    }

    let mut matrix = [1.0, 0.0, 0.0, 0.0, 1.0, 0.0];
    let mut warped = vec![Warped::default(); width * height];
    let (mut rho, mut last_rho) = (-1.0, -ECC_EPSILON);
    let mut iteration = 0;
    while iteration < ECC_ITERATIONS && (rho - last_rho).abs() >= ECC_EPSILON {
        let [x_from_x, x_from_y, x_offset, y_from_x, y_from_y, y_offset] = matrix;
        let moments = warped
            .par_chunks_mut(width)
            .enumerate()
            .map(|(y, row)| {
                let mut moments = Moments::default();
                for (x, sample) in row.iter_mut().enumerate() {
                    let source_x = x_from_x * x as f64 + x_from_y * y as f64 + x_offset;
                    let source_y = y_from_x * x as f64 + y_from_y * y as f64 + y_offset;
                    *sample = Warped::default();
                    // 2 px past the mask's box, every tap reads zero gradient and no mask
                    if source_x < left - 2.0
                        || source_x > right + 2.0
                        || source_y < top - 2.0
                        || source_y > bottom + 2.0
                    {
                        continue;
                    }
                    // cv2's linear warp snaps to 1/32 px
                    let snapped_x = round_half_up(source_x * 32.0) / 32.0;
                    let snapped_y = round_half_up(source_y * 32.0) / 32.0;
                    let at =
                        |plane: &[f32]| bilinear(plane, width, height, snapped_x, snapped_y) as f32;
                    *sample = Warped {
                        image: at(&image),
                        gradient_x: at(&gradient_x),
                        gradient_y: at(&gradient_y),
                        inside: tap(
                            &valid,
                            width,
                            height,
                            round_half_up(source_x) as isize,
                            round_half_up(source_y) as isize,
                        ) != 0.0,
                    };
                    if !sample.inside {
                        continue;
                    }
                    let template_value = reference[y * width + x] as f64;
                    moments.count += 1.0;
                    moments.image_sum += sample.image as f64;
                    moments.image_squares += (sample.image as f64).powi(2);
                    moments.template_sum += template_value;
                    moments.template_squares += template_value.powi(2);
                }
                moments
            })
            .reduce(Moments::default, Moments::merge);
        let image_mean = moments.image_sum / moments.count;
        let template_mean = moments.template_sum / moments.count;
        let image_norm = (moments.image_squares - moments.count * image_mean.powi(2)).sqrt();
        let template_norm =
            (moments.template_squares - moments.count * template_mean.powi(2)).sqrt();

        let mut normal = warped
            .par_chunks(width)
            .enumerate()
            .map(|(y, row)| {
                let mut normal = Normal::default();
                for (x, sample) in row.iter().enumerate() {
                    if !sample.inside && sample.gradient_x == 0.0 && sample.gradient_y == 0.0 {
                        continue;
                    }
                    // cv2 zero-means only inside the mask; the raw value leaks in through the jacobian at its edge
                    let (image_value, template_value) = if sample.inside {
                        (
                            sample.image as f64 - image_mean,
                            reference[y * width + x] as f64 - template_mean,
                        )
                    } else {
                        (sample.image as f64, 0.0)
                    };
                    let (gradient_x, gradient_y) =
                        (sample.gradient_x as f64, sample.gradient_y as f64);
                    let (x, y) = (x as f64, y as f64);
                    let jacobian = [
                        gradient_x * x,
                        gradient_y * x,
                        gradient_x * y,
                        gradient_y * y,
                        gradient_x,
                        gradient_y,
                    ];
                    normal.correlation += image_value * template_value;
                    for (j, &first) in jacobian.iter().enumerate() {
                        normal.image_projection[j] += first * image_value;
                        normal.template_projection[j] += first * template_value;
                        for (k, &second) in jacobian.iter().enumerate().skip(j) {
                            normal.hessian[j][k] += first * second;
                        }
                    }
                }
                normal
            })
            .reduce(Normal::default, Normal::merge);
        for j in 0..6 {
            for k in 0..j {
                normal.hessian[j][k] = normal.hessian[k][j];
            }
        }

        last_rho = rho;
        rho = normal.correlation / (image_norm * template_norm);
        if rho.is_nan() {
            return Err(EccFailure::NotANumber);
        }
        let [image_solution, template_solution] = solve(
            &normal.hessian,
            [&normal.image_projection, &normal.template_projection],
        );
        let lambda_denominator =
            normal.correlation - dot(&normal.template_projection, &image_solution);
        if lambda_denominator <= 0.0 {
            return Err(EccFailure::Uncorrelated);
        }
        let lambda = (image_norm.powi(2) - dot(&normal.image_projection, &image_solution))
            / lambda_denominator;
        for (j, &slot) in PARAMETER_SLOTS.iter().enumerate() {
            matrix[slot] += lambda * template_solution[j] - image_solution[j];
        }
        iteration += 1;
    }
    Ok(matrix)
}

/// `plane` sampled at each pixel plus its flow, coordinates clamped to the edge.
fn remap(plane: &[f32], width: usize, height: usize, flow_x: &[f32], flow_y: &[f32]) -> Vec<f32> {
    (0..plane.len())
        .into_par_iter()
        .map(|i| {
            let x = ((i % width) as f64 + flow_x[i] as f64).clamp(0.0, (width - 1) as f64);
            let y = ((i / width) as f64 + flow_y[i] as f64).clamp(0.0, (height - 1) as f64);
            bilinear(plane, width, height, x, y) as f32
        })
        .collect()
}

fn product(first: &[f32], second: &[f32]) -> Vec<f32> {
    first.iter().zip(second).map(|(a, b)| a * b).collect()
}

/// Coarse-to-fine dense Lucas–Kanade: per-pixel (dx, dy) with `moving`(p + flow) ≈ `reference`(p).
/// Each level compares the images minus their σ `window` local mean, so a tone shift doesn't read as motion.
pub fn optical_flow(
    reference: &[f32],
    moving: &[f32],
    width: usize,
    height: usize,
    window: f64,
) -> [Vec<f32>; 2] {
    let mut flow = [vec![0.0], vec![0.0]];
    let (mut flow_width, mut flow_height) = (1, 1);
    let levels = pyramid(reference, width, height, 64)
        .into_iter()
        .zip(pyramid(moving, width, height, 64))
        .rev();
    for (fixed_level, moving_level) in levels {
        let (width, height) = (fixed_level.width, fixed_level.height);
        let smooth = |plane: &[f32]| blur(plane, width, height, window);
        let local_detail = |values: &[f32]| {
            values
                .iter()
                .zip(smooth(values))
                .map(|(value, local)| value - local)
                .collect::<Vec<f32>>()
        };
        let fixed = local_detail(&fixed_level.values);
        let target = local_detail(&moving_level.values);
        let scales = [
            width as f64 / flow_width as f64,
            height as f64 / flow_height as f64,
        ];
        let [mut flow_x, mut flow_y] = [0, 1].map(|axis| {
            resize(
                &flow[axis],
                [flow_width, flow_height, width, height],
                Kernel::Linear,
            )
            .iter()
            .map(|&value| (value as f64 * scales[axis]) as f32)
            .collect::<Vec<f32>>()
        });
        let gradient_x = separable(&fixed, width, height, &DERIVATIVE, &IDENTITY);
        let gradient_y = separable(&fixed, width, height, &IDENTITY, &DERIVATIVE);
        let tensor_xx = smooth(&product(&gradient_x, &gradient_x));
        let tensor_xy = smooth(&product(&gradient_x, &gradient_y));
        let tensor_yy = smooth(&product(&gradient_y, &gradient_y));
        for _ in 0..FLOW_ITERATIONS {
            let difference: Vec<f32> = remap(&target, width, height, &flow_x, &flow_y)
                .iter()
                .zip(&fixed)
                .map(|(value, base)| value - base)
                .collect();
            let mismatch_x = smooth(&product(&gradient_x, &difference));
            let mismatch_y = smooth(&product(&gradient_y, &difference));
            flow_x
                .par_iter_mut()
                .zip(&mut flow_y)
                .enumerate()
                .for_each(|(i, (dx, dy))| {
                    let xx = tensor_xx[i] as f64 + FLOW_DAMPING;
                    let yy = tensor_yy[i] as f64 + FLOW_DAMPING;
                    let xy = tensor_xy[i] as f64;
                    let (mismatch_x, mismatch_y) = (mismatch_x[i] as f64, mismatch_y[i] as f64);
                    let determinant = xx * yy - xy.powi(2);
                    *dx = (*dx as f64 - (yy * mismatch_x - xy * mismatch_y) / determinant) as f32;
                    *dy = (*dy as f64 - (xx * mismatch_y - xy * mismatch_x) / determinant) as f32;
                });
        }
        flow = [flow_x, flow_y];
        (flow_width, flow_height) = (width, height);
    }
    flow
}
