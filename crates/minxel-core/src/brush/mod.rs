//! # The brush engine
//!
//! Turns pen input into pixels: deterministically, entirely on the CPU, so
//! the same input always paints the same pixels on every device (replay and
//! sync depend on it). The design is in docs/brush-engine.md.
//!
//! - [`Brush`]: what a brush *is*: tip shape, transform cage, size, spacing
//!   and pressure dynamics. Plain data, serializable to JSON, owned by the
//!   host app (brushes are app-level, not part of documents).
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

use serde::{Deserialize, Serialize};

use crate::error::Error;

/// Version of the brush engine's pixel output. Bumped whenever a change
/// alters which pixels any stroke paints, so recorded strokes can be
/// replayed by the right rules (see docs/brush-engine.md §7).
pub const ENGINE_VERSION: u32 = 1;

/// Most points a tip outline may have.
pub const MAX_TIP_POINTS: usize = 256;
/// Largest brush size, in document pixels.
pub const MAX_BRUSH_SIZE: f64 = 1024.0;

/// A brush. Field names are camelCase in JSON (`innerRotation`, …).
///
/// **Tip units.** The tip is designed in a unit box: coordinates from −0.5
/// to 0.5 span the brush's full `size` in pixels (a round tip of radius 0.5
/// is `size` pixels across). The cage transforms then apply in order: inner
/// rotation, squash, brush rotation (live, from each sample), size.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Brush {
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
    /// Size at full pressure, in document pixels.
    pub size: f64,
    /// Distance between stamps, as a fraction of the current size (0.1 =
    /// a stamp every tenth of the brush's width). Never under half a pixel.
    #[serde(default = "default_spacing")]
    pub spacing: f64,
    /// Pressure → size multiplier.
    #[serde(default)]
    pub pressure_size: PressureCurve,
    /// Pressure → stamp density multiplier (2 = stamps twice as close).
    #[serde(default)]
    pub pressure_density: PressureCurve,
}

fn one() -> f64 {
    1.0
}

fn default_spacing() -> f64 {
    0.1
}

/// One point of a tip outline, in tip units, with the radius its corner is
/// rounded by (0 = sharp). See `geometry::flatten` for how one and two-point
/// tips work.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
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
#[serde(rename_all = "camelCase")]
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

impl Brush {
    /// Read a brush from JSON.
    pub fn from_json(json: &str) -> Result<Brush, Error> {
        let brush: Brush =
            serde_json::from_str(json).map_err(|e| Error::InvalidBrush(e.to_string()))?;
        brush.validate()?;
        Ok(brush)
    }

    pub fn to_json(&self) -> String {
        serde_json::to_string(self).expect("brushes always serialize")
    }

    /// Check every value is usable. Brushes can come from files and other
    /// people, so nothing is assumed.
    pub fn validate(&self) -> Result<(), Error> {
        let bad = |what: &str| Err(Error::InvalidBrush(what.to_string()));
        let within = |v: f64, lo: f64, hi: f64| v.is_finite() && v >= lo && v <= hi;
        if self.tip.is_empty() || self.tip.len() > MAX_TIP_POINTS {
            return bad("a tip needs 1 to 256 points");
        }
        for p in &self.tip {
            if !within(p.x, -1.0, 1.0) || !within(p.y, -1.0, 1.0) || !within(p.radius, 0.0, 1.0) {
                return bad("tip points must lie within ±1, with radii from 0 to 1");
            }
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
        for curve in [self.pressure_size, self.pressure_density] {
            if !within(curve.at_zero, 0.0, 10.0)
                || !within(curve.at_full, 0.0, 10.0)
                || !within(curve.gamma, 0.1, 10.0)
            {
                return bad("pressure curves need values from 0 to 10 and gamma from 0.1 to 10");
            }
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn round() -> Brush {
        Brush {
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
            pressure_density: PressureCurve::default(),
        }
    }

    #[test]
    fn brushes_round_trip_through_json() {
        let b = round();
        assert_eq!(Brush::from_json(&b.to_json()).unwrap(), b);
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
