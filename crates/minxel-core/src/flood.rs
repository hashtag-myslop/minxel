//! **Flood fill**: the bucket tool's engine (`Document::fill`).
//!
//! A fill paints the *region* around a pixel: every pixel reachable from it
//! by steps up, down, left or right (never diagonally) through pixels of
//! the same color. Steps never go diagonally so that a one-pixel diagonal
//! line still holds a fill in: the pixel-art convention, without which a
//! fill leaks through every diagonal of a lineart.
//!
//! "The same color" is exact: palettes have no near colors, so there's no
//! tolerance. Colors are compared after following replacements (a removed
//! color counts as the one that replaced it, and one replaced by
//! transparency counts as empty), so the region is what the eye sees.
//!
//! What the fill "sees" to find its region is a choice (`FillSource`): the
//! layer it paints on (the default), or everything visible, so lineart on
//! one layer bounds a fill on another. So is how far it reaches
//! (`FillExtent`): the connected region (the default), or every pixel of
//! that color, anywhere. And a connected fill may close small gaps in the
//! lines around it (`FillOptions::close_gaps`, `gaps.rs`).
//!
//! **How:** a scanline fill (`scan`). A bitmap of visited pixels makes sure
//! no pixel joins two spans (or is painted twice), which also makes it
//! safe to paint as it goes: a painted pixel is visited, so its new color
//! is never mistaken for part of the region. Memory beyond the layer: one
//! bit per canvas pixel (8 MB at the largest canvas, 8192×8192), and the
//! waiting seeds; closing gaps takes more (`gaps.rs`).

use std::collections::VecDeque;

use crate::error::Error;
use crate::gaps;
use crate::layer::Layer;

/// What a fill looks at to find the region it paints (owner, 2026-12-28:
/// both are useful; the layer is the default).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FillSource {
    /// The layer being painted: the region is that layer's own color
    /// around the tapped pixel, whatever other layers show.
    Layer,
    /// Every visible layer, as composited: the region is the color the
    /// eye sees around the tapped pixel (the topmost visible paint), so
    /// lineart on another layer holds the fill in.
    Visible,
    /// The visible **reference layers** (`Layer::reference`), composited:
    /// just the lineart, whatever else is painted (owner, 2026-12-29). So
    /// flats can go on their own layer, and fills there don't stop at each
    /// other, only at the lines. `Document::fill` refuses it with no
    /// reference layer visible.
    Reference,
}

/// How far a fill reaches (owner, 2026-12-28).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum FillExtent {
    /// The region around the tapped pixel: what's connected to it by steps
    /// up, down, left or right through its color.
    Connected,
    /// Every pixel of the tapped pixel's color, connected or not.
    Everywhere,
}

/// A fill's choices (`Document::fill`). The default sees the painted layer
/// and fills the connected region: an ordinary bucket fill.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FillOptions {
    pub source: FillSource,
    pub extent: FillExtent,
    /// Close gaps in the lines around the region up to this many pixels
    /// wide (0: don't), so a fill doesn't leak out through a small break
    /// in a lineart (owner, 2026-12-29). Connected fills only. More than
    /// `MAX_FILL_GAP` is refused (`Error::InvalidGapSize`). See `gaps.rs`.
    ///
    /// Gaps come in steps of two: the brush that closes them has a radius
    /// of whole pixels, half the gap rounded up, so a setting of 3 behaves
    /// exactly as 4 does (the app's slider goes in twos).
    pub close_gaps: u32,
}

/// The widest gap a fill closes (`FillOptions::close_gaps`): wider ones
/// are wide enough to mean an opening, and the work grows with it.
pub const MAX_FILL_GAP: u32 = 32;

impl Default for FillOptions {
    fn default() -> Self {
        FillOptions {
            source: FillSource::Layer,
            extent: FillExtent::Connected,
            close_gaps: 0,
        }
    }
}

/// A rectangle of the canvas: left, top, width, height.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct Rect {
    pub x: u32,
    pub y: u32,
    pub w: u32,
    pub h: u32,
}

impl Rect {
    pub fn contains(&self, x: u32, y: u32) -> bool {
        x >= self.x && y >= self.y && x - self.x < self.w && y - self.y < self.h
    }
    fn right(&self) -> u32 {
        self.x + self.w
    }
    fn bottom(&self) -> u32 {
        self.y + self.h
    }
}

/// One bit per pixel of a rectangle of the canvas (taking canvas
/// coordinates), row by row: which pixels are in some set, say the ones a
/// fill has already looked at.
#[derive(Clone)]
pub(crate) struct Bits {
    bits: Vec<u64>,
    area: Rect,
}

impl Bits {
    pub fn new(area: Rect) -> Self {
        let pixels = area.w as usize * area.h as usize;
        Bits {
            bits: vec![0; pixels.div_ceil(64)],
            area,
        }
    }

    fn index(&self, x: u32, y: u32) -> (usize, u64) {
        let i = (y - self.area.y) as usize * self.area.w as usize + (x - self.area.x) as usize;
        (i / 64, 1 << (i % 64))
    }

    /// Whether (x, y), which is inside the rectangle, is in the set. Not
    /// checked in release builds: a fill looks at every pixel, and the
    /// check cost a plain fill about 8%. (Outside the rectangle, x past its
    /// width would silently read the next row.)
    pub fn get(&self, x: u32, y: u32) -> bool {
        debug_assert!(
            self.area.contains(x, y),
            "({x}, {y}) outside the bits' area"
        );
        let (word, bit) = self.index(x, y);
        self.bits[word] & bit != 0
    }

    /// Put (x, y), which is inside the rectangle, in the set.
    pub fn set(&mut self, x: u32, y: u32) {
        let (word, bit) = self.index(x, y);
        self.bits[word] |= bit;
    }

    /// `n` (1 to 64) pixels' bits along a row at once, from (x, y)
    /// rightward, which all lie inside the rectangle: bit k is (x + k, y).
    pub fn row_bits(&self, x: u32, y: u32, n: u32) -> u64 {
        let i = (y - self.area.y) as usize * self.area.w as usize + (x - self.area.x) as usize;
        let (word, offset) = (i / 64, i % 64);
        let mut bits = self.bits[word] >> offset;
        if offset > 0 && word + 1 < self.bits.len() {
            bits |= self.bits[word + 1] << (64 - offset);
        }
        if n < 64 { bits & ((1 << n) - 1) } else { bits }
    }
}

/// The scanline flood every fill is made of: from `seed`, find every pixel
/// of `bounds` reachable by steps up, down, left or right through pixels
/// `inside` says are in, each once, and hand them to `span` a row's run at
/// a time (`y`, `left`, `right` exclusive) as they're found. Found pixels
/// are added to `visited`, and pixels already in it count as out: so the
/// caller can paint as it goes (a painted pixel's new color never counts)
/// or pass a set it's building.
///
/// `state` is handed to both closures, so `span` can change what `inside`
/// looks at (painting a layer) without the two borrowing it at once.
///
/// Each step takes a seed pixel, widens it into the longest run of pixels
/// in along its row (a span), and seeds the runs of pixels in just above
/// and below it. Seeds wait in a queue and are taken oldest first, so the
/// fill spreads row by row and the waiting seeds stay about a row or two's
/// worth. (A stack, newest first, dives ahead and leaves seeds piling up
/// behind it: filling around a fine dither at 8192² took 330 MB of seeds
/// instead of a few.) A pixel may be *looked at* a few times (widening,
/// then the scans from the rows above and below) but joins one span.
pub(crate) fn scan<S: ?Sized>(
    state: &mut S,
    bounds: Rect,
    seed: (u32, u32),
    visited: &mut Bits,
    inside: impl Fn(&S, u32, u32) -> bool,
    mut span: impl FnMut(&mut S, u32, u32, u32) -> Result<(), Error>,
) -> Result<(), Error> {
    let is_in =
        |state: &S, visited: &Bits, x: u32, y: u32| !visited.get(x, y) && inside(state, x, y);
    if !bounds.contains(seed.0, seed.1) || !is_in(state, visited, seed.0, seed.1) {
        return Ok(());
    }
    let mut seeds = VecDeque::from([seed]);
    while let Some((x, y)) = seeds.pop_front() {
        // A seed may have been covered by a span found since it was pushed.
        if visited.get(x, y) {
            continue;
        }
        // Widen the seed into its span: as far left and right as the
        // region goes along this row.
        let mut left = x;
        while left > bounds.x && is_in(state, visited, left - 1, y) {
            left -= 1;
        }
        let mut right = x + 1; // exclusive
        while right < bounds.right() && is_in(state, visited, right, y) {
            right += 1;
        }
        for x in left..right {
            visited.set(x, y);
        }
        span(state, y, left, right)?;
        // Seed each run of pixels in touching the span from above or
        // below: one seed per run is enough, since widening finds the rest.
        let rows = [
            Some(y).filter(|&y| y > bounds.y).map(|y| y - 1),
            Some(y + 1).filter(|&below| below < bounds.bottom()),
        ];
        for row in rows.into_iter().flatten() {
            let mut x = left;
            while x < right {
                if is_in(state, visited, x, row) {
                    seeds.push_back((x, row));
                    // Skip the rest of this run.
                    while x < right && is_in(state, visited, x, row) {
                        x += 1;
                    }
                } else {
                    x += 1;
                }
            }
        }
    }
    Ok(())
}

/// Which layers a fill seeing `source` looks at, topmost first, given
/// which show (`shown`, by position: `Document::layers_shown`) and which
/// one it paints (`active`). Chosen once, not at every pixel: a fill
/// changes only the active layer's pixels, never which layers show or
/// are reference layers.
pub(crate) fn looked_at(
    layers: &[Layer],
    shown: &[bool],
    active: usize,
    source: FillSource,
) -> Vec<usize> {
    (0..layers.len())
        .rev()
        .filter(|&i| match source {
            FillSource::Layer => i == active,
            FillSource::Visible => shown[i],
            FillSource::Reference => shown[i] && layers[i].reference(),
        })
        .collect()
}

/// Fill the region around (x, y), as `options` say (how far it reaches,
/// what gaps it closes), with palette index `color`, on `layers[active]`,
/// which has an edit open, seeing the layers `looked` (`looked_at`, from
/// `options.source`). `resolve` is the palette's replacement table
/// (`Palette::resolve_table`). The caller has checked the point is on the
/// canvas and the color and layer may be used.
///
/// The layer's own writes keep its alpha lock (an alpha-locked layer only
/// recolors its paint: the empty pixels of a region stay empty).
pub(crate) fn flood(
    layers: &mut [Layer],
    looked: &[usize],
    active: usize,
    resolve: &[u8; 256],
    (x, y): (u32, u32),
    color: u8,
    options: FillOptions,
) -> Result<(), Error> {
    // (Every layer is the canvas's size.)
    let (width, height) = {
        let raster = layers[active].raster();
        (raster.width(), raster.height())
    };
    // The color the region is made of, at any pixel: the topmost paint
    // there among those layers. (A function of `layers` rather than a
    // closure holding on to it, so `layers[active]` can be painted between
    // looks.)
    let seen = |layers: &[Layer], x: u32, y: u32| -> u8 {
        looked
            .iter()
            .map(|&i| resolve[layers[i].raster().get(x, y) as usize])
            .find(|&c| c != 0)
            .unwrap_or(0)
    };
    let region = seen(layers, x, y);
    let canvas = Rect {
        x: 0,
        y: 0,
        w: width,
        h: height,
    };

    if options.extent == FillExtent::Everywhere {
        // Every pixel of the region's color: each row's runs of it, painted
        // as they're found. Each pixel is looked at once, before its run is
        // painted, so nothing needs remembering.
        for y in 0..height {
            let mut x = 0;
            while x < width {
                if seen(layers, x, y) != region {
                    x += 1;
                    continue;
                }
                let start = x;
                while x < width && seen(layers, x, y) == region {
                    x += 1;
                }
                layers[active].fill_span(y as i32, start as i32, x as i32, color)?;
            }
        }
        return Ok(());
    }

    let mut visited = Bits::new(canvas);
    let gap = options.close_gaps; // at most MAX_FILL_GAP: `Document::fill` checked
    if gap == 0 {
        // The plain region, painted span by span as it's found.
        return scan(
            layers,
            canvas,
            (x, y),
            &mut visited,
            |layers, x, y| seen(layers, x, y) == region,
            |layers, y, left, right| {
                layers[active].fill_span(y as i32, left as i32, right as i32, color)
            },
        );
    }

    // Closing gaps: find the plain region first (painting nothing), and
    // the box around it; `gaps::close` picks the part of it to paint.
    let mut found: Option<(u32, u32, u32, u32)> = None; // left, top, right, bottom (exclusive)
    scan(
        &mut found,
        canvas,
        (x, y),
        &mut visited,
        |_, x, y| seen(layers, x, y) == region,
        |found, y, left, right| {
            let (l, t, r, b) = found.unwrap_or((left, y, right, y + 1));
            *found = Some((l.min(left), t.min(y), r.max(right), b.max(y + 1)));
            Ok(())
        },
    )?;
    let Some((left, top, right, bottom)) = found else {
        return Ok(());
    };
    let bbox = Rect {
        x: left,
        y: top,
        w: right - left,
        h: bottom - top,
    };
    // What to paint: the part `gaps::close` picks, or, if the region is
    // too thin to have gaps of that size, all of it.
    let closed = gaps::close(&visited, bbox, canvas, (x, y), gap);
    let paint = |x: u32, y: u32| match &closed {
        Some(closed) => closed.get(x, y),
        None => visited.get(x, y),
    };
    // Painted a row's run at a time.
    for y in bbox.y..bbox.bottom() {
        let mut x = bbox.x;
        while x < bbox.right() {
            if !paint(x, y) {
                x += 1;
                continue;
            }
            let start = x;
            while x < bbox.right() && paint(x, y) {
                x += 1;
            }
            layers[active].fill_span(y as i32, start as i32, x as i32, color)?;
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::document::{Chain, Document};
    use crate::error::LayerAction;
    use crate::layer::{LayerId, Lock};
    use crate::palette::Rgb;

    const INK: u8 = 1;
    const RED: u8 = 2;

    /// A 20×20 document, two colors, one empty layer.
    fn doc() -> Document {
        Document::new(20, 20, &[Rgb::new(34, 32, 52), Rgb::new(190, 50, 40)]).unwrap()
    }

    /// Run `paint` in one edit on the active layer, and end it.
    fn edit(d: &mut Document, paint: impl FnOnce(&mut Document)) {
        d.begin_edit().unwrap();
        paint(d);
        d.end_edit().unwrap();
    }

    /// One fill of the connected region, as its own edit; whether it
    /// changed anything.
    fn fill(d: &mut Document, x: i32, y: i32, color: u8, source: FillSource) -> bool {
        let options = FillOptions {
            source,
            ..FillOptions::default()
        };
        fill_with(d, x, y, color, options)
    }

    fn fill_with(d: &mut Document, x: i32, y: i32, color: u8, options: FillOptions) -> bool {
        d.begin_edit().unwrap();
        d.fill(x, y, color, options).unwrap();
        d.end_edit().unwrap()
    }

    /// A box outline from (2, 2) to (12, 12) in ink.
    fn ink_box(d: &mut Document) {
        edit(d, |d| {
            for (from, to) in [
                ((2, 2), (12, 2)),
                ((12, 2), (12, 12)),
                ((12, 12), (2, 12)),
                ((2, 12), (2, 2)),
            ] {
                d.draw_line(from, to, INK).unwrap();
            }
        });
    }

    fn pixel(d: &Document, id: LayerId, x: u32, y: u32) -> u8 {
        d.layer(id).unwrap().raster().get(x, y)
    }

    fn count(d: &Document, id: LayerId, color: u8) -> usize {
        let (w, h) = (d.width(), d.height());
        (0..h)
            .flat_map(|y| (0..w).map(move |x| (x, y)))
            .filter(|&(x, y)| pixel(d, id, x, y) == color)
            .count()
    }

    #[test]
    fn filling_an_empty_layer_makes_a_background_in_one_step() {
        let mut d = doc();
        let layer = d.active_layer();
        assert!(fill(&mut d, 5, 5, RED, FillSource::Layer));
        assert_eq!(count(&d, layer, RED), 400);
        assert_eq!(d.history_lens(Chain::Layer(layer)), Some((1, 0)));
        d.undo(Chain::Layer(layer)).unwrap();
        assert_eq!(count(&d, layer, RED), 0);
    }

    #[test]
    fn a_fill_stays_inside_a_closed_outline() {
        let mut d = doc();
        let layer = d.active_layer();
        ink_box(&mut d);
        fill(&mut d, 5, 5, RED, FillSource::Layer);
        // The inside of the box, 9×9, and nothing else.
        assert_eq!(count(&d, layer, RED), 81);
        assert_eq!(pixel(&d, layer, 3, 3), RED);
        assert_eq!(pixel(&d, layer, 1, 1), 0);
        assert_eq!(pixel(&d, layer, 2, 5), INK); // the outline is untouched
    }

    #[test]
    fn a_diagonal_line_holds_a_fill_in() {
        // Steps go up, down, left and right, never diagonally: a one-pixel
        // diagonal line from corner to corner splits the canvas in two.
        let mut d = doc();
        let layer = d.active_layer();
        edit(&mut d, |d| d.draw_line((0, 0), (19, 19), INK).unwrap());
        fill(&mut d, 15, 2, RED, FillSource::Layer); // above the diagonal
        assert_eq!(count(&d, layer, RED), (400 - 20) / 2);
        assert_eq!(pixel(&d, layer, 2, 15), 0); // below it: untouched
    }

    #[test]
    fn filling_all_visible_layers_uses_lineart_on_another_layer() {
        let mut d = doc();
        let lines = d.active_layer();
        ink_box(&mut d);
        let colors = d.add_layer().unwrap();
        // Seeing only its own (empty) layer, a fill covers it all…
        fill(&mut d, 5, 5, RED, FillSource::Layer);
        assert_eq!(count(&d, colors, RED), 400);
        d.undo(Chain::Layer(colors)).unwrap();
        // …seeing everything visible, the lineart below holds it in.
        fill(&mut d, 5, 5, RED, FillSource::Visible);
        assert_eq!(count(&d, colors, RED), 81);
        assert_eq!(count(&d, lines, RED), 0); // painted on the active layer only
        // A hidden layer isn't seen.
        d.undo(Chain::Layer(colors)).unwrap();
        d.set_layer_visible(lines, false).unwrap();
        fill(&mut d, 5, 5, RED, FillSource::Visible);
        assert_eq!(count(&d, colors, RED), 400);
    }

    #[test]
    fn colors_are_compared_as_they_show() {
        // Red removed and replaced by ink: red pixels show ink, so they're
        // part of an ink region.
        let mut d = doc();
        let layer = d.active_layer();
        edit(&mut d, |d| {
            d.draw_line((0, 5), (19, 5), INK).unwrap();
            d.draw_line((0, 6), (19, 6), RED).unwrap();
        });
        d.remove_color_replacing(RED, INK).unwrap();
        d.add_color(Rgb::new(1, 2, 3)).unwrap(); // a color to fill with: 3
        fill(&mut d, 0, 5, 3, FillSource::Layer);
        assert_eq!(count(&d, layer, 3), 40);
    }

    #[test]
    fn an_alpha_locked_layer_only_recolors_its_paint() {
        let mut d = doc();
        let layer = d.active_layer();
        edit(&mut d, |d| d.draw_line((0, 0), (19, 0), INK).unwrap());
        d.set_layer_lock(layer, Lock::Alpha).unwrap();
        // The ink line is recolored; the empty region elsewhere stays empty.
        fill(&mut d, 4, 0, RED, FillSource::Layer);
        assert_eq!(count(&d, layer, RED), 20);
        assert!(
            !fill(&mut d, 4, 10, RED, FillSource::Layer),
            "empty pixels stay empty"
        );
        // Erasing is refused, as an erasing stroke is.
        d.begin_edit().unwrap();
        assert_eq!(
            d.fill(4, 0, 0, FillOptions::default()),
            Err(Error::LayerLocked(LayerAction::Erase, Lock::Alpha))
        );
        d.cancel_edit().unwrap();
    }

    #[test]
    fn filling_with_transparency_erases_the_region() {
        let mut d = doc();
        let layer = d.active_layer();
        ink_box(&mut d);
        fill(&mut d, 5, 5, RED, FillSource::Layer);
        fill(&mut d, 5, 5, 0, FillSource::Layer);
        assert_eq!(count(&d, layer, RED), 0);
        assert_eq!(count(&d, layer, INK), 40); // the box is left
    }

    #[test]
    fn a_fill_needs_an_open_edit_and_ignores_points_off_the_canvas() {
        let mut d = doc();
        assert_eq!(
            d.fill(5, 5, RED, FillOptions::default()),
            Err(Error::NoEditInProgress)
        );
        assert!(!fill(&mut d, -1, 5, RED, FillSource::Layer));
        assert!(!fill(&mut d, 5, 20, RED, FillSource::Layer));
        // Filling a region with the color it already is changes nothing.
        fill(&mut d, 5, 5, RED, FillSource::Layer);
        assert!(!fill(&mut d, 5, 5, RED, FillSource::Layer));
    }

    #[test]
    fn every_pixel_reaches_unconnected_pixels_of_the_color() {
        // Two separate ink lines; filling every pixel of ink from one
        // recolors both, and leaves the empty pixels alone.
        let mut d = doc();
        let layer = d.active_layer();
        edit(&mut d, |d| {
            d.draw_line((0, 3), (19, 3), INK).unwrap();
            d.draw_line((0, 9), (19, 9), INK).unwrap();
        });
        let everywhere = FillOptions {
            extent: FillExtent::Everywhere,
            ..FillOptions::default()
        };
        assert!(fill_with(&mut d, 4, 3, RED, everywhere));
        assert_eq!(count(&d, layer, RED), 40);
        assert_eq!(count(&d, layer, INK), 0);
        // Seeing everything visible, on a new layer: every pixel showing
        // nothing is every pixel but the lines below.
        let top = d.add_layer().unwrap();
        let visible_everywhere = FillOptions {
            source: FillSource::Visible,
            extent: FillExtent::Everywhere,
            ..FillOptions::default()
        };
        fill_with(&mut d, 0, 0, INK, visible_everywhere);
        assert_eq!(count(&d, top, INK), 400 - 40);
        assert_eq!(pixel(&d, top, 4, 3), 0);
    }

    #[test]
    fn filling_around_a_fine_dither_keeps_few_seeds_waiting() {
        // A background around a 25% dither (ink where x and y are both
        // even): every empty row is one long span seeding hundreds of
        // one-pixel runs, the case where seeds pile up if taken newest
        // first. Beyond what the fill must keep (the painted tiles, 1 MB,
        // and the visited bits, 128 KB), the waiting seeds stay small.
        const SIDE: u32 = 1024;
        let mut d =
            Document::new(SIDE, SIDE, &[Rgb::new(34, 32, 52), Rgb::new(190, 50, 40)]).unwrap();
        let layer = d.active_layer();
        edit(&mut d, |d| {
            for y in (0..SIDE as i32).step_by(2) {
                for x in (0..SIDE as i32).step_by(2) {
                    d.set_pixel(x, y, INK).unwrap();
                }
            }
        });
        let (changed, peak) =
            crate::test_alloc::peak_during(|| fill(&mut d, 1, 1, RED, FillSource::Layer));
        assert!(changed);
        let pixels = (SIDE * SIDE) as usize;
        assert_eq!(count(&d, layer, RED), pixels * 3 / 4);
        // (Seeds taken newest first peaked at 7 MB in all here.)
        let kept = pixels + pixels / 8;
        assert!(peak < kept + 512 * 1024, "peak {peak}");
    }

    #[test]
    fn a_fill_that_changes_nothing_copies_nothing_for_history() {
        // Refilling a painted area with its own color: no tile snapshots,
        // just the visited bits.
        const SIDE: u32 = 512;
        let mut d =
            Document::new(SIDE, SIDE, &[Rgb::new(34, 32, 52), Rgb::new(190, 50, 40)]).unwrap();
        fill(&mut d, 0, 0, RED, FillSource::Layer);
        let (changed, peak) =
            crate::test_alloc::peak_during(|| fill(&mut d, 0, 0, RED, FillSource::Layer));
        assert!(!changed);
        let visited = (SIDE * SIDE / 8) as usize;
        assert!(peak < visited + 64 * 1024, "peak {peak}");
    }

    /// A 40×40 document with a 20×20 box outlined in ink (5..=24 each
    /// way, an 18×18 inside), its right side broken by a gap of `gap`
    /// pixels from row 14 down.
    fn box_with_gap(gap: i32) -> Document {
        let mut d = Document::new(40, 40, &[Rgb::new(34, 32, 52), Rgb::new(190, 50, 40)]).unwrap();
        edit(&mut d, |d| {
            d.draw_line((5, 5), (24, 5), INK).unwrap();
            d.draw_line((5, 24), (24, 24), INK).unwrap();
            d.draw_line((5, 5), (5, 24), INK).unwrap();
            d.draw_line((24, 5), (24, 13), INK).unwrap();
            d.draw_line((24, 14 + gap), (24, 24), INK).unwrap();
        });
        d
    }

    fn closing(gap: u32) -> FillOptions {
        FillOptions {
            close_gaps: gap,
            ..FillOptions::default()
        }
    }

    /// Whether every pixel inside the box is `color`.
    fn inside_is(d: &Document, color: u8) -> bool {
        let layer = d.active_layer();
        (6..24).all(|y| (6..24).all(|x| pixel(d, layer, x, y) == color))
    }

    #[test]
    fn closing_gaps_holds_a_fill_in_a_broken_outline() {
        // Without: the fill leaks out through the 2-pixel gap.
        let mut d = box_with_gap(2);
        let layer = d.active_layer();
        fill_with(&mut d, 12, 12, RED, FillOptions::default());
        assert_eq!(pixel(&d, layer, 35, 35), RED);
        // With gaps up to 2 closed: the whole inside, up to the lines and
        // into the corners, and not a pixel beyond the gap.
        let mut d = box_with_gap(2);
        fill_with(&mut d, 12, 12, RED, closing(2));
        assert!(inside_is(&d, RED));
        assert_eq!(pixel(&d, layer, 35, 35), 0);
        assert_eq!(pixel(&d, layer, 25, 14), 0, "just past the gap");
        assert_eq!(pixel(&d, layer, 25, 15), 0, "just past the gap");
        // A wider gap than it closes still leaks.
        let mut d = box_with_gap(4);
        fill_with(&mut d, 12, 12, RED, closing(2));
        assert_eq!(pixel(&d, layer, 35, 35), RED);
        // ...unless the setting is wide enough.
        let mut d = box_with_gap(4);
        fill_with(&mut d, 12, 12, RED, closing(4));
        assert!(inside_is(&d, RED));
        assert_eq!(pixel(&d, layer, 35, 35), 0);
    }

    #[test]
    fn a_closed_gap_ends_the_fill_straight_across_it() {
        // A 4-pixel gap closed by a brush wider than it (gaps up to 8):
        // the fill ends straight across the gap, in line with the box's
        // side (column 24), not bulging out through it. And from outside,
        // the same edge from the other side: the two fills meet there.
        for gap in [3, 4, 6] {
            let mut d = box_with_gap(gap);
            let layer = d.active_layer();
            fill_with(&mut d, 12, 12, RED, closing(8));
            assert!(inside_is(&d, RED), "gap {gap}");
            let beyond = (0..40)
                .flat_map(|y| (25..40).map(move |x| (x, y)))
                .filter(|&(x, y)| pixel(&d, layer, x, y) == RED)
                .count();
            assert_eq!(beyond, 0, "gap {gap}: filled beyond the box's side");
            let mut d = box_with_gap(gap);
            fill_with(&mut d, 35, 35, RED, closing(8));
            let within = (6..24)
                .flat_map(|y| (6..24).map(move |x| (x, y)))
                .filter(|&(x, y)| pixel(&d, layer, x, y) == RED)
                .count();
            assert_eq!(within, 0, "gap {gap}: filled into the box from outside");
        }
    }

    #[test]
    fn closing_gaps_works_tapped_beside_a_line_and_from_outside() {
        // Tapped right beside the line (too close to be the brush's
        // middle): the nearest wide part is filled from.
        let mut d = box_with_gap(2);
        let layer = d.active_layer();
        fill_with(&mut d, 6, 14, RED, closing(2));
        assert!(inside_is(&d, RED));
        assert_eq!(pixel(&d, layer, 35, 35), 0);
        // Tapped outside: the outside, and not the inside.
        let mut d = box_with_gap(2);
        fill_with(&mut d, 35, 35, RED, closing(2));
        assert_eq!(pixel(&d, layer, 0, 0), RED, "the canvas edge isn't a line");
        assert_eq!(pixel(&d, layer, 12, 12), 0);
    }

    #[test]
    fn closing_gaps_still_fills_thin_parts_of_the_region() {
        // Inside the box, two lines make a one-pixel channel (row 11,
        // columns 6..=20) opening into the rest at its right end. Too thin
        // for the brush, it's a pocket of the region, and filled.
        let mut d = box_with_gap(2);
        let layer = d.active_layer();
        edit(&mut d, |d| {
            d.draw_line((6, 10), (20, 10), INK).unwrap();
            d.draw_line((6, 12), (20, 12), INK).unwrap();
        });
        fill_with(&mut d, 12, 18, RED, closing(2));
        assert_eq!(pixel(&d, layer, 7, 11), RED, "the channel's far end");
        assert_eq!(pixel(&d, layer, 12, 7), RED, "above the channel");
        assert_eq!(pixel(&d, layer, 35, 35), 0);
        // A region thin everywhere (a one-pixel slot) has nothing to
        // close: it's filled as it is.
        let mut d = Document::new(20, 20, &[Rgb::new(34, 32, 52), Rgb::new(190, 50, 40)]).unwrap();
        edit(&mut d, |d| {
            d.draw_line((2, 4), (12, 4), INK).unwrap();
            d.draw_line((2, 6), (12, 6), INK).unwrap();
            d.draw_line((2, 5), (2, 5), INK).unwrap();
            d.draw_line((12, 5), (12, 5), INK).unwrap();
        });
        let layer = d.active_layer();
        fill_with(&mut d, 5, 5, RED, closing(8));
        assert_eq!(count(&d, layer, RED), 9);
    }

    #[test]
    fn closing_gaps_never_crosses_a_thin_line() {
        // A diagonal one-pixel line across the inside of the box splits it
        // in two; growing back to the lines mustn't slip through it.
        let mut d = box_with_gap(0);
        let layer = d.active_layer();
        edit(&mut d, |d| d.draw_line((6, 23), (23, 6), INK).unwrap());
        fill_with(&mut d, 8, 8, RED, closing(6));
        assert_eq!(pixel(&d, layer, 8, 8), RED);
        assert_eq!(pixel(&d, layer, 22, 22), 0, "beyond the diagonal");
        assert_eq!(pixel(&d, layer, 16, 15), 0, "just beyond the diagonal");
        assert_eq!(pixel(&d, layer, 14, 14), RED, "just before it");
    }

    #[test]
    fn closing_gaps_keeps_its_memory_to_a_few_bytes_a_pixel() {
        // A whole 1024² canvas: a plain fill keeps the painted tiles (1 MB)
        // and visited bits (128 KB); closing gaps works in its own memory
        // first, about 2.5 bytes a pixel of its box (see `gaps.rs`), freed
        // before painting. However busy the drawing: dense hatching, where
        // nearly every pixel is near a line, once took 10+ bytes a pixel
        // (review, 2026-12-29), so it's measured here as well as an empty
        // canvas.
        const SIDE: u32 = 1024;
        let pixels = (SIDE * SIDE) as usize;
        for hatching in [None, Some(5), Some(9)] {
            let mut d =
                Document::new(SIDE, SIDE, &[Rgb::new(34, 32, 52), Rgb::new(190, 50, 40)]).unwrap();
            if let Some(spacing) = hatching {
                // Lines down the canvas, `spacing` apart, joined along the
                // top: one comb-shaped region of narrow strips.
                edit(&mut d, |d| {
                    for x in (0..SIDE as i32).step_by(spacing) {
                        d.draw_line((x, 1), (x, SIDE as i32 - 1), INK).unwrap();
                    }
                });
            }
            let gap = if hatching.is_some() { 2 } else { 16 };
            let (changed, peak) =
                crate::test_alloc::peak_during(|| fill_with(&mut d, 3, 0, RED, closing(gap)));
            assert!(changed);
            assert!(peak < pixels * 3, "hatching {hatching:?}: peak {peak}");
        }
    }

    #[test]
    fn closing_gaps_counts_the_canvas_edge_as_a_line() {
        // A line stopping 4 pixels short of the canvas's right edge: a
        // 4-pixel gap, closed at a setting of 4, as between two lines.
        let mut d = Document::new(40, 40, &[Rgb::new(34, 32, 52), Rgb::new(190, 50, 40)]).unwrap();
        let layer = d.active_layer();
        edit(&mut d, |d| d.draw_line((0, 20), (35, 20), INK).unwrap());
        fill_with(&mut d, 10, 10, RED, closing(4));
        assert_eq!(pixel(&d, layer, 10, 10), RED);
        assert_eq!(pixel(&d, layer, 10, 30), 0, "leaked past the line's end");
        // And the thin strip along the edge, beside the gap, still fills
        // above the line (a pocket): no unpainted corners.
        assert_eq!(pixel(&d, layer, 0, 0), RED);
    }

    #[test]
    fn a_tap_in_a_narrow_passage_paints_where_it_was_tapped() {
        // A thick wall down the middle with a one-pixel tunnel through it,
        // tapped inside the tunnel: the tap itself is always painted
        // (before review, the tunnel could go to the far side's leftovers).
        for gap in [2, 4] {
            let mut d =
                Document::new(60, 30, &[Rgb::new(34, 32, 52), Rgb::new(190, 50, 40)]).unwrap();
            let layer = d.active_layer();
            edit(&mut d, |d| {
                for x in 25..=35 {
                    d.draw_line((x, 0), (x, 14), INK).unwrap();
                    d.draw_line((x, 16), (x, 29), INK).unwrap();
                }
            });
            fill_with(&mut d, 29, 15, RED, closing(gap));
            assert_eq!(pixel(&d, layer, 29, 15), RED, "gap {gap}");
        }
    }

    #[test]
    fn a_fill_seeing_reference_layers_sees_only_them() {
        // Lines on a reference layer, a red blob on another layer, and the
        // fill on a third: seeing references, the fill stops at the lines
        // but not at the red blob (it isn't lineart).
        let mut d = doc();
        let lines = d.active_layer();
        edit(&mut d, |d| d.draw_line((10, 0), (10, 19), INK).unwrap());
        d.set_layer_reference(lines, true).unwrap();
        d.add_layer().unwrap();
        edit(&mut d, |d| d.draw_line((3, 0), (3, 19), RED).unwrap());
        let flats = d.add_layer().unwrap();
        let reference = FillOptions {
            source: FillSource::Reference,
            ..FillOptions::default()
        };
        fill_with(&mut d, 0, 0, RED, reference);
        assert_eq!(pixel(&d, flats, 5, 5), RED, "past the red blob");
        assert_eq!(pixel(&d, flats, 12, 5), 0, "not past the lines");
        // A hidden reference layer isn't seen; with none, the fill is refused.
        d.set_layer_visible(lines, false).unwrap();
        d.begin_edit().unwrap();
        assert!(matches!(
            d.fill(0, 0, RED, reference),
            Err(Error::NoReferenceLayers)
        ));
        d.cancel_edit().unwrap();
    }

    #[test]
    fn a_maze_of_one_region_fills_completely() {
        // A comb: a bar along the top with teeth hanging from it, every
        // other column. One region winding everywhere, the worst shape for
        // seeds: every span must be found.
        let mut d = doc();
        let layer = d.active_layer();
        edit(&mut d, |d| {
            for x in (1..20).step_by(2) {
                d.draw_line((x, 1), (x, 19), INK).unwrap();
            }
        });
        fill(&mut d, 0, 0, RED, FillSource::Layer);
        assert_eq!(count(&d, layer, RED), 400 - 10 * 19);
    }
}
