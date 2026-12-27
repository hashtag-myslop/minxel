//! Brush textures: a bitmap mask over each stamp (docs/brush-engine.md §6).
//!
//! A pixel a stamp covers is painted only if the texture says "paint" there.
//! Color still comes from the palette (the brush's color), so a texture
//! holds no colors, only, per texel, a byte: 0 = no paint, 1 = paint. Other
//! values are refused for now: they're reserved for multi-color textures,
//! whose extra values would pick the brush's other color slots.
//!
//! **Modes** decide how a pixel finds its texel (always at the pixel's
//! center; the texture repeats in every direction):
//! - [`TextureMode::Distort`]: the texture is printed on the tip box and
//!   follows the stamp's size, squash and brush rotation.
//! - [`TextureMode::Trim`]: the texture keeps its own pixel scale (`scale`
//!   pixels a texel), centered on each stamp (its corner on whole pixels)
//!   and turned with the brush; the tip cuts a window out of it.
//! - [`TextureMode::Tile`]: the texture is pinned to the canvas (`scale`
//!   pixels a texel, from the top-left corner shifted by the offsets, never
//!   turned by the brush), and strokes reveal it: screentone.
//!
//! In every mode the texture can first be turned a quarter at a time
//! (`turns`, clockwise; owner, 2026-12-27: as the texture editor's
//! "rotate 90°", but per brush). Everything above then sees the turned
//! texture: its width and height swap for odd turns, and tile offsets
//! count the turned texture's texels.
//!
//! In every mode the tip's *inner* rotation leaves the texture alone: it
//! turns the tip, so it changes the shape the texture is cut into (owner,
//! 2026-12-27).

use serde::{Deserialize, Serialize};

use super::geometry::{Affine, Vec2};

/// Widest and tallest a texture may be, in texels.
pub const MAX_TEXTURE_SIDE: u32 = 512;
/// Most pixels one texel may cover (trim and tile modes).
pub const MAX_TEXTURE_SCALE: u32 = 64;

/// A brush texture. Field names are camelCase in JSON.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Texture {
    /// Size in texels, 1 to [`MAX_TEXTURE_SIDE`] each way.
    pub width: u32,
    pub height: u32,
    /// One byte a texel, row by row from the top-left: 0 = no paint,
    /// 1 = paint. In JSON, base64 (a JSON array of numbers would be several
    /// times bigger, and slow to read for big textures).
    #[serde(with = "base64_bytes")]
    pub texels: Vec<u8>,
    #[serde(default)]
    pub mode: TextureMode,
    /// Pixels a texel covers, each way, in trim and tile modes: a whole
    /// number, so texels stay crisp. (Distort sizes the texture with the
    /// brush instead, and ignores this.)
    #[serde(default = "one")]
    pub scale: u32,
    /// Quarter turns clockwise, 0 to 3, applied to the texture before it's
    /// laid on (any mode).
    #[serde(default, skip_serializing_if = "is_zero")]
    pub turns: u8,
    /// Tile mode: the pattern's shift right and down, in whole texels of
    /// the (turned) texture (owner, 2026-12-27: a 5-wide texture shifts up
    /// to 5 either way; past its own size it only repeats, so any value up
    /// to [`MAX_TEXTURE_SIDE`] is taken, and resizing a texture never
    /// makes a brush's offset invalid). Other modes ignore them.
    #[serde(default, skip_serializing_if = "is_zero_i32")]
    pub offset_x: i32,
    #[serde(default, skip_serializing_if = "is_zero_i32")]
    pub offset_y: i32,
}

/// One painted texel, laid on with every option at its default: a texture
/// that changes nothing (tests fill in what they care about with `..`).
impl Default for Texture {
    fn default() -> Self {
        Texture {
            width: 1,
            height: 1,
            texels: vec![1],
            mode: TextureMode::default(),
            scale: 1,
            turns: 0,
            offset_x: 0,
            offset_y: 0,
        }
    }
}

fn is_zero(n: &u8) -> bool {
    *n == 0
}

fn is_zero_i32(n: &i32) -> bool {
    *n == 0
}

fn one() -> u32 {
    1
}

/// How a texture is laid over the stamps: see the module documentation.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum TextureMode {
    #[default]
    Distort,
    Trim,
    Tile,
}

impl Texture {
    /// What's wrong with this texture, if anything (for `Brush::validate`).
    pub(crate) fn problem(&self) -> Option<&'static str> {
        let side = 1..=MAX_TEXTURE_SIDE;
        if !side.contains(&self.width) || !side.contains(&self.height) {
            return Some("a texture must be 1 to 512 texels each way");
        }
        if self.texels.len() != (self.width * self.height) as usize {
            return Some("a texture's texels don't match its width × height");
        }
        if self.texels.iter().any(|&t| t > 1) {
            return Some("texture texels must be 0 or 1 (other values are reserved)");
        }
        if !(1..=MAX_TEXTURE_SCALE).contains(&self.scale) {
            return Some("texture scale must be a whole number from 1 to 64");
        }
        if self.turns > 3 {
            return Some("texture turns must be 0 to 3 (quarter turns)");
        }
        let side = MAX_TEXTURE_SIDE as i32;
        if ![self.offset_x, self.offset_y]
            .iter()
            .all(|o| (-side..=side).contains(o))
        {
            return Some("texture offsets must be −512 to 512 texels");
        }
        None
    }

    /// Size in texels as laid on: width and height swap for odd turns.
    fn turned_size(&self) -> (u32, u32) {
        if self.turns % 2 == 1 {
            (self.height, self.width)
        } else {
            (self.width, self.height)
        }
    }

    /// Whether the texel at texel coordinates `(u, v)` of the *turned*
    /// texture paints. Any real coordinates: the texture repeats, so they
    /// wrap.
    fn paints_at(&self, u: f64, v: f64) -> bool {
        // Back to the stored texture's coordinates: undo the turns. A
        // clockwise quarter turn takes stored (x, y) to (h − y, x) in the
        // turned texture (h: stored height), so the turned (u, v) is stored
        // (v, h − u); two and three turns likewise. (The texture repeats, so
        // these never leave it for long: the wrap below brings them back.)
        let (w, h) = (self.width as f64, self.height as f64);
        let (u, v) = match self.turns {
            1 => (v, h - u),
            2 => (w - u, h - v),
            3 => (w - v, u),
            _ => (u, v),
        };
        // `floor` then a whole-number wrap. The coordinates come from
        // canvas positions (at most a few million texels out), so they fit
        // an i64 easily; `rem_euclid` wraps negatives the right way.
        let wrap = |t: f64, n: u32| (libm::floor(t) as i64).rem_euclid(n as i64) as usize;
        let (x, y) = (wrap(u, self.width), wrap(v, self.height));
        self.texels[y * self.width as usize + x] != 0
    }

    /// The texture as one stamp sees it. `center` is the stamp's center in
    /// pixels, `size` its size (tip box width, before squash), `rotation`
    /// the brush rotation in degrees, `squash` the cage's width and height
    /// multipliers.
    pub(crate) fn for_stamp(
        &self,
        center: Vec2,
        size: f64,
        rotation: f64,
        squash: (f64, f64),
    ) -> StampMask<'_> {
        let (width, height) = self.turned_size();
        let half = Vec2::new(width as f64 / 2.0, height as f64 / 2.0);
        let scale = self.scale as f64;
        // Pressure → size can shrink a stamp to nothing; keep the division
        // below finite (the stamp then paints at most a pixel anyway).
        let size = size.max(1e-6);
        // Each mode's transform from canvas pixels to texel coordinates,
        // built as the inverse of how the texture is placed, step by step
        // (read each chain from the right: it's applied right to left).
        let to_texels = match self.mode {
            TextureMode::Distort => {
                // Placed: texture centered on the tip box (longer side = one
                // tip unit), then squash, brush rotation, size, position.
                let longer = width.max(height) as f64;
                Affine::translation(half)
                    .after(Affine::scaling(longer, longer))
                    .after(Affine::scaling(1.0 / squash.0, 1.0 / squash.1))
                    .after(Affine::rotation(-rotation))
                    .after(Affine::scaling(1.0 / size, 1.0 / size))
                    .after(Affine::translation(center.scale(-1.0)))
            }
            TextureMode::Trim => {
                // Placed: `scale` pixels a texel, centered on the stamp but
                // with its corner on whole pixels (so, unrotated, texel edges
                // are pixel edges, whatever the texture's size: centering
                // on a whole pixel would put an odd-sized texture's edges
                // through pixel centers), turned with the brush about its
                // middle.
                let extent = half.scale(scale);
                let corner = center.sub(extent);
                let corner = Vec2::new(libm::round(corner.x), libm::round(corner.y));
                let origin = corner.add(extent);
                Affine::translation(half)
                    .after(Affine::scaling(1.0 / scale, 1.0 / scale))
                    .after(Affine::rotation(-rotation))
                    .after(Affine::translation(origin.scale(-1.0)))
            }
            // Placed: from the canvas's corner moved by the offsets (whole
            // texels, so whole pixels), `scale` pixels a texel.
            TextureMode::Tile => {
                let shift = Vec2::new(self.offset_x as f64 * scale, self.offset_y as f64 * scale);
                Affine::scaling(1.0 / scale, 1.0 / scale)
                    .after(Affine::translation(shift.scale(-1.0)))
            }
        };
        StampMask {
            texture: self,
            to_texels,
        }
    }
}

/// A texture placed for one stamp: which of the stamp's pixels it paints.
pub(crate) struct StampMask<'a> {
    texture: &'a Texture,
    to_texels: Affine,
}

impl StampMask<'_> {
    /// Whether pixel `(x, y)` is painted (tested at its center).
    pub fn paints(&self, x: i32, y: i32) -> bool {
        let p = self
            .to_texels
            .apply(Vec2::new(x as f64 + 0.5, y as f64 + 0.5));
        self.texture.paints_at(p.x, p.y)
    }

    /// Pass on the parts of row `y`, columns `x0..x1` (end excluded), that
    /// this mask paints, as runs of consecutive pixels. Columns outside
    /// `0..width` (off the canvas) are dropped first, so a huge stamp hanging
    /// off the edge costs nothing there.
    pub fn filter(
        &self,
        y: i32,
        x0: i32,
        x1: i32,
        width: i32,
        mut pass: impl FnMut(i32, i32, i32) -> Result<(), crate::error::Error>,
    ) -> Result<(), crate::error::Error> {
        let (x0, x1) = (x0.max(0), x1.min(width));
        let mut run: Option<i32> = None; // where the current painted run began
        for x in x0..x1 {
            match (self.paints(x, y), run) {
                (true, None) => run = Some(x),
                (false, Some(start)) => {
                    pass(y, start, x)?;
                    run = None;
                }
                _ => {}
            }
        }
        if let Some(start) = run {
            pass(y, start, x1)?;
        }
        Ok(())
    }
}

/// (De)serializing bytes as base64 text (standard alphabet, with `=`
/// padding). Written here rather than pulled in as a dependency: it's
/// small, and the brush format shouldn't hinge on a crate's choices.
mod base64_bytes {
    use serde::{Deserialize, Deserializer, Serializer, de::Error as _};

    const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

    pub fn serialize<S: Serializer>(bytes: &[u8], s: S) -> Result<S::Ok, S::Error> {
        s.serialize_str(&encode(bytes))
    }

    pub fn deserialize<'de, D: Deserializer<'de>>(d: D) -> Result<Vec<u8>, D::Error> {
        let text = String::deserialize(d)?;
        decode(&text).ok_or_else(|| D::Error::custom("texels aren't valid base64"))
    }

    /// Every 3 bytes become 4 characters of 6 bits each; a last group of 1
    /// or 2 bytes is padded with `=`.
    pub fn encode(bytes: &[u8]) -> String {
        let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
        for group in bytes.chunks(3) {
            let b = [
                group[0],
                *group.get(1).unwrap_or(&0),
                *group.get(2).unwrap_or(&0),
            ];
            let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
            for i in 0..4 {
                if i <= group.len() {
                    out.push(ALPHABET[((n >> (18 - 6 * i)) & 63) as usize] as char);
                } else {
                    out.push('=');
                }
            }
        }
        out
    }

    /// The reverse of `encode`. `None` for anything it couldn't have made
    /// (wrong length, a character outside the alphabet, misplaced `=`).
    pub fn decode(text: &str) -> Option<Vec<u8>> {
        let text = text.as_bytes();
        if text.len() % 4 != 0 {
            return None;
        }
        // Each character's 6-bit value, looked up (255: not in the alphabet).
        let mut values = [255u8; 256];
        for (v, &c) in ALPHABET.iter().enumerate() {
            values[c as usize] = v as u8;
        }
        let value = |c: u8| match values[c as usize] {
            255 => None,
            v => Some(v as u32),
        };
        let mut out = Vec::with_capacity(text.len() / 4 * 3);
        for (i, group) in text.chunks(4).enumerate() {
            let last = i == text.len() / 4 - 1;
            // Padding only at the very end, and at most two.
            let pad = group.iter().rev().take_while(|&&c| c == b'=').count();
            if pad > 2 || (pad > 0 && !last) {
                return None;
            }
            let mut n = 0;
            for &c in &group[..4 - pad] {
                n = (n << 6) | value(c)?;
            }
            n <<= 6 * pad as u32;
            let bytes = [(n >> 16) as u8, (n >> 8) as u8, n as u8];
            out.extend_from_slice(&bytes[..3 - pad]);
        }
        Some(out)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn round_trips_every_length() {
            let bytes: Vec<u8> = (0..=255).collect();
            for n in 0..10 {
                let text = encode(&bytes[..n]);
                assert_eq!(text.len() % 4, 0);
                assert_eq!(decode(&text).as_deref(), Some(&bytes[..n]));
            }
            assert_eq!(decode(&encode(&bytes)), Some(bytes));
        }

        #[test]
        fn matches_the_standard() {
            assert_eq!(encode(b"Man"), "TWFu");
            assert_eq!(encode(b"Ma"), "TWE=");
            assert_eq!(encode(b"M"), "TQ==");
        }

        #[test]
        fn refuses_what_it_could_not_have_made() {
            assert_eq!(decode("TWF"), None); // not a multiple of 4
            assert_eq!(decode("TW-u"), None); // outside the alphabet
            assert_eq!(decode("TQ==TWFu"), None); // padding in the middle
            assert_eq!(decode("T==="), None); // too much padding
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A texture from rows of '#' (paint) and '.' (none).
    fn texture(rows: &[&str], mode: TextureMode, scale: u32) -> Texture {
        Texture {
            width: rows[0].len() as u32,
            height: rows.len() as u32,
            texels: rows
                .iter()
                .flat_map(|r| r.bytes().map(|c| (c == b'#') as u8))
                .collect(),
            mode,
            scale,
            ..Texture::default()
        }
    }

    #[test]
    fn tile_mode_is_pinned_to_the_canvas() {
        let t = texture(&["#.", ".#"], TextureMode::Tile, 2);
        // Wherever the stamp is, and however it's turned, the pattern is
        // the canvas's: 2-pixel checker squares from the corner.
        for center in [Vec2::new(0.0, 0.0), Vec2::new(37.3, 5.9)] {
            let mask = t.for_stamp(center, 9.0, 33.0, (1.0, 1.0));
            assert!(mask.paints(0, 0) && mask.paints(1, 1));
            assert!(!mask.paints(2, 0) && !mask.paints(0, 3));
            assert!(mask.paints(4, 4) && mask.paints(-1, -1)); // repeats both ways
        }
    }

    #[test]
    fn trim_mode_centers_on_the_stamp_at_its_own_scale() {
        // A 4×4 texture whose only painted texel is just right of and below
        // the middle. Centered at (10.4, 20.6), its corner (8.4, 18.6)
        // rounds to (8, 19), which puts that texel on pixel (10, 21).
        let t = texture(&["....", "....", "..#.", "...."], TextureMode::Trim, 1);
        let mask = t.for_stamp(Vec2::new(10.4, 20.6), 8.0, 0.0, (1.0, 1.0));
        assert!(mask.paints(10, 21));
        assert!(!mask.paints(11, 21) && !mask.paints(10, 20));
        assert!(mask.paints(14, 25)); // and repeats every 4 pixels
        // Size and squash don't scale it; `scale` does.
        let squashed = t.for_stamp(Vec2::new(10.4, 20.6), 50.0, 0.0, (3.0, 0.2));
        assert!(squashed.paints(10, 21) && !squashed.paints(11, 21));
        let doubled = Texture {
            scale: 2,
            ..t.clone()
        };
        let mask = doubled.for_stamp(Vec2::new(10.0, 20.0), 8.0, 0.0, (1.0, 1.0));
        assert!(mask.paints(10, 20) && mask.paints(11, 21) && !mask.paints(12, 20));
    }

    #[test]
    fn trim_turns_with_the_brush() {
        // Top-left texel painted, centered on (5, 5): pixel (4, 4). A quarter
        // turn clockwise (y down) about the middle takes the top-left
        // quarter to the top-right: pixel (5, 4).
        let t = texture(&["#.", ".."], TextureMode::Trim, 1);
        let upright = t.for_stamp(Vec2::new(5.0, 5.0), 3.0, 0.0, (1.0, 1.0));
        assert!(upright.paints(4, 4) && !upright.paints(5, 4));
        let turned = t.for_stamp(Vec2::new(5.0, 5.0), 3.0, 90.0, (1.0, 1.0));
        assert!(turned.paints(5, 4) && !turned.paints(4, 4));
    }

    #[test]
    fn odd_sized_trim_textures_land_on_whole_pixels() {
        // 3 wide, middle column painted: exactly one pixel column in three,
        // wherever the stamp is.
        let t = texture(&[".#."], TextureMode::Trim, 1);
        for cx in [5.0, 5.5, 5.25] {
            let mask = t.for_stamp(Vec2::new(cx, 5.0), 3.0, 0.0, (1.0, 1.0));
            let painted: Vec<i32> = (0..9).filter(|&x| mask.paints(x, 5)).collect();
            assert_eq!(painted.len(), 3, "center {cx}: {painted:?}");
            assert!(painted.windows(2).all(|w| w[1] - w[0] == 3));
        }
    }

    #[test]
    fn distort_mode_covers_the_tip_box() {
        // Left half painted: on a 10-pixel stamp, the left five pixels.
        let t = texture(&["#.", "#."], TextureMode::Distort, 1);
        let mask = t.for_stamp(Vec2::new(5.0, 5.0), 10.0, 0.0, (1.0, 1.0));
        assert!((0..5).all(|x| mask.paints(x, 5)));
        assert!((5..10).all(|x| !mask.paints(x, 5)));
        // Squashed to half width, the halves are 2.5 pixels each.
        let mask = t.for_stamp(Vec2::new(5.0, 5.0), 10.0, 0.0, (0.5, 1.0));
        assert!(mask.paints(3, 5) && mask.paints(4, 5) && !mask.paints(5, 5));
    }

    #[test]
    fn turns_rotate_the_texture_clockwise_in_every_mode() {
        // "#.." over "...": turned once clockwise it's 2 wide and 3 tall
        // with the paint top-right, then bottom-right, then bottom-left.
        let t = texture(&["#..", "..."], TextureMode::Tile, 1);
        let painted = |turns: u8| -> Vec<(i32, i32)> {
            let t = Texture { turns, ..t.clone() };
            let mask = t.for_stamp(Vec2::new(0.0, 0.0), 1.0, 0.0, (1.0, 1.0));
            let (w, h) = t.turned_size();
            let mut at = Vec::new();
            for y in 0..h as i32 {
                for x in 0..w as i32 {
                    if mask.paints(x, y) {
                        at.push((x, y));
                    }
                }
            }
            at
        };
        assert_eq!(painted(0), vec![(0, 0)]);
        assert_eq!(painted(1), vec![(1, 0)]);
        assert_eq!(painted(2), vec![(2, 1)]);
        assert_eq!(painted(3), vec![(0, 2)]);
        // Distort sizes the box by the turned texture: a 1×2 column turned
        // once is a row, its left half painted.
        let column = Texture {
            turns: 1,
            ..texture(&[".", "#"], TextureMode::Distort, 1)
        };
        let mask = column.for_stamp(Vec2::new(5.0, 5.0), 10.0, 0.0, (1.0, 1.0));
        assert!(mask.paints(2, 5) && !mask.paints(7, 5));
    }

    #[test]
    fn tile_offsets_shift_the_pattern_by_whole_texels() {
        // A 4-wide texture, first texel painted, 2 px a texel: one texel
        // right is 2 px, so the paint moves from pixels 0–1 to 2–3.
        let t = Texture {
            offset_x: 1,
            ..texture(&["#...", "#..."], TextureMode::Tile, 2)
        };
        let mask = t.for_stamp(Vec2::new(0.0, 0.0), 1.0, 0.0, (1.0, 1.0));
        assert!(!mask.paints(1, 0) && mask.paints(2, 0) && mask.paints(3, 0));
        // Down too, and left: −1 texel puts the paint at pixels 6–7.
        let t = Texture {
            offset_x: -1,
            offset_y: 1,
            ..t
        };
        let mask = t.for_stamp(Vec2::new(0.0, 0.0), 1.0, 0.0, (1.0, 1.0));
        assert!(mask.paints(6, 0) && mask.paints(7, 3) && !mask.paints(0, 0));
        // A whole texture's width is back where it started.
        let t = Texture { offset_x: -4, ..t };
        let mask = t.for_stamp(Vec2::new(0.0, 0.0), 1.0, 0.0, (1.0, 1.0));
        assert!(mask.paints(0, 0) && !mask.paints(2, 0));
    }

    #[test]
    fn filter_passes_painted_runs_on_the_canvas() {
        let t = texture(&["##.."], TextureMode::Tile, 1);
        let mask = t.for_stamp(Vec2::new(0.0, 0.0), 1.0, 0.0, (1.0, 1.0));
        let mut runs = Vec::new();
        mask.filter(0, -3, 9, 7, |y, a, b| {
            runs.push((y, a, b));
            Ok(())
        })
        .unwrap();
        // Off-canvas columns (below 0, from 7 on) dropped; runs of "##".
        assert_eq!(runs, vec![(0, 0, 2), (0, 4, 6)]);
    }

    #[test]
    fn problems_are_named() {
        let ok = texture(&["#."], TextureMode::Tile, 1);
        assert_eq!(ok.problem(), None);
        let bad = |t: Texture| t.problem().is_some();
        assert!(bad(Texture {
            width: 0,
            ..ok.clone()
        }));
        assert!(bad(Texture {
            width: 513,
            texels: vec![0; 513],
            ..ok.clone()
        }));
        assert!(bad(Texture {
            texels: vec![1],
            ..ok.clone()
        }));
        assert!(bad(Texture {
            texels: vec![1, 2],
            ..ok.clone()
        }));
        assert!(bad(Texture {
            scale: 0,
            ..ok.clone()
        }));
        assert!(bad(Texture {
            scale: 65,
            ..ok.clone()
        }));
        assert!(bad(Texture {
            turns: 4,
            ..ok.clone()
        }));
        assert!(bad(Texture {
            offset_y: 513,
            ..ok.clone()
        }));
        assert!(bad(Texture {
            offset_x: -513,
            ..ok
        }));
    }

    #[test]
    fn json_uses_base64_texels() {
        let t = texture(&["#.#"], TextureMode::Trim, 3);
        let json = serde_json::to_string(&t).unwrap();
        assert_eq!(
            json,
            r#"{"width":3,"height":1,"texels":"AQAB","mode":"trim","scale":3}"#
        );
        assert_eq!(serde_json::from_str::<Texture>(&json).unwrap(), t);
        // Turns and offsets only when set.
        let turned = Texture {
            turns: 1,
            offset_x: -2,
            ..t
        };
        let json = serde_json::to_string(&turned).unwrap();
        assert!(
            json.ends_with(r#""scale":3,"turns":1,"offsetX":-2}"#),
            "{json}"
        );
        assert_eq!(serde_json::from_str::<Texture>(&json).unwrap(), turned);
    }
}
