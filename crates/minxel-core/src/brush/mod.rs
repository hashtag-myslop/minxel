//! # The brush engine
//!
//! Turns pen input into pixels: deterministically, entirely on the CPU, so
//! the same input always paints the same pixels on every device (replay and
//! sync depend on it). The design is in docs/brush-engine.md.
//!
//! - [`Brush`]: what a brush *is*: tip shape, transform cage, size, spacing,
//!   pressure dynamics and an optional texture. Plain data, serializable to
//!   JSON, owned by the host app (brushes are app-level, not part of
//!   documents).
//! - [`Texture`]: a bitmap mask over the stamps (`texture`).
//! - [`Sample`]: one pen reading.
//! - `stroke`: turns a stream of samples into stamps along a smooth path.
//! - `geometry`: tip outlines → polygons; transforms.
//! - `fill`: polygons → pixel spans.
//!
//! Documents use this through `Document::begin_stroke` / `add_samples` /
//! `end_stroke`.

mod fill;
mod geometry;
pub(crate) mod stroke;
mod texture;

pub use texture::{MAX_TEXTURE_SCALE, MAX_TEXTURE_SIDE, Texture, TextureMode};

use serde::{Deserialize, Serialize};

use crate::error::Error;

/// Version of the brush engine's pixel output. Bumped whenever a change
/// alters which pixels any stroke paints, so recorded strokes can be
/// replayed by the right rules (see docs/brush-engine.md §7).
pub const ENGINE_VERSION: u32 = 1;

/// Version of the brush *description* (the JSON below). Separate from
/// [`ENGINE_VERSION`]: this one changes when fields are added or change
/// meaning, that one when the pixels change. A brush from a newer minxel is
/// refused with a clear message rather than misread.
///
/// Version 1 isn't frozen yet: nothing stores or exports brushes, so fields
/// are still added to it in place (as `pixelPerfect` was). It freezes once
/// brushes are stored in files or shared.
pub const BRUSH_FORMAT_VERSION: u32 = 1;

/// Most points a tip outline may have.
pub const MAX_TIP_POINTS: usize = 256;
/// Largest brush size, in document pixels.
pub const MAX_BRUSH_SIZE: f64 = 1024.0;
/// Widest the tip box (−0.5..0.5, i.e. one tip unit) may get, in pixels:
/// size × the biggest pressure → size multiplier × the bigger squash.
///
/// This is not the widest a *stamp* can get: tip points may lie outside
/// the box (up to ±1, plus corner radii), so a stamp can reach a few times
/// this across. Its job is to keep curve detail within `geometry`'s segment
/// limits and numbers sane. What bounds the cost of a stamp is the canvas:
/// stamps are clipped to it. (An extreme brush, huge with very dense
/// spacing, can still cost ~5 ms per pixel of stroke on a 4096² canvas.)
pub const MAX_TIP_BOX_PX: f64 = 2048.0;

// ----- sample quantization ----------------------------------------------
//
// Pen input is rounded to fixed steps the moment it enters the engine,
// *before* anything is painted. Recorded strokes (coming next) store these
// steps as integers, and replaying them must paint exactly what live drawing
// painted, so live drawing has to see the same rounded values.
//
// The steps are fine enough to be invisible with hard pixels. (Owner
// decision, 2026-12-25. Listed in docs/architecture.md under "if we leave
// hard pixels": soft edges would want finer steps.)

/// Positions are rounded to 1/16 pixel.
pub const POSITION_STEPS_PER_PX: f64 = 16.0;
/// Pressure is rounded to 1/4096 (12 bits; pens report less than that).
pub const PRESSURE_STEPS: f64 = 4096.0;
/// Rotation is rounded to 1/65536 of a turn (16 bits; under 0.006°), and
/// wrapped into 0..360°.
pub const ROTATION_STEPS_PER_TURN: f64 = 65536.0;
/// Sample coordinates are clamped to ±this many pixels. The canvas is at
/// most 8192 px, so this only matters for runaway input, where it keeps
/// the path walk (and recorded integers) bounded.
pub const MAX_SAMPLE_COORDINATE: f64 = 65_536.0;

/// A brush. Field names are camelCase in JSON (`innerRotation`, …).
///
/// **Tip units.** The tip is designed in a unit box: coordinates from −0.5
/// to 0.5 span the brush's full `size` in pixels (a round tip of radius 0.5
/// is `size` pixels across). The cage transforms then apply in order: inner
/// rotation, squash, brush rotation (live, from each sample), size.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
//
// `deny_unknown_fields`: a misspelled field is an error, not silently
// ignored (which would quietly paint with a default instead).
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Brush {
    /// Brush description version (see [`BRUSH_FORMAT_VERSION`]). Optional
    /// in JSON; written out by `to_json`.
    #[serde(default = "format_version")]
    pub version: u32,
    /// The tip outline: points in order around the shape (see `TipPoint`).
    pub tip: Vec<TipPoint>,
    /// Rotation of the tip inside the cage, in degrees (clockwise on screen).
    #[serde(default)]
    pub inner_rotation: f64,
    /// Cage width and height multipliers. (1, 1) leaves the tip as designed;
    /// (1, 0.3) squashes it flat, like a calligraphy nib.
    #[serde(default = "one")]
    pub squash_x: f64,
    #[serde(default = "one")]
    pub squash_y: f64,
    /// Base size, in document pixels: how wide the tip box (−0.5..0.5) is
    /// before squash and before the pressure → size multiplier. With the
    /// default (no pressure dynamics) it is simply the brush's size.
    pub size: f64,
    /// Distance between stamps, as a fraction of the stamp's narrowest width
    /// (0.1 = a stamp every tenth of it): the diameter of a round tip, the
    /// side of a square, the thickness of a squashed nib, but never less
    /// than one pixel. Measuring the narrow side keeps convex tips
    /// overlapping when they move sideways. Stamps are never closer than
    /// half a pixel.
    #[serde(default = "default_spacing")]
    pub spacing: f64,
    /// Pressure → size multiplier.
    #[serde(default)]
    pub pressure_size: PressureCurve,
    /// Pressure → spacing multiplier (2 = stamps twice as far apart, 0.5 =
    /// twice as close). Until 2026-12-28 this was a *density* multiplier,
    /// the other way up (owner: both should just say spacing); no brush
    /// description was ever stored, so nothing needed converting here (the
    /// app's brush library converts its saved brushes).
    #[serde(default)]
    pub pressure_spacing: PressureCurve,
    /// Rotation jitter, in degrees: each stamp turns by a random angle up
    /// to this far either way (0 to 180; 0 = none), on top of the brush
    /// rotation. It turns what the brush rotation turns: the tip (not a
    /// round one, which looks the same at any angle) and a stamp texture
    /// (not a tiled one, which belongs to the canvas). See `stroke` for
    /// where the randomness comes from.
    #[serde(default)]
    pub rotation_jitter: f64,
    /// Scatter, as a fraction of the stamp's size: each stamp moves off the
    /// path to a random point up to this far away, anywhere in a circle
    /// around where it would have been (0 to 10; 0 = none). 1 moves a
    /// stamp up to one tip-box width (a round tip's diameter); being a
    /// fraction, it grows and shrinks with pressure → size. Stamps are
    /// still placed along the path by spacing, then each is moved.
    #[serde(default)]
    pub scatter: f64,
    /// Pressure → rotation jitter multiplier (times `rotation_jitter`).
    #[serde(default)]
    pub pressure_jitter: PressureCurve,
    /// Pressure → scatter multiplier (times `scatter`).
    #[serde(default)]
    pub pressure_scatter: PressureCurve,
    /// "Pixel perfect" (default on): stamps that paint a single pixel (a
    /// 1-px brush, or stamps up to 2 px across that happen to, as in a
    /// tapering tail) are drawn as a clean pixel path, with L-shaped corners
    /// removed (the pixel-art convention, as in Aseprite). Stamps painting
    /// more pixels are unaffected. See `stroke::PixelPath`.
    #[serde(default = "yes")]
    pub pixel_perfect: bool,
    /// A texture masking the stamps (`None`, or left out of the JSON:
    /// solid). See [`Texture`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub texture: Option<Texture>,
}

fn one() -> f64 {
    1.0
}

fn yes() -> bool {
    true
}

fn format_version() -> u32 {
    BRUSH_FORMAT_VERSION
}

fn default_spacing() -> f64 {
    0.1
}

/// One point of a tip outline, in tip units, with the radius its corner is
/// rounded by (0 = sharp). See `geometry::flatten` for how one and two-point
/// tips work.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct TipPoint {
    pub x: f64,
    pub y: f64,
    #[serde(default)]
    pub radius: f64,
}

/// How pen pressure (0 to 1) maps to a multiplier:
/// `at_zero + (at_full − at_zero) · pressure^gamma`.
/// The default (1, 1) ignores pressure.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PressureCurve {
    pub at_zero: f64,
    pub at_full: f64,
    /// Below 1: light pressure already has a strong effect. Above 1: the
    /// effect builds up only with firm pressure.
    #[serde(default = "one")]
    pub gamma: f64,
}

impl Default for PressureCurve {
    fn default() -> Self {
        Self {
            at_zero: 1.0,
            at_full: 1.0,
            gamma: 1.0,
        }
    }
}

impl PressureCurve {
    pub fn apply(&self, pressure: f64) -> f64 {
        self.at_zero + (self.at_full - self.at_zero) * libm::pow(pressure, self.gamma)
    }
}

/// One pen reading, in document pixels.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Sample {
    pub x: f64,
    pub y: f64,
    /// 0 to 1. Devices without pressure send 1.
    pub pressure: f64,
    /// Brush rotation in degrees, read live from the rotation control. It
    /// travels with each sample because it can change mid-stroke.
    pub rotation: f64,
    /// Milliseconds since the stroke began. Not used for drawing yet; kept
    /// for stroke records (playback, stabilization).
    pub time: f64,
}

/// Round a position to the 1/16-pixel grid. Used for samples, and for stamp
/// centers along the path (see `stroke`).
pub(crate) fn snap_position(v: f64) -> f64 {
    libm::round(v * POSITION_STEPS_PER_PX) / POSITION_STEPS_PER_PX
}

impl Sample {
    /// Every value is a real number (no NaN or infinity). Anything else is
    /// refused rather than guessed at.
    pub fn is_finite(&self) -> bool {
        [self.x, self.y, self.pressure, self.rotation, self.time]
            .iter()
            .all(|v| v.is_finite())
    }

    /// This sample rounded to the engine's fixed steps (see the constants
    /// above), with each value brought into range. Call only on finite
    /// samples.
    ///
    /// Every operation here is exact or correctly rounded IEEE arithmetic,
    /// so the result is identical on every platform.
    pub fn quantized(self) -> Sample {
        let position =
            |v: f64| snap_position(v.clamp(-MAX_SAMPLE_COORDINATE, MAX_SAMPLE_COORDINATE));
        let pressure = libm::round(self.pressure.clamp(0.0, 1.0) * PRESSURE_STEPS) / PRESSURE_STEPS;
        // Wrap into 0..360 first (`fmod` is exact), then round to a step.
        // A value that rounds up to a full turn wraps back to 0.
        let turns = libm::fmod(self.rotation, 360.0) / 360.0;
        let steps = libm::round(turns * ROTATION_STEPS_PER_TURN);
        let steps = steps.rem_euclid(ROTATION_STEPS_PER_TURN);
        // Whole milliseconds, never negative, within 32 bits (49 days).
        let time = libm::round(self.time).clamp(0.0, u32::MAX as f64);
        Sample {
            x: position(self.x),
            y: position(self.y),
            pressure,
            rotation: steps * (360.0 / ROTATION_STEPS_PER_TURN),
            time,
        }
    }
}

impl Brush {
    /// Read a brush from JSON.
    pub fn from_json(json: &str) -> Result<Brush, Error> {
        let invalid = |e: serde_json::Error| Error::InvalidBrush(e.to_string());
        // Check the version first, leniently: a brush from a newer minxel
        // may have fields this one doesn't know, and "made by a newer
        // version" is a far more useful message than "unknown field".
        #[derive(Deserialize)]
        struct VersionOnly {
            #[serde(default = "format_version")]
            version: u32,
        }
        let VersionOnly { version } = serde_json::from_str(json).map_err(invalid)?;
        if version > BRUSH_FORMAT_VERSION {
            return Err(Error::InvalidBrush(format!(
                "made by a newer minxel (brush version {version}; this one reads up to {BRUSH_FORMAT_VERSION})"
            )));
        }
        // Then strictly: unknown fields are errors.
        let brush: Brush = serde_json::from_str(json).map_err(invalid)?;
        brush.validate()?;
        Ok(brush)
    }

    pub fn to_json(&self) -> String {
        serde_json::to_string(self).expect("brushes always serialize")
    }

    /// The biggest the cage can stretch the tip: rotation doesn't stretch,
    /// so it's the bigger squash.
    pub(crate) fn max_squash(&self) -> f64 {
        self.squash_x.max(self.squash_y)
    }

    /// The most pixels one tip unit covers in any stamp of this brush: base
    /// size, at whichever pressure makes it biggest, with the cage's stretch.
    pub(crate) fn max_px_per_unit(&self) -> f64 {
        let pressure_max = self.pressure_size.at_zero.max(self.pressure_size.at_full);
        self.size * pressure_max * self.max_squash()
    }

    /// Check every value is usable. Brushes can come from files and other
    /// people, so nothing is assumed.
    pub fn validate(&self) -> Result<(), Error> {
        let bad = |what: &str| Err(Error::InvalidBrush(what.to_string()));
        let within = |v: f64, lo: f64, hi: f64| v.is_finite() && v >= lo && v <= hi;
        if !(1..=BRUSH_FORMAT_VERSION).contains(&self.version) {
            return bad("unknown brush version");
        }
        if let Some(problem) = tip_problem(&self.tip) {
            return bad(problem);
        }
        if !within(self.inner_rotation, -3600.0, 3600.0) {
            return bad("inner rotation out of range");
        }
        if !within(self.squash_x, 0.01, 10.0) || !within(self.squash_y, 0.01, 10.0) {
            return bad("squash must be between 0.01 and 10");
        }
        if !within(self.size, 0.1, MAX_BRUSH_SIZE) {
            return bad("size must be between 0.1 and 1024 pixels");
        }
        if !within(self.spacing, 0.01, 10.0) {
            return bad("spacing must be between 0.01 and 10");
        }
        if !within(self.rotation_jitter, 0.0, 180.0) {
            return bad("rotation jitter must be between 0 and 180 degrees");
        }
        if !within(self.scatter, 0.0, 10.0) {
            return bad("scatter must be between 0 and 10");
        }
        let curves = [
            self.pressure_size,
            self.pressure_spacing,
            self.pressure_jitter,
            self.pressure_scatter,
        ];
        for curve in curves {
            if !within(curve.at_zero, 0.0, 10.0)
                || !within(curve.at_full, 0.0, 10.0)
                || !within(curve.gamma, 0.1, 10.0)
            {
                return bad("pressure curves need values from 0 to 10 and gamma from 0.1 to 10");
            }
        }
        if self.max_px_per_unit() > MAX_TIP_BOX_PX {
            return bad("too big: size × pressure → size × squash must stay within 2048");
        }
        if let Some(problem) = self.texture.as_ref().and_then(Texture::problem) {
            return bad(problem);
        }
        Ok(())
    }
}

/// Why `tip` isn't a tip the engine accepts, or None: 1 to 256 points,
/// within ±1, radii from 0 to 1 (part of `Brush::validate`).
fn tip_problem(tip: &[TipPoint]) -> Option<&'static str> {
    let within = |v: f64, lo: f64, hi: f64| v.is_finite() && v >= lo && v <= hi;
    if tip.is_empty() || tip.len() > MAX_TIP_POINTS {
        return Some("a tip needs 1 to 256 points");
    }
    let bad_point = |p: &TipPoint| {
        !within(p.x, -1.0, 1.0) || !within(p.y, -1.0, 1.0) || !within(p.radius, 0.0, 1.0)
    };
    if tip.iter().any(bad_point) {
        return Some("tip points must lie within ±1, with radii from 0 to 1");
    }
    None
}

/// The outline the engine fills for tip `points`: a polygon in tip units,
/// as `[x0, y0, x1, y1, …]`, with rounded corners and circles drawn in
/// segments fine enough to look smooth on a tip box `px_per_unit` pixels
/// across (kept from 1 to `MAX_TIP_BOX_PX`). Inside is by the nonzero rule,
/// as when painting. For editors: to show a tip's exact shape at any
/// zoom, which a painted picture of it can't.
///
/// A tip of two sharp points is a zero-area line (painted one pixel wide):
/// its polygon encloses nothing.
pub fn tip_outline(points: &[TipPoint], px_per_unit: f64) -> Result<Vec<f64>, Error> {
    if let Some(problem) = tip_problem(points) {
        return Err(Error::InvalidBrush(problem.to_string()));
    }
    // NaN means nothing: the coarsest. (`clamp` takes ±∞ to the limits.)
    let px = if px_per_unit.is_nan() {
        1.0
    } else {
        px_per_unit.clamp(1.0, MAX_TIP_BOX_PX)
    };
    Ok(geometry::flatten(points, px)
        .iter()
        .flat_map(|p| [p.x, p.y])
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn round() -> Brush {
        Brush {
            version: 1,
            tip: vec![TipPoint {
                x: 0.0,
                y: 0.0,
                radius: 0.5,
            }],
            inner_rotation: 0.0,
            squash_x: 1.0,
            squash_y: 1.0,
            size: 10.0,
            spacing: 0.1,
            pressure_size: PressureCurve::default(),
            pressure_spacing: PressureCurve::default(),
            rotation_jitter: 0.0,
            scatter: 0.0,
            pressure_jitter: PressureCurve::default(),
            pressure_scatter: PressureCurve::default(),
            pixel_perfect: true,
            texture: None,
        }
    }

    #[test]
    fn tip_outlines_are_the_polygon_painted_finer_when_bigger_and_checked() {
        let corner = |x, y, radius| TipPoint { x, y, radius };
        // A sharp square: its four corners, as they are.
        let square = [
            corner(-0.5, -0.5, 0.0),
            corner(0.5, -0.5, 0.0),
            corner(0.5, 0.5, 0.0),
            corner(-0.5, 0.5, 0.0),
        ];
        let o = tip_outline(&square, 100.0).unwrap();
        assert_eq!(o, vec![-0.5, -0.5, 0.5, -0.5, 0.5, 0.5, -0.5, 0.5]);
        // A circle: every point on it, and more of them for a bigger box
        // (the size is capped, so an absurd one costs no more).
        let circle = [corner(0.0, 0.0, 0.5)];
        let small = tip_outline(&circle, 10.0).unwrap();
        let big = tip_outline(&circle, 2048.0).unwrap();
        assert!(big.len() > small.len());
        assert_eq!(tip_outline(&circle, 1e12).unwrap(), big);
        assert_eq!(tip_outline(&circle, f64::INFINITY).unwrap(), big);
        for p in big.chunks(2) {
            assert!((p[0].hypot(p[1]) - 0.5).abs() < 1e-9);
        }
        // What the engine wouldn't paint, it doesn't outline.
        assert!(tip_outline(&[], 100.0).is_err());
        assert!(tip_outline(&[corner(2.0, 0.0, 0.0)], 100.0).is_err());
        assert!(tip_outline(&[corner(f64::NAN, 0.0, 0.0)], 100.0).is_err());
    }

    #[test]
    fn brushes_round_trip_through_json() {
        let b = round();
        assert_eq!(Brush::from_json(&b.to_json()).unwrap(), b);
        // With a texture too; without one, the field is left out.
        assert!(!b.to_json().contains("texture"));
        let textured = Brush {
            texture: Some(Texture {
                width: 2,
                height: 1,
                texels: vec![1, 0],
                mode: TextureMode::Tile,
                scale: 4,
                ..Texture::default()
            }),
            ..round()
        };
        assert_eq!(Brush::from_json(&textured.to_json()).unwrap(), textured);
    }

    #[test]
    fn json_can_leave_out_defaults() {
        let b = Brush::from_json(r#"{"tip":[{"x":0,"y":0,"radius":0.5}],"size":10}"#).unwrap();
        assert_eq!(b, round());
    }

    #[test]
    fn invalid_brushes_are_refused() {
        let mut b = round();
        b.size = f64::NAN;
        assert!(b.validate().is_err());
        let mut b = round();
        b.tip.clear();
        assert!(b.validate().is_err());
        let mut b = round();
        b.tip[0].x = 5.0;
        assert!(b.validate().is_err());
        assert!(Brush::from_json("not json").is_err());
    }

    #[test]
    fn json_is_strict_but_newer_versions_get_a_clear_message() {
        // A misspelled field is an error, not a silent default.
        let typo = r#"{"tip":[{"x":0,"y":0,"radius":0.5}],"size":10,"spaceing":2}"#;
        assert!(Brush::from_json(typo).is_err());
        // A newer brush (with fields we don't know) says so.
        let newer = r#"{"version":2,"tip":[{"x":0,"y":0}],"size":10,"glitter":true}"#;
        match Brush::from_json(newer) {
            Err(Error::InvalidBrush(why)) => assert!(why.contains("newer"), "{why}"),
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn oversized_stamps_are_refused() {
        let mut b = round();
        b.size = 1000.0;
        b.squash_x = 3.0; // 3000 px wide
        assert!(b.validate().is_err());
    }

    #[test]
    fn samples_are_quantized_exactly() {
        let s = Sample {
            x: 10.03,
            y: -1e9, // clamped
            pressure: 1.7,
            rotation: -90.0,
            time: 12.6,
        }
        .quantized();
        assert_eq!(s.x, 10.0); // 10.03 → the nearest 1/16
        assert_eq!(s.y, -MAX_SAMPLE_COORDINATE);
        assert_eq!(s.pressure, 1.0);
        assert_eq!(s.rotation, 270.0);
        assert_eq!(s.time, 13.0);
        // Rounding up to a full turn wraps to 0.
        let almost = Sample {
            rotation: 359.9999,
            ..s
        };
        assert_eq!(almost.quantized().rotation, 0.0);
        // Quantizing twice changes nothing.
        assert_eq!(s.quantized(), s);
    }

    #[test]
    fn pressure_curves_interpolate() {
        let c = PressureCurve {
            at_zero: 0.2,
            at_full: 1.0,
            gamma: 1.0,
        };
        assert!((c.apply(0.0) - 0.2).abs() < 1e-12);
        assert!((c.apply(0.5) - 0.6).abs() < 1e-12);
        assert!((c.apply(1.0) - 1.0).abs() < 1e-12);
    }
}
