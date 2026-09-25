use rayon::prelude::*;

fn to_linear(value: f32) -> f64 {
    let value = value as f64 / 255.0;
    if value <= 0.04045 {
        value / 12.92
    } else {
        ((value + 0.055) / 1.055).powf(2.4)
    }
}

fn to_gamma(value: f64) -> f32 {
    let encoded = if value <= 0.0031308 {
        12.92 * value
    } else {
        1.055 * value.powf(1.0 / 2.4) - 0.055
    };
    (255.0 * encoded.clamp(0.0, 1.0)) as f32
}

fn lab_curve(value: f64) -> f64 {
    if value > 0.008856 {
        value.cbrt()
    } else {
        7.787 * value + 16.0 / 116.0
    }
}

fn lab_curve_inverse(value: f64) -> f64 {
    if value > 0.206893 {
        value.powi(3)
    } else {
        (value - 16.0 / 116.0) / 7.787
    }
}

/// sRGB 0–255 to CIE L* (0–100), a*, b* under D65, as cv2.COLOR_RGB2Lab.
pub fn to_lab([red, green, blue]: [&[f32]; 3], [lightness, a, b]: [&mut [f32]; 3]) {
    lightness
        .par_iter_mut()
        .zip(a)
        .zip(b)
        .enumerate()
        .for_each(|(i, ((lightness, a), b))| {
            let (linear_red, linear_green, linear_blue) =
                (to_linear(red[i]), to_linear(green[i]), to_linear(blue[i]));
            let x = lab_curve(
                (0.412453 * linear_red + 0.35758 * linear_green + 0.180423 * linear_blue)
                    / 0.950456,
            );
            let y =
                lab_curve(0.212671 * linear_red + 0.71516 * linear_green + 0.072169 * linear_blue);
            let z = lab_curve(
                (0.019334 * linear_red + 0.119193 * linear_green + 0.950227 * linear_blue)
                    / 1.088754,
            );
            *lightness = (116.0 * y - 16.0) as f32;
            *a = (500.0 * (x - y)) as f32;
            *b = (200.0 * (y - z)) as f32;
        });
}

pub fn from_lab([lightness, a, b]: [&[f32]; 3], [red, green, blue]: [&mut [f32]; 3]) {
    red.par_iter_mut()
        .zip(green)
        .zip(blue)
        .enumerate()
        .for_each(|(i, ((red, green), blue))| {
            let curve_y = (lightness[i].clamp(0.0, 100.0) as f64 + 16.0) / 116.0;
            let x =
                0.950456 * lab_curve_inverse(curve_y + a[i].clamp(-128.0, 127.0) as f64 / 500.0);
            let y = lab_curve_inverse(curve_y);
            let z =
                1.088754 * lab_curve_inverse(curve_y - b[i].clamp(-128.0, 127.0) as f64 / 200.0);
            *red = to_gamma(3.240479 * x - 1.53715 * y - 0.498535 * z);
            *green = to_gamma(-0.969256 * x + 1.875991 * y + 0.041556 * z);
            *blue = to_gamma(0.055648 * x - 0.204043 * y + 1.057311 * z);
        });
}
