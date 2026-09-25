use rayon::prelude::*;

use crate::filter::{Kernel, pyramid, reflect, resize};

/// Mean of the 3×3 neighborhood around `index`, edges reflected.
fn neighborhood_mean(fill: &[f32], index: usize, width: usize, height: usize) -> f32 {
    let (x, y) = ((index % width) as isize, (index / width) as isize);
    let columns = [reflect(x - 1, width), x as usize, reflect(x + 1, width)];
    let row_mean = |row: isize| {
        let start = reflect(row, height) * width;
        columns
            .iter()
            .map(|&column| fill[start + column])
            .sum::<f32>()
            / 3.0
    };
    (row_mean(y - 1) + row_mean(y) + row_mean(y + 1)) / 3.0
}

/// Smooth fill of pixels where `known` ≤ 0.5: push-pull pyramid start, then Jacobi relaxation toward the Laplace solution.
pub fn harmonic_fill(
    image: &[f32],
    known: &[f32],
    width: usize,
    height: usize,
    iterations: usize,
) -> Vec<f32> {
    let weighted: Vec<f32> = image
        .iter()
        .zip(known)
        .map(|(value, weight)| value * weight)
        .collect();
    let binary: Vec<f32> = known
        .iter()
        .map(|&weight| if weight > 0.5 { 1.0 } else { 0.0 })
        .collect();
    let colors = pyramid(&weighted, width, height, 4);
    let weights = pyramid(&binary, width, height, 4);
    let (coarsest_color, coarsest_weight) =
        (&colors[colors.len() - 1], &weights[weights.len() - 1]);
    let mut fill: Vec<f32> = coarsest_color
        .values
        .iter()
        .zip(&coarsest_weight.values)
        .map(|(value, weight)| value / weight.max(1e-6))
        .collect();
    let (mut fill_width, mut fill_height) = (coarsest_color.width, coarsest_color.height);
    for (color, weight) in colors.iter().zip(&weights).rev().skip(1) {
        let upsampled = resize(
            &fill,
            [fill_width, fill_height, color.width, color.height],
            Kernel::Linear,
        );
        fill = color
            .values
            .iter()
            .zip(&weight.values)
            .zip(&upsampled)
            .map(|((value, amount), coarse)| {
                let clamped = amount.clamp(0.0, 1.0);
                clamped * value / amount.max(1e-6) + (1.0 - clamped) * coarse
            })
            .collect();
        (fill_width, fill_height) = (color.width, color.height);
    }
    let unknown: Vec<usize> = (0..fill.len()).filter(|&i| binary[i] == 0.0).collect();
    for iteration in 0..iterations {
        let updates: Vec<f32> = unknown
            .par_iter()
            .map(|&i| neighborhood_mean(&fill, i, width, height))
            .collect();
        if iteration == 0 {
            for (i, value) in fill
                .iter_mut()
                .enumerate()
                .filter(|&(i, _)| binary[i] != 0.0)
            {
                *value = image[i];
            }
        }
        for (&i, value) in unknown.iter().zip(updates) {
            fill[i] = value;
        }
    }
    fill
}
