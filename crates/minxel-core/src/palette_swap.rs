//! Palette swaps: bringing another palette into a drawing, each of its
//! colors standing in for one of the drawing's (owner, 2026-12-29/31).
//!
//! `Document::swap_palette` makes the swap (one palette undo step, no layer
//! touched). This module suggests which new color each old one becomes, a
//! **mapping** the host shows and lets the user change before swapping:
//!
//! - **nearest** (`MapBy::Nearest`): each old color goes to the new color
//!   that looks closest to it, measured in OKLab, a color space built so
//!   that equal distances look about equally different (plain RGB distance
//!   makes dark colors look closer than they are).
//! - **in order** (`MapBy::Position`): the first old color goes to the
//!   first new one, the second to the second, and so on: for palettes made
//!   in the same order (a day and a night version, say). Old colors past
//!   the end of the new palette fall back to the nearest.
//!
//! Deterministic: the same palettes give the same mapping on every device
//! (libm's math, not the platform's), so a suggestion never differs
//! between a phone and a desktop.

use crate::palette::Rgb;

/// How `suggest_mapping` matches old colors to new ones.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MapBy {
    Nearest,
    Position,
}

/// For each of `old`, the position in `new` of the color it should become
/// (see the module docs). Empty if `new` is empty (there's nothing to
/// become).
pub fn suggest_mapping(old: &[Rgb], new: &[Rgb], by: MapBy) -> Vec<usize> {
    if new.is_empty() {
        return Vec::new();
    }
    let new_lab: Vec<Lab> = new.iter().map(|&c| oklab(c)).collect();
    old.iter()
        .enumerate()
        .map(|(i, &color)| match by {
            MapBy::Position if i < new.len() => i,
            _ => nearest(oklab(color), &new_lab),
        })
        .collect()
}

/// A color in OKLab: lightness and two color axes (green–red, blue–yellow).
#[derive(Clone, Copy)]
struct Lab {
    l: f32,
    a: f32,
    b: f32,
}

/// The position of the color in `candidates` nearest `target` (the first,
/// of equally near ones). `candidates` isn't empty.
fn nearest(target: Lab, candidates: &[Lab]) -> usize {
    let distance = |c: &Lab| {
        let (dl, da, db) = (c.l - target.l, c.a - target.a, c.b - target.b);
        dl * dl + da * da + db * db // (squared: the order is the same)
    };
    let mut best = 0;
    for (i, c) in candidates.iter().enumerate().skip(1) {
        // Strictly nearer: a tie keeps the earlier color.
        if distance(c) < distance(&candidates[best]) {
            best = i;
        }
    }
    best
}

/// `color` in OKLab (Björn Ottosson's, 2020): sRGB to linear light, to the
/// cone-like LMS space, a cube root (how brightness is perceived), then to
/// lightness and color axes. The matrices are his.
fn oklab(color: Rgb) -> Lab {
    let [r, g, b] = [color.r, color.g, color.b].map(linear);
    let l = 0.412_221_46 * r + 0.536_332_55 * g + 0.051_445_995 * b;
    let m = 0.211_903_5 * r + 0.680_699_5 * g + 0.107_396_96 * b;
    let s = 0.088_302_46 * r + 0.281_718_85 * g + 0.629_978_7 * b;
    let [l, m, s] = [l, m, s].map(libm::cbrtf);
    Lab {
        l: 0.210_454_26 * l + 0.793_617_8 * m - 0.004_072_047 * s,
        a: 1.977_998_5 * l - 2.428_592_2 * m + 0.450_593_7 * s,
        b: 0.025_904_037 * l + 0.782_771_77 * m - 0.808_675_77 * s,
    }
}

/// An sRGB channel (0–255) as linear light (0–1): undoing the gamma curve
/// screens use, so the math works on light as it adds up.
fn linear(channel: u8) -> f32 {
    let c = f32::from(channel) / 255.0;
    if c <= 0.040_45 {
        c / 12.92
    } else {
        libm::powf((c + 0.055) / 1.055, 2.4)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rgb(hex: u32) -> Rgb {
        Rgb::from_hex(hex)
    }

    #[test]
    fn nearest_matches_by_look() {
        let new = [rgb(0x000000), rgb(0xffffff), rgb(0xcc2020), rgb(0x2040cc)];
        let old = [
            rgb(0x101010), // near black
            rgb(0xeeeeee), // near white
            rgb(0xff4040), // a red
            rgb(0x3050ff), // a blue
            rgb(0x2040cc), // exactly the blue
        ];
        assert_eq!(suggest_mapping(&old, &new, MapBy::Nearest), [0, 1, 2, 3, 3]);
    }

    #[test]
    fn in_order_falls_back_to_nearest_past_the_end() {
        let new = [rgb(0x000000), rgb(0xffffff)];
        let old = [rgb(0xffffff), rgb(0x000000), rgb(0xf0f0f0)];
        // The first two by position (even though they're each other's
        // nearest), the third, past the end, by look.
        assert_eq!(suggest_mapping(&old, &new, MapBy::Position), [0, 1, 1]);
    }

    #[test]
    fn ties_keep_the_earlier_color_and_empty_is_empty() {
        let new = [rgb(0x808080), rgb(0x808080)];
        assert_eq!(suggest_mapping(&[rgb(0)], &new, MapBy::Nearest), [0]);
        assert!(suggest_mapping(&[rgb(0)], &[], MapBy::Nearest).is_empty());
    }

    #[test]
    fn oklab_is_about_right() {
        // White is lightness 1 with no color, black 0.
        let white = oklab(rgb(0xffffff));
        assert!((white.l - 1.0).abs() < 1e-3 && white.a.abs() < 1e-3 && white.b.abs() < 1e-3);
        assert!(oklab(rgb(0)).l.abs() < 1e-6);
    }
}
