//! Turning a stream of pen samples into stamps along a smooth path.
//!
//! **The path.** Pens report positions a few hundred times a second at best,
//! and some devices only 60. Joining samples with straight lines makes fast
//! curves look faceted (seen in the pen-test spike). Instead the path is a
//! **centripetal Catmull-Rom spline**: a smooth curve through every sample.
//! The *centripetal* variant matters. The basic one can loop or overshoot
//! when samples are unevenly spaced (fast then slow), which real pens do
//! constantly.
//!
//! A curve segment between samples `i` and `i+1` also needs the samples
//! either side of it, so each segment is drawn as soon as the sample after it
//! arrives (one sample of delay), and the last segment when the stroke ends.
//!
//! **Stamps.** Walking along the path, a stamp is placed every `spacing`
//! pixels (which itself depends on the current size and pressure).
//!
//! **Batching doesn't matter.** Live drawing hands over samples in small
//! batches (one per animation frame); replaying a recorded stroke may hand
//! them over all at once. The pixels must come out identical either way, so
//! all state that crosses a batch boundary (distance since the last stamp,
//! the next segment to draw) is kept here, and nothing depends on where one
//! batch ends and the next begins.
//!
//! **Input is quantized on arrival** (see `Sample::quantized`), so what is
//! painted live is exactly what a recorded stroke will replay.

use super::fill::{Filler, SpanSink, hairline};
use super::geometry::{Affine, Vec2, flatten};
use super::{Brush, Sample};
use crate::error::Error;

/// Sub-steps along each curve segment are at most this long, in pixels.
const STEP_PX: f64 = 0.5;
/// Stamps are never closer than this, in pixels: closer stamps on hard
/// pixels would only repaint the same pixels.
const MIN_SPACING_PX: f64 = 0.5;

/// The canvas a stroke paints on, for clipping stamps.
#[derive(Clone, Copy)]
pub(crate) struct Canvas {
    pub width: i32,
    pub height: i32,
}

/// A stroke in progress.
pub(crate) struct Stroke {
    brush: Brush,
    /// Palette index the stroke paints (set by the document).
    pub color: u8,
    /// The tip as a polygon in tip units, computed once for the stroke.
    outline: Vec<Vec2>,
    /// How far, in tip units, the outline reaches from the stamp's center
    /// once through the cage. Times the stamp's size, it bounds the stamp,
    /// so stamps far off the canvas are skipped before any work.
    reach: f64,
    /// Inner rotation then squash: tip units → cage.
    cage: Affine,
    samples: Vec<Sample>,
    /// The next curve segment to draw: between `samples[next]` and `[next + 1]`.
    next_segment: usize,
    /// Path distance walked since the last stamp, in pixels.
    since_stamp: f64,
    filler: Filler,
    /// Scratch space for each stamp's transformed outline.
    stamp_points: Vec<Vec2>,
    /// Every stamp's center, in order, so tests can check where stamps land.
    #[cfg(test)]
    stamp_centers: Vec<Vec2>,
}

// Written by hand: the scratch buffers aren't worth printing, and `Filler`
// has no `Debug`. A summary is more useful when a test fails.
impl std::fmt::Debug for Stroke {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Stroke")
            .field("color", &self.color)
            .field("samples", &self.samples.len())
            .field("next_segment", &self.next_segment)
            .finish_non_exhaustive()
    }
}

impl Stroke {
    pub fn new(brush: Brush) -> Self {
        let cage = Affine::scaling(brush.squash_x, brush.squash_y)
            .after(Affine::rotation(brush.inner_rotation));
        // Curve detail for the tip: enough for the largest this stroke's
        // stamps can get.
        let outline = flatten(&brush.tip, brush.max_extent());
        // Rotation keeps distances from the center; squash stretches them
        // by at most the bigger squash.
        let reach = outline.iter().map(|p| p.length()).fold(0.0, f64::max) * brush.max_squash();
        Self {
            brush,
            color: 0,
            outline,
            reach,
            cage,
            samples: Vec::new(),
            next_segment: 0,
            since_stamp: 0.0,
            filler: Filler::default(),
            stamp_points: Vec::new(),
            #[cfg(test)]
            stamp_centers: Vec::new(),
        }
    }

    /// Add samples and paint every stamp they settle.
    ///
    /// A batch holding any non-finite value is refused whole, before
    /// anything is painted, so an error never leaves half a batch on the
    /// canvas. Everything else is quantized and brought into range.
    pub fn add(
        &mut self,
        samples: &[Sample],
        canvas: Canvas,
        sink: &mut SpanSink,
    ) -> Result<(), Error> {
        if !samples.iter().all(Sample::is_finite) {
            return Err(Error::InvalidSample);
        }
        for &sample in samples {
            let sample = sample.quantized();
            self.samples.push(sample);
            if self.samples.len() == 1 {
                // The very first sample gets a stamp right away, so a tap
                // leaves a dot.
                self.stamp(sample, canvas, sink)?;
            }
            // A segment can be drawn once the sample after its end exists.
            while self.next_segment + 2 < self.samples.len() {
                self.draw_segment(self.next_segment, canvas, sink)?;
                self.next_segment += 1;
            }
        }
        Ok(())
    }

    /// The stroke has ended: draw what's left of the path.
    pub fn finish(&mut self, canvas: Canvas, sink: &mut SpanSink) -> Result<(), Error> {
        while self.next_segment + 1 < self.samples.len() {
            self.draw_segment(self.next_segment, canvas, sink)?;
            self.next_segment += 1;
        }
        Ok(())
    }

    /// Walk the curve from `samples[i]` to `samples[i + 1]`, stamping at the
    /// brush's spacing.
    fn draw_segment(&mut self, i: usize, canvas: Canvas, sink: &mut SpanSink) -> Result<(), Error> {
        let at = |k: usize| {
            let s = self.samples[k];
            Vec2::new(s.x, s.y)
        };
        let (p1, p2) = (at(i), at(i + 1));
        // The curve needs a point before and after the segment. At the ends
        // of the stroke, mirror the neighbour instead (a straight-ish start).
        let p0 = if i > 0 { at(i - 1) } else { p1.sub(p2.sub(p1)) };
        let p3 = if i + 2 < self.samples.len() {
            at(i + 2)
        } else {
            p2.add(p2.sub(p1))
        };
        let (s1, s2) = (self.samples[i], self.samples[i + 1]);
        let chord = p2.sub(p1).length();
        let steps = (libm::ceil(chord / STEP_PX) as usize).max(1);
        let mut previous = p1;
        for step in 1..=steps {
            let u = step as f64 / steps as f64;
            let point = catmull_rom(p0, p1, p2, p3, u);
            let pressure = s1.pressure + (s2.pressure - s1.pressure) * u;
            let rotation = s1.rotation + shortest_turn(s1.rotation, s2.rotation) * u;
            let mut distance = point.sub(previous).length();
            // Place every stamp that falls within this sub-step.
            loop {
                let spacing = self.spacing(pressure);
                if self.since_stamp + distance < spacing {
                    break;
                }
                // The stamp lands this far along the sub-step. Never behind
                // its start: if the spacing just shrank (pressure rising)
                // below the distance already walked, the stamp is overdue
                // and lands right here. (Placing it further back would
                // extrapolate along this sub-step's direction, off the
                // curve.)
                let along = (spacing - self.since_stamp).max(0.0);
                let t = if distance > 0.0 {
                    along / distance
                } else {
                    1.0
                };
                let position = previous.add(point.sub(previous).scale(t));
                let stamp = Sample {
                    x: position.x,
                    y: position.y,
                    pressure,
                    rotation,
                    time: s1.time + (s2.time - s1.time) * u,
                };
                self.stamp(stamp, canvas, sink)?;
                distance -= along;
                previous = position;
                self.since_stamp = 0.0;
            }
            self.since_stamp += distance;
            previous = point;
        }
        Ok(())
    }

    /// Distance to the next stamp at this pressure, in pixels.
    fn spacing(&self, pressure: f64) -> f64 {
        let size = self.brush.size * self.brush.pressure_size.apply(pressure);
        let density = self.brush.pressure_density.apply(pressure).max(0.01);
        (self.brush.spacing * size / density).max(MIN_SPACING_PX)
    }

    /// Paint one stamp: the tip, through the cage, rotated, sized and moved
    /// to the sample's position.
    fn stamp(&mut self, at: Sample, canvas: Canvas, sink: &mut SpanSink) -> Result<(), Error> {
        let size = self.brush.size * self.brush.pressure_size.apply(at.pressure);
        let center = Vec2::new(at.x, at.y);
        #[cfg(test)]
        self.stamp_centers.push(center);

        // Skip stamps entirely off the canvas, before transforming anything.
        // (A one-pixel margin, because a hairline paints the pixel a point
        // is in, not just pixels whose centers are covered.)
        let reach = self.reach * size;
        if center.x + reach < -1.0
            || center.y + reach < -1.0
            || center.x - reach > canvas.width as f64 + 1.0
            || center.y - reach > canvas.height as f64 + 1.0
        {
            return Ok(());
        }

        let transform = Affine::translation(center)
            .after(Affine::scaling(size, size))
            .after(Affine::rotation(at.rotation))
            .after(self.cage);
        self.stamp_points.clear();
        self.stamp_points
            .extend(self.outline.iter().map(|&p| transform.apply(p)));

        let covered = self
            .filler
            .fill(&self.stamp_points, 0..canvas.height, sink)?;
        if !covered {
            // Too thin to cover any pixel center (a line tip, a tiny or
            // very squashed brush, or a sliver of a shape): trace its
            // outline as a one-pixel line instead, so it never vanishes and
            // keeps its shape and angle.
            hairline(&self.stamp_points, true, sink)?;
        }
        Ok(())
    }
}

/// The turn from angle `a` to `b` (degrees) the short way round: −180..180.
fn shortest_turn(a: f64, b: f64) -> f64 {
    let d = b - a;
    d - 360.0 * libm::round(d / 360.0)
}

/// Centripetal Catmull-Rom: the point at `u` (0..1) on the curve between
/// `p1` and `p2`, shaped by neighbours `p0` and `p3`.
///
/// Computed with the Barry–Goldman pyramid: three linear blends, then two,
/// then one. The "knots" t0..t3 are spaced by the square root of the distance
/// between points (that's the "centripetal" part), which keeps the curve from
/// looping when points are unevenly spaced.
fn catmull_rom(p0: Vec2, p1: Vec2, p2: Vec2, p3: Vec2, u: f64) -> Vec2 {
    let gap = |a: Vec2, b: Vec2| libm::sqrt(b.sub(a).length());
    let d12 = gap(p1, p2);
    if d12 < 1e-9 {
        return p1; // a zero-length segment
    }
    // A repeated neighbour would make a zero knot gap; treat it as a
    // mirror of the segment instead.
    let p0 = if gap(p0, p1) < 1e-9 {
        p1.sub(p2.sub(p1))
    } else {
        p0
    };
    let p3 = if gap(p2, p3) < 1e-9 {
        p2.add(p2.sub(p1))
    } else {
        p3
    };
    let t0 = 0.0;
    let t1 = t0 + gap(p0, p1);
    let t2 = t1 + d12;
    let t3 = t2 + gap(p2, p3);
    let t = t1 + (t2 - t1) * u;
    // Linear blend of a and b for parameter t between knots ta and tb.
    let lerp = |a: Vec2, b: Vec2, ta: f64, tb: f64| {
        a.scale((tb - t) / (tb - ta))
            .add(b.scale((t - ta) / (tb - ta)))
    };
    let a1 = lerp(p0, p1, t0, t1);
    let a2 = lerp(p1, p2, t1, t2);
    let a3 = lerp(p2, p3, t2, t3);
    let b1 = lerp(a1, a2, t0, t2);
    let b2 = lerp(a2, a3, t1, t3);
    lerp(b1, b2, t1, t2)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::brush::{PressureCurve, TipPoint};

    fn round(size: f64) -> Brush {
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
            size,
            spacing: 0.1,
            pressure_size: PressureCurve::default(),
            pressure_density: PressureCurve::default(),
        }
    }

    fn sample(x: f64, y: f64) -> Sample {
        Sample {
            x,
            y,
            pressure: 1.0,
            rotation: 0.0,
            time: 0.0,
        }
    }

    const CANVAS: Canvas = Canvas {
        width: 64,
        height: 64,
    };

    /// Run a stroke into a 64×64 grid, adding samples in batches of `batch`.
    fn paint(brush: Brush, samples: &[Sample], batch: usize) -> Vec<bool> {
        let mut grid = vec![false; 64 * 64];
        let mut sink = |y: i32, x0: i32, x1: i32| {
            if (0..64).contains(&y) {
                for x in x0.max(0)..x1.min(64) {
                    grid[(y * 64 + x) as usize] = true;
                }
            }
            Ok(())
        };
        let mut stroke = Stroke::new(brush);
        for chunk in samples.chunks(batch) {
            stroke.add(chunk, CANVAS, &mut sink).unwrap();
        }
        stroke.finish(CANVAS, &mut sink).unwrap();
        grid
    }

    fn count(grid: &[bool]) -> usize {
        grid.iter().filter(|&&p| p).count()
    }

    #[test]
    fn a_tap_leaves_a_dot_of_the_brush_size() {
        let grid = paint(round(10.0), &[sample(32.0, 32.0)], 1);
        // A 10px round stamp covers roughly π·5² ≈ 78 pixels.
        assert!((70..=90).contains(&count(&grid)), "{}", count(&grid));
    }

    #[test]
    fn batching_never_changes_the_result() {
        let samples: Vec<Sample> = (0..40)
            .map(|i| {
                let a = i as f64 * 0.3;
                sample(
                    32.0 + 20.0 * libm::cos(a),
                    32.0 + 20.0 * libm::sin(a) * (i as f64 / 40.0),
                )
            })
            .collect();
        let all_at_once = paint(round(5.0), &samples, samples.len());
        for batch in [1, 2, 3, 7] {
            assert_eq!(
                paint(round(5.0), &samples, batch),
                all_at_once,
                "batch {batch}"
            );
        }
    }

    #[test]
    fn a_line_has_no_gaps() {
        // A 1px brush along a straight diagonal: every row between the ends painted.
        let grid = paint(round(1.0), &[sample(5.5, 5.5), sample(50.5, 40.5)], 1);
        for y in 6..40 {
            assert!((0..64).any(|x| grid[y * 64 + x]), "gap at row {y}");
        }
    }

    #[test]
    fn the_curve_passes_through_every_sample() {
        let (p0, p1, p2, p3) = (
            Vec2::new(0.0, 0.0),
            Vec2::new(10.0, 0.0),
            Vec2::new(20.0, 10.0),
            Vec2::new(20.0, 30.0),
        );
        let start = catmull_rom(p0, p1, p2, p3, 0.0);
        let end = catmull_rom(p0, p1, p2, p3, 1.0);
        assert!(start.sub(p1).length() < 1e-9 && end.sub(p2).length() < 1e-9);
    }

    #[test]
    fn rotation_turns_the_short_way() {
        assert_eq!(shortest_turn(170.0, -170.0), 20.0);
        assert_eq!(shortest_turn(-170.0, 170.0), -20.0);
    }

    #[test]
    fn pressure_scales_size() {
        let mut brush = round(20.0);
        brush.pressure_size = PressureCurve {
            at_zero: 0.1,
            at_full: 1.0,
            gamma: 1.0,
        };
        let light = Sample {
            pressure: 0.0,
            ..sample(32.0, 32.0)
        };
        let firm = sample(32.0, 32.0);
        assert!(count(&paint(brush.clone(), &[light], 1)) < count(&paint(brush, &[firm], 1)));
    }

    #[test]
    fn strokes_entirely_off_the_canvas_paint_nothing() {
        let grid = paint(
            round(10.0),
            &[sample(-1000.0, -1000.0), sample(-900.0, -1000.0)],
            1,
        );
        assert_eq!(count(&grid), 0);
    }

    #[test]
    fn a_two_point_tip_draws_a_hairline() {
        let mut brush = round(20.0);
        brush.tip = vec![
            TipPoint {
                x: -0.5,
                y: 0.0,
                radius: 0.0,
            },
            TipPoint {
                x: 0.5,
                y: 0.0,
                radius: 0.0,
            },
        ];
        let grid = paint(brush, &[sample(32.0, 32.0)], 1);
        assert!((18..=22).contains(&count(&grid)), "{}", count(&grid));
    }

    #[test]
    fn a_batch_with_a_bad_sample_is_refused_whole() {
        let mut stroke = Stroke::new(round(5.0));
        let mut spans = 0;
        let mut sink = |_: i32, _: i32, _: i32| {
            spans += 1;
            Ok(())
        };
        let batch = [
            sample(10.0, 10.0),
            sample(20.0, 10.0),
            sample(f64::NAN, 0.0),
        ];
        assert_eq!(
            stroke.add(&batch, CANVAS, &mut sink),
            Err(Error::InvalidSample)
        );
        // Far-off (but finite) samples are clamped, not refused.
        assert!(stroke.add(&[sample(1e9, 0.0)], CANVAS, &mut sink).is_ok());
        // Nothing from the refused batch was painted or kept.
        assert_eq!(spans, 0);
        assert_eq!(stroke.samples.len(), 1);
    }

    #[test]
    fn a_thin_tip_traces_its_outline() {
        // A square tip squashed to 0.05 px tall covers no pixel centers;
        // it is drawn as a line along its length instead of vanishing.
        let mut brush = round(20.0);
        brush.tip = vec![
            TipPoint {
                x: -0.5,
                y: -0.5,
                radius: 0.0,
            },
            TipPoint {
                x: 0.5,
                y: -0.5,
                radius: 0.0,
            },
            TipPoint {
                x: 0.5,
                y: 0.5,
                radius: 0.0,
            },
            TipPoint {
                x: -0.5,
                y: 0.5,
                radius: 0.0,
            },
        ];
        brush.squash_y = 0.0025;
        let grid = paint(brush, &[sample(32.0, 32.2)], 1);
        assert!((19..=23).contains(&count(&grid)), "{}", count(&grid));
    }

    #[test]
    fn stamps_stay_on_the_curve_when_spacing_shrinks_suddenly() {
        // A big brush with wide spacing, whose pressure drops to nothing
        // within one segment of a tight arc: spacing collapses while the
        // walk is mid-gap. Every stamp must still land on the path.
        let mut brush = round(40.0);
        brush.spacing = 1.0;
        brush.pressure_size = PressureCurve {
            at_zero: 0.02,
            at_full: 1.0,
            gamma: 1.0,
        };
        let (cx, cy, r) = (32.0, 32.0, 20.0);
        let samples: Vec<Sample> = (0..36)
            .map(|i| {
                let a = (i as f64 * 10.0).to_radians();
                Sample {
                    pressure: if i < 12 { 1.0 } else { 0.0 },
                    ..sample(cx + r * libm::cos(a), cy + r * libm::sin(a))
                }
            })
            .collect();
        let mut stroke = Stroke::new(brush);
        let mut sink = |_: i32, _: i32, _: i32| Ok(());
        stroke.add(&samples, CANVAS, &mut sink).unwrap();
        stroke.finish(CANVAS, &mut sink).unwrap();
        for c in &stroke.stamp_centers {
            let off = (c.sub(Vec2::new(cx, cy)).length() - r).abs();
            // Sample positions are quantized to 1/16 px, so allow for that.
            assert!(off < 0.25, "stamp at {c:?} is {off} px off the path");
        }
    }

    /// FNV-1a: a tiny, stable hash, for the golden test below.
    fn fnv1a(bytes: impl IntoIterator<Item = u8>) -> u64 {
        bytes.into_iter().fold(0xcbf2_9ce4_8422_2325, |h, b| {
            (h ^ b as u64).wrapping_mul(0x0100_0000_01b3)
        })
    }

    /// **Golden output.** Fixed brushes and fixed samples must paint exactly
    /// these pixels, forever, under `ENGINE_VERSION` 1. If this test fails,
    /// a change altered brush pixels: either undo it, or (deliberately) bump
    /// `ENGINE_VERSION` and update the hash, knowing that strokes recorded
    /// under the old version must still replay under the old rules.
    #[test]
    fn golden_output_is_unchanged() {
        use crate::brush::ENGINE_VERSION;
        let tp = |x: f64, y: f64, radius: f64| TipPoint { x, y, radius };
        let star: Vec<TipPoint> = (0..10)
            .map(|i| {
                let a = (i as f64 * 36.0 - 90.0).to_radians();
                let r = if i % 2 == 0 { 0.5 } else { 0.2 };
                tp(r * libm::cos(a), r * libm::sin(a), 0.0)
            })
            .collect();
        let mut brushes = vec![round(1.0), round(7.0), round(23.5)];
        brushes.push(Brush {
            tip: vec![
                tp(-0.5, -0.5, 0.0),
                tp(0.5, -0.5, 0.1),
                tp(0.5, 0.5, 0.0),
                tp(-0.5, 0.5, 0.3),
            ],
            inner_rotation: 30.0,
            squash_y: 0.2,
            ..round(16.0)
        });
        brushes.push(Brush {
            tip: star,
            spacing: 0.6,
            ..round(19.0)
        });
        brushes.push(Brush {
            tip: vec![tp(-0.5, 0.0, 0.0), tp(0.5, 0.0, 0.0)],
            ..round(12.0)
        });
        brushes.push(Brush {
            tip: vec![tp(-0.3, 0.0, 0.2), tp(0.4, 0.1, 0.05)],
            spacing: 2.5,
            pressure_size: PressureCurve {
                at_zero: 0.2,
                at_full: 1.0,
                gamma: 0.7,
            },
            pressure_density: PressureCurve {
                at_zero: 1.0,
                at_full: 6.0,
                gamma: 1.5,
            },
            ..round(9.0)
        });
        // One wavy path, with pressure and rotation changing along it, and
        // positions that aren't on the 1/16 grid (they get quantized).
        let samples: Vec<Sample> = (0..60)
            .map(|i| {
                let t = i as f64;
                Sample {
                    x: 8.0 + t * 0.81 + 0.013 * t * t,
                    y: 32.0 + 18.0 * libm::sin(t * 0.21),
                    pressure: 0.5 + 0.5 * libm::sin(t * 0.37),
                    rotation: t * 7.3 - 40.0,
                    time: t * 4.17,
                }
            })
            .collect();
        let mut hash_input = Vec::new();
        for brush in brushes {
            let grid = paint(brush, &samples, 7);
            hash_input.extend(grid.iter().map(|&p| p as u8));
        }
        assert_eq!(ENGINE_VERSION, 1, "update the golden hash with the version");
        assert_eq!(fnv1a(hash_input), GOLDEN_HASH, "brush pixels changed");
    }

    const GOLDEN_HASH: u64 = 13_880_419_114_973_445_385;
}
