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

use super::fill::{Filler, SpanSink, pixel_line};
use super::geometry::{Affine, Band, Vec2, flatten, merge_repeats, narrowest_band};
use super::texture::StampMask;
use super::{Brush, Sample, Texture, snap_position};
use crate::error::Error;

/// Sub-steps along each curve segment are about this long, in pixels. (The
/// steps are even in the curve's parameter, not in distance, so where a
/// curve bends sharply one can reach ~0.8 px. Stamp placement measures the
/// real distance, so that only affects how closely the curve is followed.)
const STEP_PX: f64 = 0.5;

// ----- randomness ----------------------------------------------------------------
// Rotation jitter and scatter are random, but repeatable: the same stroke
// (samples, brush, seed) always paints the same pixels, on every platform,
// so recorded strokes can be replayed (docs/brush-engine.md §7).
//
// Rather than a generator stepped once per draw (whose numbers would shift
// if anything ever drew one more or one less), each number is a hash of
// what it's for: the stroke's seed, the stamp's number in the stroke, and
// which of the stamp's numbers it is (its "channel"). So stamp 40's jitter
// is the same however the samples arrived in batches, and turning scatter
// on doesn't change the jitter. Integer arithmetic only: identical
// everywhere.

/// The channels: which of a stamp's random numbers.
const JITTER: u64 = 0;
const SCATTER_ANGLE: u64 = 1;
const SCATTER_DISTANCE: u64 = 2;

/// SplitMix64's finisher: scrambles a 64-bit number so that nearby inputs
/// (stamp 40, stamp 41) give unrelated outputs. A well-tested, tiny mixer;
/// see Steele, Lea & Flood, "Fast splittable pseudorandom number
/// generators" (2014).
fn mix(mut z: u64) -> u64 {
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^ (z >> 31)
}

/// A random number from 0 (included) to 1 (not), for channel `channel` of
/// stamp `stamp` in a stroke seeded `seed`. Each input is spread by the
/// golden-ratio constant SplitMix64 itself steps by, and mixed in turn.
fn random(seed: u32, stamp: u64, channel: u64) -> f64 {
    const STEP: u64 = 0x9e37_79b9_7f4a_7c15;
    let z = mix(
        mix(u64::from(seed).wrapping_add(channel.wrapping_mul(STEP))) ^ stamp.wrapping_mul(STEP),
    );
    // The top 53 bits, as a fraction: every value exact in an f64.
    (z >> 11) as f64 / (1u64 << 53) as f64
}
/// Stamps are never closer than this, in pixels: closer stamps on hard
/// pixels would only repaint the same pixels.
const MIN_SPACING_PX: f64 = 0.5;
/// A stamp whose narrowest band is at most this wide, in pixels, is thin
/// (drawn as a one-pixel line). The hair over 1 absorbs rounding, so a tip
/// exactly a pixel wide (a 1-px square at any angle) is reliably thin.
const THIN_PX: f64 = 1.0 + 1e-9;

/// Where a stroke paints: the layer, seen through what the brush engine
/// needs. The document implements it over the active layer; tests over a
/// plain grid.
pub(crate) trait Target {
    /// Set row `y`, columns `x0..x1` (end excluded), to palette index
    /// `value`, clipped to the canvas. Strokes paint their color with it,
    /// and pixel-perfect strokes put corners back with it.
    fn fill_span(&mut self, y: i32, x0: i32, x1: i32, value: u8) -> Result<(), Error>;
    /// The palette index at (x, y) right now; 0 off the canvas.
    fn pixel(&self, x: i32, y: i32) -> u8;
}

/// The canvas a stroke paints on, for clipping stamps.
#[derive(Clone, Copy)]
pub(crate) struct Canvas {
    pub width: i32,
    pub height: i32,
}

/// A stroke in progress.
pub(crate) struct Stroke {
    /// The brush, minus its texture (moved to `texture`).
    brush: Brush,
    /// The brush's texture, if any. Kept apart from `brush` so a stamp can
    /// hold it while `draw` borrows the rest of the stroke (see `stamp`).
    texture: Option<Texture>,
    /// Palette index the stroke paints (set by the document).
    pub color: u8,
    /// Picks this stroke's rotation jitter and scatter (set by the
    /// document; see `random`). The same seed repeats them exactly.
    pub seed: u32,
    /// How many stamps the stroke has made so far: the next one's number,
    /// for `random`.
    stamps: u64,
    // Everything below about the tip's shape is in tip units, already
    // through the cage (inner rotation, then squash), and computed once per
    // stroke: per stamp, only rotation, size and position change, and those
    // don't change the shape's proportions.
    /// The tip as a polygon.
    outline: Vec<Vec2>,
    /// How far the outline reaches from the stamp's center. Times the
    /// stamp's size, it bounds the stamp, so stamps far off the canvas are
    /// skipped before any work.
    reach: f64,
    /// The narrowest band the tip fits in. Its width sets stamp spacing;
    /// a stamp whose band is at most a pixel wide is "thin" and drawn as a
    /// one-pixel line along the band's center line.
    band: Band,
    /// Whether the brush's live rotation turns the stamp. A round tip
    /// centered in its box, squashed evenly, looks the same at every angle,
    /// so it isn't turned (turning the polygon that stands in for the
    /// circle would only shuffle which pixels small stamps hit). Squashed
    /// unevenly it's an ellipse, which the live rotation does turn. (The
    /// inner rotation never turns a centered circle: see `new`.)
    turns: bool,
    /// The previous stamp's one-pixel line, if it was thin (see `stamp`).
    last_thin: Option<(Vec2, Vec2)>,
    /// The pixel-perfect path so far (see `PixelPath`).
    path: PixelPath,
    /// Scratch space: a small stamp's spans, held back to see whether they
    /// come to a single pixel (see `stamp`).
    held: Vec<(i32, i32, i32)>,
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
    pub fn new(mut brush: Brush) -> Self {
        let texture = brush.texture.take();
        // A centered circle (after merging repeated points, as `flatten`
        // does) with even squash: rotation changes nothing (see `turns`).
        let centered_circle =
            matches!(merge_repeats(&brush.tip)[..], [p] if p.x == 0.0 && p.y == 0.0);
        let turns = !(centered_circle && brush.squash_x == brush.squash_y);
        // Inner rotation turns the tip *before* squash, and a centered
        // circle turned is the same circle: so it's skipped, which keeps
        // the circle polygon's symmetry (and a squashed one's band level).
        let inner_rotation = if centered_circle {
            0.0
        } else {
            brush.inner_rotation
        };
        let cage =
            Affine::scaling(brush.squash_x, brush.squash_y).after(Affine::rotation(inner_rotation));
        // Curve detail for the tip: enough for the largest this stroke's
        // stamps can get.
        let outline: Vec<Vec2> = flatten(&brush.tip, brush.max_px_per_unit())
            .into_iter()
            .map(|p| cage.apply(p))
            .collect();
        let reach = outline.iter().map(|p| p.length()).fold(0.0, f64::max);
        let band = narrowest_band(&outline);
        Self {
            brush,
            texture,
            color: 0,
            seed: 0,
            stamps: 0,
            outline,
            reach,
            band,
            turns,
            last_thin: None,
            path: PixelPath::default(),
            held: Vec::new(),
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
        target: &mut dyn Target,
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
                self.stamp(sample, canvas, target)?;
            }
            // A segment can be drawn once the sample after its end exists.
            while self.next_segment + 2 < self.samples.len() {
                self.draw_segment(self.next_segment, canvas, target)?;
                self.next_segment += 1;
            }
        }
        Ok(())
    }

    /// The stroke has ended: draw what's left of the path.
    pub fn finish(&mut self, canvas: Canvas, target: &mut dyn Target) -> Result<(), Error> {
        while self.next_segment + 1 < self.samples.len() {
            self.draw_segment(self.next_segment, canvas, target)?;
            self.next_segment += 1;
        }
        Ok(())
    }

    /// Walk the curve from `samples[i]` to `samples[i + 1]`, stamping at the
    /// brush's spacing.
    fn draw_segment(
        &mut self,
        i: usize,
        canvas: Canvas,
        target: &mut dyn Target,
    ) -> Result<(), Error> {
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
                // The stamp itself sits on the same 1/16-pixel grid as the
                // samples. Curve math leaves float noise (~1e-15 px) even on
                // a straight path; on a path exactly along a pixel boundary,
                // that noise would flip a small stamp between two rows. (The
                // walk carries on from the exact position.)
                let stamp = Sample {
                    x: snap_position(position.x),
                    y: snap_position(position.y),
                    pressure,
                    rotation,
                    time: s1.time + (s2.time - s1.time) * u,
                };
                self.stamp(stamp, canvas, target)?;
                distance -= along;
                previous = position;
                self.since_stamp = 0.0;
            }
            self.since_stamp += distance;
            previous = point;
        }
        Ok(())
    }

    /// Distance to the next stamp at this pressure, in pixels: the brush's
    /// spacing is a fraction of the stamp's *narrowest* width (a round
    /// tip's diameter, a square's side, a nib's thickness), but at least of
    /// one pixel, the width thin stamps are drawn at. Measuring across the
    /// narrow side keeps a convex tip moving sideways overlapping itself at
    /// small spacings; the one-pixel floor keeps large spacings meaningful
    /// for line tips (hatching).
    fn spacing(&self, pressure: f64) -> f64 {
        let size = self.brush.size * self.brush.pressure_size.apply(pressure);
        let by_pressure = self.brush.pressure_spacing.apply(pressure);
        let width = (size * self.band.width).max(1.0);
        (self.brush.spacing * width * by_pressure).max(MIN_SPACING_PX)
    }

    /// Paint one stamp: the tip, through the cage, rotated, sized and moved
    /// to the sample's position, masked by the texture if there is one.
    fn stamp(&mut self, at: Sample, canvas: Canvas, target: &mut dyn Target) -> Result<(), Error> {
        let number = self.stamps;
        self.stamps += 1;
        let size = self.brush.size * self.brush.pressure_size.apply(at.pressure);
        // Rotation jitter and scatter move this stamp off its place on the
        // path (or leave it, when the brush has neither).
        let (at, jittered, scattered) = self.dynamics(at, number, size);
        // A stamp turned or moved at random stands on its own: no strip
        // joining it to the previous thin stamp, or the next to it (see
        // `draw`), as those assume neighbors lined up along the path.
        let alone = jittered || scattered;
        if alone {
            self.last_thin = None;
        }
        // The texture is lent out for the stamp (`draw` needs `&mut self`
        // while the mask borrows the texture), then put back.
        let texture = self.texture.take();
        let center = Vec2::new(at.x, at.y);
        // Placed with the brush rotation even where the tip itself isn't
        // turned (a round tip): the texture still turns with the brush.
        let squash = (self.brush.squash_x, self.brush.squash_y);
        let mask = texture
            .as_ref()
            .map(|t| t.for_stamp(center, size, at.rotation, squash));
        let result = self.stamp_masked(at, size, center, scattered, mask.as_ref(), canvas, target);
        self.texture = texture; // (`mask`, which borrowed it, is unused from here)
        if alone {
            self.last_thin = None;
        }
        result
    }

    /// Apply the brush's rotation jitter and scatter to stamp number
    /// `number`, of size `size`, placed on the path at `at`: the sample to
    /// stamp at instead, and whether it was turned and whether moved. The
    /// amounts follow pressure, by their curves; an amount of 0 leaves the
    /// stamp exactly as it was.
    fn dynamics(&self, mut at: Sample, number: u64, size: f64) -> (Sample, bool, bool) {
        let roll = |channel| random(self.seed, number, channel);
        // (The curves only matter when there's an amount for them to scale:
        // skipped otherwise, as for every brush without jitter or scatter.)
        let jitter = if self.brush.rotation_jitter > 0.0 {
            self.brush.rotation_jitter * self.brush.pressure_jitter.apply(at.pressure)
        } else {
            0.0
        };
        let jittered = jitter > 0.0;
        if jittered {
            // Anywhere from −jitter to +jitter degrees, evenly.
            at.rotation += (2.0 * roll(JITTER) - 1.0) * jitter;
        }
        let reach = if self.brush.scatter > 0.0 {
            self.brush.scatter * self.brush.pressure_scatter.apply(at.pressure) * size
        } else {
            0.0
        };
        let scattered = reach > 0.0;
        if scattered {
            // A point evenly spread over the circle of radius `reach`: a
            // random direction, and a distance whose square is even (an
            // even distance would crowd stamps toward the middle, where
            // the rings are smaller). Snapped to the 1/16-pixel grid like
            // every stamp center, so pixels are decided the same way.
            let angle = roll(SCATTER_ANGLE) * std::f64::consts::TAU;
            let distance = reach * roll(SCATTER_DISTANCE).sqrt();
            at.x = snap_position(at.x + distance * libm::cos(angle));
            at.y = snap_position(at.y + distance * libm::sin(angle));
        }
        (at, jittered, scattered)
    }

    #[allow(clippy::too_many_arguments)] // all of it is one stamp's
    fn stamp_masked(
        &mut self,
        at: Sample,
        size: f64,
        center: Vec2,
        scattered: bool,
        mask: Option<&StampMask>,
        canvas: Canvas,
        target: &mut dyn Target,
    ) -> Result<(), Error> {
        #[cfg(test)]
        self.stamp_centers.push(center);

        // Skip stamps entirely off the canvas, before transforming anything.
        // (A one-pixel margin, because the thin-stamp line below paints the
        // pixels points are in, not just pixels whose centers are covered.)
        let reach = self.reach * size;
        if center.x + reach < -1.0
            || center.y + reach < -1.0
            || center.x - reach > canvas.width as f64 + 1.0
            || center.y - reach > canvas.height as f64 + 1.0
        {
            self.last_thin = None;
            self.path = PixelPath::default();
            return Ok(());
        }

        let rotation = if self.turns { at.rotation } else { 0.0 };
        let transform = Affine::translation(center)
            .after(Affine::scaling(size, size))
            .after(Affine::rotation(rotation));
        let color = self.color;

        // Pixel perfect: a stamp that paints a single pixel joins the pixel
        // path (see `PixelPath`). Whether it does is decided by what it
        // paints, not by its shape: stamps up to 2 px across often come to
        // one pixel (a 1.2 px round, a short line tip whose ends share a
        // pixel), and tapering tails pass through those sizes. So a small stamp's spans are held back, then either handed
        // to the path as one pixel or painted as they are.
        //
        // Not for a scattered stamp: scattered single pixels are dots, not
        // a line, so there are no corners to clean up (and the path would
        // join them up). It's painted as it is, and the path starts over.
        if self.brush.pixel_perfect && reach <= 1.0 && !scattered {
            let mut held = std::mem::take(&mut self.held);
            held.clear();
            let result = self.draw(transform, size, at.pressure, canvas, &mut |y, x0, x1| {
                held.push((y, x0, x1));
                Ok(())
            });
            let single = single_pixel(&held);
            let painted = result.and_then(|()| match single {
                // The path draws it; no thin-stamp strip from a path pixel.
                Some(pixel) if mask.is_none_or(|m| m.paints(pixel.0, pixel.1)) => {
                    self.last_thin = None;
                    self.path.step(pixel, color, target)
                }
                // A single pixel the texture doesn't paint: nothing, and a
                // gap in the path (which never forms an L).
                Some(_) => {
                    self.last_thin = None;
                    self.path = PixelPath::default();
                    Ok(())
                }
                None => {
                    self.path = PixelPath::default();
                    held.iter()
                        .try_for_each(|&(y, x0, x1)| put(target, mask, canvas, y, x0, x1, color))
                }
            });
            self.held = held;
            return painted;
        }
        self.path = PixelPath::default();
        self.draw(transform, size, at.pressure, canvas, &mut |y, x0, x1| {
            put(target, mask, canvas, y, x0, x1, color)
        })
    }

    /// Draw one stamp's pixels into `sink`: as a one-pixel line if it's
    /// thin, otherwise filled.
    fn draw(
        &mut self,
        transform: Affine,
        size: f64,
        pressure: f64,
        canvas: Canvas,
        sink: &mut SpanSink,
    ) -> Result<(), Error> {
        // A thin stamp, one whose narrowest band is at most a pixel wide (a
        // line tip, a sub-pixel capsule, a nib at light pressure), would
        // cover pixel centers only here and there: dots or a broken line.
        // It fits within a one-pixel band, so it's drawn as a one-pixel line
        // along that band instead, whatever its shape.
        if self.band.width * size <= THIN_PX {
            let (from, to) = self.thin_line(transform);
            // Each thin stamp is its own one-pixel line. Moving sideways at
            // an angle, two consecutive lines can sit diagonally apart,
            // leaving pixels between them unpainted (a checkerboard at
            // 45°). So when stamps are meant to be at most a pixel apart
            // (the brush's spacing at this pressure), the strip between the
            // two lines is filled too. Farther apart (a line tip with wide
            // spacing: hatching), the gap is meant to be there.
            //
            // The decision uses the nominal spacing, which is the same for
            // every pair, not the measured distance: snapped positions vary
            // that by up to ~0.09 px, and near 1 px apart some pairs would
            // pass and others not, giving patchy strokes. The distance check
            // is only a guard (e.g. against a pair split by an off-canvas
            // stretch, which resets `last_thin` anyway).
            if let Some((last_from, last_to)) = self.last_thin {
                let middle = |a: Vec2, b: Vec2| a.add(b).scale(0.5);
                let distance = middle(last_from, last_to).sub(middle(from, to)).length();
                if self.spacing(pressure) <= 1.0 && distance <= 1.5 {
                    let strip = [last_from, last_to, to, from];
                    self.filler.fill(&strip, 0..canvas.height, sink)?;
                }
            }
            self.last_thin = Some((from, to));
            return pixel_line(from, to, sink);
        }
        self.last_thin = None;
        self.stamp_points.clear();
        self.stamp_points
            .extend(self.outline.iter().map(|&p| transform.apply(p)));
        let covered = self
            .filler
            .fill(&self.stamp_points, 0..canvas.height, sink)?;
        if !covered {
            // Over a pixel wide every way, yet between pixel centers: a
            // small shape (under about 1.4 px if roundish; a spindly or
            // concave one can be bigger). Paint the pixel under its middle,
            // so it never vanishes.
            let middle = snap(transform.apply(self.band.from.add(self.band.to).scale(0.5)));
            pixel_line(middle, middle, sink)?;
        }
        Ok(())
    }

    /// The line a thin stamp is drawn as: its band's center line, pulled in
    /// by half a pixel at each end. The pull-in matches the pixel-center
    /// rule: a stamp up to a pixel long paints exactly one pixel (the one
    /// under its middle), and a longer one about one pixel per pixel of
    /// length, not one extra.
    ///
    /// The ends are rounded to the 1/16-pixel grid, like stamp centers: a
    /// rotated outline carries float noise, and an end landing a rounding
    /// error either side of a pixel edge would otherwise pick either pixel.
    fn thin_line(&self, transform: Affine) -> (Vec2, Vec2) {
        let (a, b) = (
            transform.apply(self.band.from),
            transform.apply(self.band.to),
        );
        let length = b.sub(a).length();
        if length <= 1.0 {
            let middle = snap(a.add(b).scale(0.5));
            return (middle, middle);
        }
        let inset = b.sub(a).scale(0.5 / length);
        (snap(a.add(inset)), snap(b.sub(inset)))
    }
}

/// Paint row `y`, columns `x0..x1`, `color`: all of it, or with a texture,
/// the parts its mask paints.
fn put(
    target: &mut dyn Target,
    mask: Option<&StampMask>,
    canvas: Canvas,
    y: i32,
    x0: i32,
    x1: i32,
    color: u8,
) -> Result<(), Error> {
    match mask {
        None => target.fill_span(y, x0, x1, color),
        Some(mask) => mask.filter(y, x0, x1, canvas.width, |y, a, b| {
            target.fill_span(y, a, b, color)
        }),
    }
}

/// A point rounded to the 1/16-pixel grid.
fn snap(p: Vec2) -> Vec2 {
    Vec2::new(snap_position(p.x), snap_position(p.y))
}

/// The pixel `(x, y)` that `spans` (row, first column, end column) paint,
/// if they paint exactly one (any number of times); otherwise `None`.
fn single_pixel(spans: &[(i32, i32, i32)]) -> Option<(i32, i32)> {
    let mut pixels = spans
        .iter()
        .flat_map(|&(y, x0, x1)| (x0..x1).map(move |x| (x, y)));
    let first = pixels.next()?;
    pixels.all(|p| p == first).then_some(first)
}

/// **Pixel-perfect strokes.** Stamps that paint a single pixel (see
/// `stamp`) make a path of pixels, each touching the one before. Wherever the path
/// turns a corner it tends to leave an "L": three pixels where the middle
/// one touches both neighbours side-on and those two touch diagonally.
/// Pixel artists remove those middle pixels: the line then steps cleanly
/// from diagonal to diagonal. (Aseprite calls this "pixel perfect".)
///
/// Each new pixel is painted at once, so drawing shows no lag. But the
/// newest pixel is provisional: if the next one turns it into the middle of
/// an L, it is put back to the value it had just before being painted.
/// (Which keeps it painted, if this stroke had already crossed that pixel.)
/// Pixels that don't touch (a dotted brush with wide spacing) never form an
/// L, so the rule never removes them.
#[derive(Default)]
struct PixelPath {
    /// The pixel before `last`: settled, never taken back.
    before: Option<(i32, i32)>,
    /// The newest pixel, and the value it had before this stroke painted
    /// it (for taking it back).
    last: Option<((i32, i32), u8)>,
}

impl PixelPath {
    /// The path reaches pixel `p`, painted `color`.
    fn step(&mut self, p: (i32, i32), color: u8, target: &mut dyn Target) -> Result<(), Error> {
        let paint = |p: (i32, i32), target: &mut dyn Target| {
            let was = target.pixel(p.0, p.1);
            target.fill_span(p.1, p.0, p.0 + 1, color)?;
            Ok::<_, Error>((p, was))
        };
        match (self.before, self.last) {
            // Still on the same pixel: nothing new.
            (_, Some((last, _))) if last == p => {}
            // The newest pixel turned out to be an L's corner: take it back,
            // and `p` takes its place after `before`.
            (Some(before), Some((last, was))) if is_l_corner(before, last, p) => {
                target.fill_span(last.1, last.0, last.0 + 1, was)?;
                self.last = Some(paint(p, target)?);
            }
            // Otherwise the newest pixel is settled, and `p` is the newest.
            (_, last) => {
                self.before = last.map(|(pixel, _)| pixel);
                self.last = Some(paint(p, target)?);
            }
        }
        Ok(())
    }
}

/// Whether `b` is the corner of an L from `a` to `c`: side-on to both, while
/// `a` and `c` touch diagonally.
fn is_l_corner(a: (i32, i32), b: (i32, i32), c: (i32, i32)) -> bool {
    let side_on = |p: (i32, i32), q: (i32, i32)| (p.0 - q.0).abs() + (p.1 - q.1).abs() == 1;
    let diagonal = (a.0 - c.0).abs() == 1 && (a.1 - c.1).abs() == 1;
    side_on(a, b) && side_on(b, c) && diagonal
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
            pressure_spacing: PressureCurve::default(),
            rotation_jitter: 0.0,
            scatter: 0.0,
            pressure_jitter: PressureCurve::default(),
            pressure_scatter: PressureCurve::default(),
            pixel_perfect: true,
            texture: None,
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

    /// A stroke painting palette index 1 (a stroke's color is otherwise
    /// set by the document).
    fn painting(brush: Brush) -> Stroke {
        let mut stroke = Stroke::new(brush);
        stroke.color = 1;
        stroke
    }

    /// A 64×64 canvas of palette indices for tests.
    struct Grid {
        cells: Vec<u8>,
        /// How many spans were painted.
        spans: usize,
    }

    impl Grid {
        fn new() -> Self {
            Grid {
                cells: vec![0; 64 * 64],
                spans: 0,
            }
        }

        fn painted(&self) -> Vec<bool> {
            self.cells.iter().map(|&c| c != 0).collect()
        }
    }

    impl Target for Grid {
        fn fill_span(&mut self, y: i32, x0: i32, x1: i32, value: u8) -> Result<(), Error> {
            self.spans += 1;
            if (0..64).contains(&y) {
                for x in x0.max(0)..x1.min(64) {
                    self.cells[(y * 64 + x) as usize] = value;
                }
            }
            Ok(())
        }

        fn pixel(&self, x: i32, y: i32) -> u8 {
            let inside = (0..64).contains(&x) && (0..64).contains(&y);
            if inside {
                self.cells[(y * 64 + x) as usize]
            } else {
                0
            }
        }
    }

    /// Run a stroke into a 64×64 grid, adding samples in batches of `batch`.
    fn paint(brush: Brush, samples: &[Sample], batch: usize) -> Vec<bool> {
        let mut grid = Grid::new();
        let mut stroke = painting(brush);
        for chunk in samples.chunks(batch) {
            stroke.add(chunk, CANVAS, &mut grid).unwrap();
        }
        stroke.finish(CANVAS, &mut grid).unwrap();
        grid.painted()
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
    fn a_two_point_tip_draws_a_one_pixel_line() {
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
        assert!((19..=21).contains(&count(&grid)), "{}", count(&grid));
    }

    fn line_tip(size: f64, radius: f64) -> Brush {
        let end = |x: f64| TipPoint { x, y: 0.0, radius };
        Brush {
            tip: vec![end(-0.5), end(0.5)],
            ..round(size)
        }
    }

    fn at(x: f64, y: f64, rotation: f64) -> Sample {
        Sample {
            rotation,
            ..sample(x, y)
        }
    }

    #[test]
    fn small_round_brushes_ignore_rotation() {
        // These painted 2 pixels before (float noise in a rotated outline).
        assert_eq!(count(&paint(round(1.0), &[at(21.0, 30.5, 20.5)], 1)), 1);
        for rotation in [22.5, 45.0] {
            let grid = paint(
                round(1.0),
                &[at(5.0, 10.0, rotation), at(50.0, 10.0, rotation)],
                1,
            );
            for x in 6..50 {
                let rows = (0..64).filter(|&y| grid[y * 64 + x]).count();
                assert_eq!(rows, 1, "rotation {rotation}, column {x}");
            }
        }
        // For round tips of any size, rotation changes nothing at all.
        for size in [1.5, 2.0, 3.0, 4.0] {
            for rotation in [7.0, 20.0, 40.0] {
                let turned = paint(round(size), &[at(30.3, 30.7, rotation)], 1);
                assert_eq!(turned, paint(round(size), &[at(30.3, 30.7, 0.0)], 1));
            }
        }
    }

    #[test]
    fn line_tips_draw_whole_lines_at_any_angle() {
        // A one-pixel line of length L at angle θ covers about
        // L·max(|cos θ|, |sin θ|) pixels (one per step along its long axis).
        let pixels = |length: f64, degrees: f64| {
            let r = f64::to_radians(degrees);
            length * libm::fabs(libm::cos(r)).max(libm::fabs(libm::sin(r)))
        };
        let about = |n: usize, expected: f64| (n as f64 - expected).abs() <= 1.5;
        for i in 0..16 {
            for k in 0..8 {
                let rotation = k as f64 * 45.0;
                let (x, y) = (30.0 + i as f64 / 16.0, 30.0 + (15 - i) as f64 / 16.0);
                // A line tip 8 px long paints a line, never a dot (a
                // rounding sliver used to "cover" one pixel center at 315°)...
                let line = paint(line_tip(8.0, 0.0), &[at(x, y, rotation)], 1);
                let n = count(&line);
                assert!(about(n, pixels(8.0, rotation)), "{rotation}°: {n}");
                // ...the same pixels as the same line turned 180°...
                let turned = paint(line_tip(8.0, 0.0), &[at(x, y, rotation + 180.0)], 1);
                assert_eq!(line, turned, "{rotation}° vs +180°");
                // ...and so does a capsule much thinner than a pixel (it
                // covers a few pixel centers, which used to be all it drew;
                // and adding those to the line gave two lines side by side).
                let capsule = paint(line_tip(12.0, 0.005), &[at(x, y, rotation)], 1);
                let n = count(&capsule);
                assert!(about(n, pixels(12.0, rotation)), "capsule {rotation}°: {n}");
                // A line tip 1 px long paints exactly one pixel.
                assert_eq!(
                    count(&paint(line_tip(1.0, 0.0), &[at(x, y, rotation)], 1)),
                    1
                );
            }
        }
    }

    #[test]
    fn thin_tips_leave_no_gaps() {
        // A line tip moving sideways: every row it crosses gets paint (its
        // spacing is based on its width, which is none).
        let grid = paint(
            line_tip(16.0, 0.0),
            &[sample(30.0, 5.0), sample(30.0, 55.0)],
            1,
        );
        for y in 5..55 {
            assert!(grid[y * 64 + 30], "gap at row {y}");
        }
        // A light-pressure nib (4 × 0.8 px), moving along its own angle:
        // one unbroken line, every column painted.
        let mut nib = round(4.0);
        nib.tip = vec![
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
        nib.squash_y = 0.2;
        for angle in [20.0_f64, 30.0, 60.0] {
            let (dx, dy) = (libm::cos(angle.to_radians()), libm::sin(angle.to_radians()));
            let grid = paint(
                nib.clone(),
                &[
                    at(10.0, 10.0, angle),
                    at(10.0 + 40.0 * dx, 10.0 + 40.0 * dy, angle),
                ],
                1,
            );
            let (x_end, y_end) = ((10.0 + 40.0 * dx) as usize, (10.0 + 40.0 * dy) as usize);
            for x in 11..x_end {
                assert!(
                    (0..64).any(|y| grid[y * 64 + x]),
                    "{angle}°: column {x} empty"
                );
            }
            for y in 11..y_end {
                assert!((0..64).any(|x| grid[y * 64 + x]), "{angle}°: row {y} empty");
            }
        }
    }

    fn tip(points: &[(f64, f64)]) -> Vec<TipPoint> {
        points
            .iter()
            .map(|&(x, y)| TipPoint { x, y, radius: 0.0 })
            .collect()
    }

    const SQUARE: [(f64, f64); 4] = [(-0.5, -0.5), (0.5, -0.5), (0.5, 0.5), (-0.5, 0.5)];

    #[test]
    fn a_self_crossing_tip_is_filled_not_thinned() {
        // A bowtie: two triangles meeting at the middle. Its outline's
        // signed area cancels to zero, but it is a wide shape; it must fill.
        let mut bowtie = round(30.0);
        bowtie.tip = tip(&[(-0.5, -0.5), (0.5, 0.5), (0.5, -0.5), (-0.5, 0.5)]);
        let n = count(&paint(bowtie, &[sample(32.0, 32.0)], 1));
        assert!((400..=500).contains(&n), "{n}");
    }

    #[test]
    fn small_brushes_are_symmetric() {
        // Turning the picture 90° turns the result 90°: a tap on a vertical
        // pixel edge paints as many pixels as one on a horizontal edge.
        for size in [1.1, 1.3, 1.4, 2.0, 2.5] {
            let a = count(&paint(round(size), &[sample(20.0, 30.5)], 1));
            let b = count(&paint(round(size), &[sample(20.5, 30.0)], 1));
            assert_eq!(a, b, "size {size}");
        }
        // A plain square tip just over a pixel never paints a lone diagonal
        // pair (the line along a farthest-apart diagonal used to).
        let mut square = round(1.2);
        square.tip = tip(&SQUARE);
        for i in 0..16 {
            for j in 0..16 {
                let grid = paint(
                    square.clone(),
                    &[sample(20.0 + i as f64 / 16.0, 30.0 + j as f64 / 16.0)],
                    1,
                );
                let painted: Vec<usize> = (0..64 * 64).filter(|&k| grid[k]).collect();
                if let [a, b] = painted[..] {
                    let (dx, dy) = ((a % 64).abs_diff(b % 64), (a / 64).abs_diff(b / 64));
                    assert!(dx == 0 || dy == 0, "diagonal pair at offset {i},{j}");
                }
            }
        }
    }

    #[test]
    fn a_thin_rectangle_draws_along_its_length() {
        // A square tip squashed to a fifth: under a pixel thick up to 5 px
        // long. Moving along its length, it is one row, not a staircase
        // tilted toward its diagonal.
        let mut nib = round(4.0);
        nib.tip = tip(&SQUARE);
        nib.squash_y = 0.2;
        for size in [3.0, 4.0, 4.9] {
            for y in [20.0, 20.25, 20.75] {
                let brush = Brush {
                    size,
                    ..nib.clone()
                };
                let grid = paint(brush, &[sample(10.0, y), sample(50.0, y)], 1);
                let rows = (0..64)
                    .filter(|&r| (0..64).any(|x| grid[r * 64 + x]))
                    .count();
                assert_eq!(rows, 1, "size {size}, y {y}");
            }
        }
    }

    #[test]
    fn spacing_still_works_for_line_tips() {
        // A hatching brush: a line tip with stamps 3 px apart.
        let mut hatch = line_tip(10.0, 0.0);
        hatch.spacing = 3.0;
        let mut stroke = painting(hatch);
        let mut sink = Grid::new();
        stroke
            .add(&[sample(5.0, 30.0), sample(50.0, 30.0)], CANVAS, &mut sink)
            .unwrap();
        stroke.finish(CANVAS, &mut sink).unwrap();
        for pair in stroke.stamp_centers.windows(2) {
            let gap = pair[1].sub(pair[0]).length();
            assert!((gap - 3.0).abs() < 0.1, "gap {gap}");
        }
    }

    #[test]
    fn round_tips_ignore_inner_rotation_and_repeats() {
        for size in [1.5, 2.0, 3.0, 4.0] {
            let plain = paint(round(size), &[at(30.3, 30.7, 0.0)], 1);
            let turned = Brush {
                inner_rotation: 20.5,
                ..round(size)
            };
            assert_eq!(
                paint(turned, &[at(30.3, 30.7, 0.0)], 1),
                plain,
                "size {size}"
            );
            // The same circle given twice is still just a circle.
            let mut doubled = round(size);
            doubled.tip.push(doubled.tip[0]);
            assert_eq!(
                paint(doubled, &[at(30.3, 30.7, 20.5)], 1),
                plain,
                "size {size}"
            );
        }
    }

    #[test]
    fn thin_tips_swept_sideways_at_any_angle_leave_no_holes() {
        // A line tip (16 px) and a thin nib (8 × 0.8 px), each moved 30 px
        // across its own direction: every pixel center well inside the
        // swept area is painted.
        let mut nib = round(8.0);
        nib.tip = tip(&SQUARE);
        nib.squash_y = 0.1;
        // Also at spacings near one pixel, where gaps used to be filled
        // for some stamp pairs and not others.
        let spaced = |spacing: f64| Brush {
            spacing,
            ..line_tip(16.0, 0.0)
        };
        for (brush, half_length) in [
            (line_tip(16.0, 0.0), 8.0),
            (nib, 4.0),
            (spaced(0.95), 8.0),
            (spaced(1.0), 8.0),
        ] {
            for angle in [10.0_f64, 22.5, 30.0, 45.0, 60.0, 67.5] {
                let r = angle.to_radians();
                let (along, across) = ((libm::cos(r), libm::sin(r)), (-libm::sin(r), libm::cos(r)));
                let start = (32.0, 16.0);
                let end = (start.0 + 30.0 * across.0, start.1 + 30.0 * across.1);
                let grid = paint(
                    brush.clone(),
                    &[at(start.0, start.1, angle), at(end.0, end.1, angle)],
                    1,
                );
                for y in 0..64 {
                    for x in 0..64 {
                        let (dx, dy) = (x as f64 + 0.5 - start.0, y as f64 + 0.5 - start.1);
                        let u = dx * along.0 + dy * along.1;
                        let v = dx * across.0 + dy * across.1;
                        if u.abs() <= half_length - 1.5 && (1.5..=28.5).contains(&v) {
                            assert!(grid[y * 64 + x], "{angle}°: hole at ({x}, {y})");
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn squashed_round_tips_stay_level_whatever_their_inner_rotation() {
        // A thin ellipse (8 × 0.8 px): inner rotation turns a circle before
        // it's squashed, which changes nothing, so it must not tilt the
        // line the thin stamp is drawn as. Every tap is one row.
        for inner_rotation in [0.0, 10.0, 45.0] {
            let brush = Brush {
                squash_y: 0.1,
                inner_rotation,
                ..round(8.0)
            };
            for j in 0..16 {
                let grid = paint(
                    brush.clone(),
                    &[sample(30.0 + 3.0 / 16.0, 30.0 + j as f64 / 16.0)],
                    1,
                );
                let rows = (0..64)
                    .filter(|&r| (0..64).any(|x| grid[r * 64 + x]))
                    .count();
                assert_eq!(rows, 1, "inner rotation {inner_rotation}, y offset {j}/16");
            }
        }
    }

    #[test]
    fn rounded_tips_whose_corners_meet_are_fine() {
        // Corner radii big enough that the fillets use up whole sides: the
        // points where they meet are computed twice and land a rounding
        // error apart. This used to panic when measuring the tip.
        for radius in [0.45, 0.5, 1.0] {
            let mut soft = round(3.0);
            soft.tip = [(0.0, -0.5), (0.5, 0.45), (-0.5, 0.45)]
                .iter()
                .map(|&(x, y)| TipPoint { x, y, radius })
                .collect();
            soft.squash_y = 0.2;
            assert!(count(&paint(soft, &[sample(30.0, 30.0), sample(40.0, 34.0)], 1)) > 0);
        }
    }

    /// Painted pixels that are the corner of an L: painted neighbours both
    /// side-on horizontally and side-on vertically.
    fn l_corners(grid: &[bool]) -> usize {
        let at = |x: i32, y: i32| {
            (0..64).contains(&x) && (0..64).contains(&y) && grid[(y * 64 + x) as usize]
        };
        (0..64 * 64)
            .filter(|&i: &i32| {
                let (x, y) = (i % 64, i / 64);
                at(x, y) && (at(x - 1, y) || at(x + 1, y)) && (at(x, y - 1) || at(x, y + 1))
            })
            .count()
    }

    /// A wavy path across the grid: curves in every direction.
    fn wave() -> Vec<Sample> {
        (0..40)
            .map(|i| {
                let t = i as f64;
                sample(4.0 + t * 1.4, 32.0 + 20.0 * libm::sin(t * 0.21))
            })
            .collect()
    }

    #[test]
    fn pixel_perfect_strokes_have_no_l_corners() {
        let plain = Brush {
            pixel_perfect: false,
            ..round(1.0)
        };
        // Diagonals and curves, at sub-pixel offsets: corners without, none with.
        let mut corners_without = 0;
        for k in 0..16 {
            let o = k as f64 / 16.0;
            let path = [sample(3.0 + o, 3.0), sample(30.0 + o, 20.0)];
            assert_eq!(
                l_corners(&paint(round(1.0), &path, 1)),
                0,
                "diagonal, offset {o}"
            );
            corners_without += l_corners(&paint(plain.clone(), &path, 1));
        }
        assert!(
            corners_without > 0,
            "the plain brush should show the corners removed"
        );
        assert_eq!(l_corners(&paint(round(1.0), &wave(), 1)), 0, "wave");
        // A diagonal is now exactly one pixel per step along its long side.
        let diagonal = paint(round(1.0), &[sample(3.5, 3.5), sample(30.5, 20.5)], 1);
        assert_eq!(count(&diagonal), 28);
    }

    #[test]
    fn pixel_perfect_follows_what_stamps_paint_not_their_size() {
        // Stamps a little over a pixel, and a tail tapering through those
        // sizes, often paint one pixel: those join the path, so most
        // corners go. (The rest are stamps that really paint two pixels.)
        let off = |brush: &Brush| Brush {
            pixel_perfect: false,
            ..brush.clone()
        };
        let small = round(1.1);
        let (on, without) = (
            l_corners(&paint(small.clone(), &wave(), 1)),
            l_corners(&paint(off(&small), &wave(), 1)),
        );
        assert!(on * 3 <= without, "1.1 px: {on} corners vs {without}");
        let taper = Brush {
            pressure_size: PressureCurve {
                at_zero: 0.1,
                at_full: 1.0,
                gamma: 1.0,
            },
            ..round(5.0)
        };
        let light: Vec<Sample> = wave()
            .into_iter()
            .enumerate()
            .map(|(i, s)| Sample {
                pressure: 0.1 + 0.1 * i as f64 / 40.0,
                ..s
            })
            .collect();
        let (on, without) = (
            l_corners(&paint(taper.clone(), &light, 1)),
            l_corners(&paint(off(&taper), &light, 1)),
        );
        assert!(on * 3 / 2 <= without, "taper: {on} corners vs {without}");
    }

    #[test]
    fn pixel_perfect_keeps_crossings_and_batching() {
        // A stroke crossing itself: taking back a corner where it crosses
        // its own earlier pixels must not erase them.
        // (A sample every pixel keeps the legs straight between corners.)
        let corners: [(f64, f64); 5] = [
            (5.5, 30.5),
            (40.5, 30.5),
            (40.5, 10.5),
            (20.5, 10.5),
            (20.5, 50.5),
        ];
        let mut path = vec![sample(5.5, 30.5)];
        for leg in corners.windows(2) {
            let ((x0, y0), (x1, y1)) = (leg[0], leg[1]);
            let steps = (x1 - x0).abs().max((y1 - y0).abs()) as usize;
            for i in 1..=steps {
                let t = i as f64 / steps as f64;
                path.push(sample(x0 + (x1 - x0) * t, y0 + (y1 - y0) * t));
            }
        }
        let grid = paint(round(1.0), &path, 1);
        // Row 30, crossed by the last leg at x = 20, keeps every pixel.
        for x in 6..38 {
            assert!(grid[30 * 64 + x], "row 30 lost pixel {x}");
        }
        // Batch sizes never change the result.
        let all = paint(round(1.0), &wave(), wave().len());
        for batch in [1, 2, 3, 7] {
            assert_eq!(paint(round(1.0), &wave(), batch), all, "batch {batch}");
        }
    }

    #[test]
    fn taking_back_a_corner_keeps_what_the_stroke_painted_before() {
        // A loop: right along row 5, up, left, down, and back across row 5
        // the other way. Its last turn makes (5, 5) an L-corner, but the
        // stroke already painted (5, 5) on the way out: it must stay.
        let steps = [
            (3, 5),
            (4, 5),
            (5, 5),
            (6, 5),
            (7, 5), // right
            (7, 4),
            (7, 3), // up
            (6, 3),
            (5, 3), // left
            (5, 4),
            (5, 5),
            (4, 5), // down, then left: (5, 5) is an L-corner
        ];
        let mut grid = Grid::new();
        let mut path = PixelPath::default();
        for p in steps {
            path.step(p, 1, &mut grid).unwrap();
        }
        assert_eq!(grid.pixel(5, 5), 1);
        // The corners of the loop itself were taken back.
        assert_eq!(grid.pixel(7, 5), 0);
        assert_eq!(grid.pixel(7, 3), 0);
    }

    #[test]
    fn pixel_perfect_leaves_dotted_brushes_alone() {
        // One-pixel dots 3 px apart never touch, so none is taken back.
        let dots = Brush {
            spacing: 3.0,
            ..round(1.0)
        };
        let grid = paint(dots, &[sample(4.5, 30.5), sample(52.5, 30.5)], 1);
        assert_eq!(count(&grid), 17); // x = 4, 7, …, 52
    }

    #[test]
    fn a_batch_with_a_bad_sample_is_refused_whole() {
        let mut stroke = painting(round(5.0));
        let mut sink = Grid::new();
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
        assert_eq!(sink.spans, 0);
        assert_eq!(stroke.samples.len(), 1);
    }

    #[test]
    fn a_thin_tip_draws_a_one_pixel_line() {
        // A square tip squashed to 0.05 px tall covers no pixel centers;
        // it is drawn as a one-pixel line along its length instead of
        // vanishing.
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
        assert!((19..=21).contains(&count(&grid)), "{}", count(&grid));
        assert!((0..64).all(|x| !grid[31 * 64 + x] && !grid[33 * 64 + x])); // one row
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
        let mut stroke = painting(brush);
        let mut sink = Grid::new();
        stroke.add(&samples, CANVAS, &mut sink).unwrap();
        stroke.finish(CANVAS, &mut sink).unwrap();
        for c in &stroke.stamp_centers {
            let off = (c.sub(Vec2::new(cx, cy)).length() - r).abs();
            // Sample positions are quantized to 1/16 px, so allow for that.
            assert!(off < 0.25, "stamp at {c:?} is {off} px off the path");
        }
    }

    #[test]
    fn a_one_pixel_brush_draws_one_pixel_wide_lines() {
        // At every 1/16-pixel offset: a horizontal stroke paints exactly
        // one pixel per column, a vertical one exactly one per row.
        for k in 0..16 {
            let offset = 10.0 + k as f64 / 16.0;
            let across = paint(round(1.0), &[sample(5.0, offset), sample(50.0, offset)], 1);
            for x in 6..50 {
                let rows = (0..64).filter(|&y| across[y * 64 + x]).count();
                assert_eq!(rows, 1, "horizontal at y={offset}, column {x}");
            }
            let down = paint(round(1.0), &[sample(offset, 5.0), sample(offset, 50.0)], 1);
            for y in 6..50 {
                let columns = (0..64).filter(|&x| down[y * 64 + x]).count();
                assert_eq!(columns, 1, "vertical at x={offset}, row {y}");
            }
        }
        // A diagonal: no thicker than a staircase of single pixels (at most
        // dx + dy + 1 of them), at any sub-pixel offset.
        for k in 0..16 {
            let o = k as f64 / 16.0;
            let grid = paint(
                round(1.0),
                &[sample(3.0 + o, 3.0), sample(30.0 + o, 20.0)],
                1,
            );
            assert!(
                count(&grid) <= 27 + 17 + 1,
                "diagonal offset {o}: {}",
                count(&grid)
            );
        }
        // A tap anywhere paints exactly the pixel under it. (Pixel 20 owns
        // x in (20, 21]: see `fill::pixel_line`.)
        for i in 1..=16 {
            for j in 1..=16 {
                let (x, y) = (20.0 + i as f64 / 16.0, 30.0 + j as f64 / 16.0);
                let grid = paint(round(1.0), &[sample(x, y)], 1);
                assert_eq!(count(&grid), 1, "tap at ({x}, {y})");
                assert!(grid[30 * 64 + 20]);
            }
        }
    }

    // ----- textures -----------------------------------------------------------

    /// A 2×2 checker texture in `mode`, `scale` pixels a texel.
    fn checker(mode: super::super::TextureMode, scale: u32) -> Option<Texture> {
        Some(Texture {
            width: 2,
            height: 2,
            texels: vec![1, 0, 0, 1],
            mode,
            scale,
            ..Texture::default()
        })
    }

    #[test]
    fn a_tiled_texture_shows_through_the_stroke() {
        use super::super::TextureMode::Tile;
        let solid = paint(round(12.0), &[sample(10.0, 32.0), sample(54.0, 32.0)], 2);
        let brush = Brush {
            texture: checker(Tile, 1),
            ..round(12.0)
        };
        let textured = paint(brush, &[sample(10.0, 32.0), sample(54.0, 32.0)], 2);
        // Exactly the solid stroke's pixels on the canvas's checker.
        for y in 0..64 {
            for x in 0..64 {
                let on_checker = (x + y) % 2 == 0;
                assert_eq!(textured[y * 64 + x], solid[y * 64 + x] && on_checker);
            }
        }
        assert!(count(&textured) > 100);
    }

    #[test]
    fn a_texture_masks_pixel_perfect_paths_too() {
        use super::super::TextureMode::Tile;
        // A one-pixel brush across a column-stripe texture: only the
        // painted columns, and the stroke still never paints elsewhere.
        let stripes = Texture {
            width: 2,
            height: 1,
            texels: vec![1, 0],
            mode: Tile,
            ..Texture::default()
        };
        let brush = Brush {
            texture: Some(stripes),
            ..round(1.0)
        };
        let grid = paint(brush, &[sample(4.5, 10.5), sample(40.5, 30.5)], 1);
        assert!(count(&grid) > 5);
        for (i, &p) in grid.iter().enumerate() {
            assert!(!p || (i % 64) % 2 == 0, "painted an odd column at {i}");
        }
    }

    #[test]
    fn textured_strokes_ignore_batching() {
        use super::super::TextureMode::{Distort, Trim};
        for mode in [Distort, Trim] {
            let brush = Brush {
                texture: checker(mode, 2),
                ..round(9.0)
            };
            let curve: Vec<Sample> = (0..20)
                .map(|i| {
                    at(
                        8.0 + i as f64 * 2.3,
                        30.0 + (i as f64 * 0.7).sin() * 9.0,
                        i as f64 * 7.0,
                    )
                })
                .collect();
            assert_eq!(paint(brush.clone(), &curve, 1), paint(brush, &curve, 7));
        }
    }

    // ----- rotation jitter and scatter ---------------------------------------------

    /// A brush from JSON (shorter than spelling every field out here).
    fn brush(json: &str) -> Brush {
        Brush::from_json(json).unwrap()
    }

    /// A stroke seeded `seed`, run into a grid in batches of `batch`; also
    /// hands back the stroke, for its stamp centers.
    fn paint_seeded(
        brush: Brush,
        seed: u32,
        samples: &[Sample],
        batch: usize,
    ) -> (Vec<bool>, Stroke) {
        let mut grid = Grid::new();
        let mut stroke = painting(brush);
        stroke.seed = seed;
        for chunk in samples.chunks(batch) {
            stroke.add(chunk, CANVAS, &mut grid).unwrap();
        }
        stroke.finish(CANVAS, &mut grid).unwrap();
        (grid.painted(), stroke)
    }

    /// Left to right across the middle of the canvas.
    fn across() -> Vec<Sample> {
        (0..=40).map(|i| sample(12.0 + i as f64, 32.0)).collect()
    }

    #[test]
    fn random_numbers_are_in_range_and_spread_evenly() {
        let numbers: Vec<f64> = (0..10_000).map(|i| random(7, i, JITTER)).collect();
        assert!(numbers.iter().all(|&n| (0.0..1.0).contains(&n)));
        // Evenly spread: each tenth of the range gets about a tenth.
        for tenth in 0..10 {
            let lo = tenth as f64 / 10.0;
            let share = numbers.iter().filter(|&&n| n >= lo && n < lo + 0.1).count();
            assert!((850..1150).contains(&share), "tenth {tenth}: {share}");
        }
        // Each input matters: another seed, stamp or channel, another number.
        let n = random(7, 40, JITTER);
        assert_ne!(n, random(8, 40, JITTER));
        assert_ne!(n, random(7, 41, JITTER));
        assert_ne!(n, random(7, 40, SCATTER_ANGLE));
        assert_eq!(n, random(7, 40, JITTER)); // and the same inputs, the same
    }

    #[test]
    fn a_seed_repeats_a_stroke_exactly_whatever_the_batches() {
        let b = brush(
            r#"{"tip":[{"x":-0.5,"y":0},{"x":0.5,"y":0}],"size":8,"spacing":0.5,
                "rotationJitter":90,"scatter":1}"#,
        );
        let samples = across();
        let (one, _) = paint_seeded(b.clone(), 11, &samples, 1);
        let (seven, _) = paint_seeded(b.clone(), 11, &samples, 7);
        let (other, _) = paint_seeded(b, 12, &samples, 7);
        assert_eq!(one, seven);
        assert_ne!(one, other, "another seed should scatter differently");
    }

    #[test]
    fn scatter_stays_within_its_reach() {
        // Scatter 1.5 of a 4 px stamp: up to 6 px from the path (y = 32),
        // plus the 1/16 px snap.
        let b =
            brush(r#"{"tip":[{"x":0,"y":0,"radius":0.5}],"size":4,"spacing":0.5,"scatter":1.5}"#);
        let (_, stroke) = paint_seeded(b, 3, &across(), 5);
        let offsets: Vec<f64> = stroke.stamp_centers.iter().map(|c| c.y - 32.0).collect();
        assert!(offsets.iter().all(|dy| dy.abs() <= 6.0 + 1.0 / 16.0));
        // And it does scatter: both ways, and some of them far.
        assert!(offsets.iter().any(|&dy| dy > 2.0) && offsets.iter().any(|&dy| dy < -2.0));
    }

    #[test]
    fn scatter_and_jitter_at_zero_leave_strokes_alone() {
        // Pressure can bring an amount to 0 (here at full pressure): such
        // stamps are exactly where and how they'd be without it.
        let plain = r#"{"tip":[{"x":-0.5,"y":0},{"x":0.5,"y":0.2}],"size":9,"spacing":0.3"#;
        let zeroed = format!(
            r#"{plain},"rotationJitter":45,"scatter":2,
                "pressureJitter":{{"atZero":1,"atFull":0}},
                "pressureScatter":{{"atZero":1,"atFull":0}}}}"#
        );
        let samples = across();
        assert_eq!(
            paint_seeded(brush(&format!("{plain}}}")), 5, &samples, 4).0,
            paint_seeded(brush(&zeroed), 5, &samples, 4).0
        );
    }

    #[test]
    fn rotation_jitter_turns_a_line_tip() {
        // A horizontal line tip drawn along a horizontal path stays on its
        // row; jittered up to 90°, its stamps tilt off it.
        let line = r#"{"tip":[{"x":-0.5,"y":0},{"x":0.5,"y":0}],"size":9,"spacing":2"#;
        let rows = |painted: &[bool]| {
            (0..64)
                .filter(|y| (0..64).any(|x| painted[y * 64 + x]))
                .count()
        };
        let samples = across();
        let (straight, _) = paint_seeded(brush(&format!("{line}}}")), 9, &samples, 3);
        let (jittered, _) = paint_seeded(
            brush(&format!(r#"{line},"rotationJitter":90}}"#)),
            9,
            &samples,
            3,
        );
        assert_eq!(rows(&straight), 1);
        assert!(rows(&jittered) > 3);
    }

    #[test]
    fn scattered_single_pixels_are_painted_as_they_are() {
        // Pixel perfect joins single-pixel stamps into a path and drops
        // pixels at its L-corners; scattered ones aren't a path, so pixel
        // perfect leaves them be: the same pixels as with it off.
        let dots = r#"{"tip":[{"x":0,"y":0,"radius":0.5}],"size":1,"spacing":0.5,"scatter":2"#;
        let samples = across();
        let (perfect, _) = paint_seeded(brush(&format!("{dots}}}")), 21, &samples, 6);
        let (plain, _) = paint_seeded(
            brush(&format!(r#"{dots},"pixelPerfect":false}}"#)),
            21,
            &samples,
            6,
        );
        assert_eq!(perfect, plain);
        // (Without scatter, pixel perfect does change this stroke's pixels:
        // so the comparison above is a real one.)
        let line = r#"{"tip":[{"x":0,"y":0,"radius":0.5}],"size":1,"spacing":0.5"#;
        let wavy: Vec<Sample> = (0..=40)
            .map(|i| sample(12.0 + i as f64, 32.0 + (i as f64 * 0.7).sin() * 4.0))
            .collect();
        assert_ne!(
            paint_seeded(brush(&format!("{line}}}")), 0, &wavy, 6).0,
            paint_seeded(
                brush(&format!(r#"{line},"pixelPerfect":false}}"#)),
                0,
                &wavy,
                6
            )
            .0
        );
    }
}
