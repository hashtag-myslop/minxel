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
//! that color, anywhere.
//!
//! **How:** a scanline fill. Each step takes a seed pixel, widens it into
//! the longest run of matching pixels along its row (a span), paints the
//! span, and seeds the runs of matching pixels just above and below it. A
//! bitmap of visited pixels makes sure no pixel joins two spans (or is
//! painted twice), which also makes it safe to paint as it goes: a painted
//! pixel is visited, so its new color is never mistaken for part of the
//! region. (A pixel may still be *looked at* a few times: widening, then
//! the scans from the rows above and below.)
//!
//! Seeds wait in a queue and are taken oldest first, so the fill spreads
//! row by row and the waiting seeds stay about a row or two's worth. (A
//! stack, newest first, dives ahead and leaves seeds piling up behind it:
//! filling around a fine dither at 8192² took 330 MB of seeds instead of
//! a few.) Memory beyond the layer: one bit per canvas pixel (8 MB at the
//! largest canvas, 8192×8192), and the waiting seeds.

use std::collections::VecDeque;

use crate::error::Error;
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
}

impl Default for FillOptions {
    fn default() -> Self {
        FillOptions {
            source: FillSource::Layer,
            extent: FillExtent::Connected,
        }
    }
}

/// The pixels already looked at: one bit each, row by row.
struct Visited {
    bits: Vec<u64>,
    width: usize,
}

impl Visited {
    fn new(width: u32, height: u32) -> Self {
        let pixels = width as usize * height as usize;
        Visited {
            bits: vec![0; pixels.div_ceil(64)],
            width: width as usize,
        }
    }

    fn index(&self, x: u32, y: u32) -> (usize, u64) {
        let i = y as usize * self.width + x as usize;
        (i / 64, 1 << (i % 64))
    }

    fn get(&self, x: u32, y: u32) -> bool {
        let (word, bit) = self.index(x, y);
        self.bits[word] & bit != 0
    }

    fn set(&mut self, x: u32, y: u32) {
        let (word, bit) = self.index(x, y);
        self.bits[word] |= bit;
    }
}

/// Fill the region around (x, y), as `options` say (what it sees, how far
/// it reaches), with palette index `color`, on `layers[active]`, which has
/// an edit open. `resolve` is the palette's replacement table
/// (`Palette::resolve_table`). The caller has checked the point is on the
/// canvas and the color and layer may be used.
///
/// The layer's own writes keep its alpha lock (an alpha-locked layer only
/// recolors its paint: the empty pixels of a region stay empty).
pub(crate) fn flood(
    layers: &mut [Layer],
    active: usize,
    resolve: &[u8; 256],
    (width, height): (u32, u32),
    (x, y): (u32, u32),
    color: u8,
    options: FillOptions,
) -> Result<(), Error> {
    // The color the region is made of, at any pixel: the painted layer's
    // there, or the topmost visible paint. (A free function of `layers`
    // rather than a closure holding on to it, so `layers[active]` can be
    // painted between looks.)
    let seen = |layers: &[Layer], x: u32, y: u32| -> u8 {
        match options.source {
            FillSource::Layer => resolve[layers[active].raster().get(x, y) as usize],
            FillSource::Visible => layers
                .iter()
                .rev() // topmost first
                .filter(|l| l.visible())
                .map(|l| resolve[l.raster().get(x, y) as usize])
                .find(|&c| c != 0)
                .unwrap_or(0),
        }
    };
    let region = seen(layers, x, y);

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

    let mut visited = Visited::new(width, height);
    // Pixels known to be in the region, whose spans are still to be found.
    let mut seeds = VecDeque::from([(x, y)]);
    while let Some((x, y)) = seeds.pop_front() {
        // A seed may have been covered by a span found since it was pushed.
        if visited.get(x, y) {
            continue;
        }
        // Every look below checks `visited` first: a visited pixel may have
        // been painted already, and its new color mustn't count.
        let in_region = |layers: &[Layer], visited: &Visited, x: u32, y: u32| {
            !visited.get(x, y) && seen(layers, x, y) == region
        };
        // Widen the seed into its span: as far left and right as the
        // region goes along this row.
        let mut left = x;
        while left > 0 && in_region(layers, &visited, left - 1, y) {
            left -= 1;
        }
        let mut right = x; // inclusive
        while right + 1 < width && in_region(layers, &visited, right + 1, y) {
            right += 1;
        }
        for x in left..=right {
            visited.set(x, y);
        }
        layers[active].fill_span(y as i32, left as i32, right as i32 + 1, color)?;
        // Seed each run of region pixels touching the span from above or
        // below: one seed per run is enough, since widening finds the rest.
        let rows = [
            y.checked_sub(1),
            Some(y + 1).filter(|&below| below < height),
        ];
        for row in rows.into_iter().flatten() {
            let mut x = left;
            while x <= right {
                if in_region(layers, &visited, x, row) {
                    seeds.push_back((x, row));
                    // Skip the rest of this run.
                    while x <= right && in_region(layers, &visited, x, row) {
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
