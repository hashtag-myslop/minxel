//! A layer: its pixels, its own history chain, and how pixels get edited.
//!
//! ## Edits
//!
//! Pixels only change inside an **edit**, which is usually one stroke:
//!
//! ```text
//! begin_edit()  →  set_pixel / draw_line, as many times as needed  →  end_edit()
//! ```
//!
//! The first time an edit touches a tile, the layer saves a copy of that tile
//! as it was. `end_edit` turns those copies into one history entry, so a whole
//! stroke undoes in one step, however many pixels it changed. An edit is spread
//! across several calls (a stroke arrives as a stream of pen samples), so the
//! in-progress state lives in the layer rather than in a borrowed helper object.

use std::collections::BTreeMap;

use crate::error::Error;
use crate::history::{History, Revert};
use crate::raster::{Raster, TileSlot};

/// `draw_line` rejects any endpoint with an x or y beyond ±this value. Such
/// values can only be bugs, and would make the line loop for a very long time.
/// (`set_pixel` needs no limit: an off-canvas pixel is simply ignored.)
pub const MAX_COORDINATE: i32 = 1 << 20;

/// A layer's identity. Stays the same when the layer is moved, renamed, or
/// deleted and restored, unlike its position in the layer list.
///
/// A "newtype": a `u32` wrapped in its own type so the compiler won't let a
/// layer id be mixed up with a position or a palette index.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct LayerId(pub u32);

/// A layer-chain history entry: the earlier contents of each tile one edit
/// touched, sorted by tile index. Applying it swaps those tiles with the
/// layer's current ones, which turns it into the matching redo entry.
#[derive(Debug)]
pub(crate) struct TileEdit {
    pub(crate) tiles: Vec<(usize, TileSlot)>,
}

impl Revert<Raster> for TileEdit {
    fn revert(&mut self, raster: &mut Raster) {
        for (index, slot) in &mut self.tiles {
            raster.swap_tile(*index, slot);
        }
    }
}

#[derive(Debug)]
pub struct Layer {
    id: LayerId,
    pub(crate) name: String,
    visible: bool,
    raster: Raster,
    history: History<TileEdit>,
    /// `Some` while an edit is in progress: the original contents of every tile
    /// the edit has touched so far, keyed by tile index. A `BTreeMap` keeps keys
    /// sorted, so the resulting history entry is the same on every machine.
    pending: Option<BTreeMap<usize, TileSlot>>,
}

impl Layer {
    /// Rebuild a layer from saved parts (see the `format` module).
    pub(crate) fn restore(
        id: LayerId,
        name: String,
        visible: bool,
        raster: Raster,
        history: History<TileEdit>,
    ) -> Self {
        Self {
            id,
            name,
            visible,
            raster,
            history,
            pending: None,
        }
    }

    pub(crate) fn new(id: LayerId, name: String, width: u32, height: u32) -> Self {
        Self {
            id,
            name,
            visible: true,
            raster: Raster::new(width, height),
            history: History::default(),
            pending: None,
        }
    }

    pub fn id(&self) -> LayerId {
        self.id
    }

    pub fn name(&self) -> &str {
        &self.name
    }

    pub fn visible(&self) -> bool {
        self.visible
    }

    pub(crate) fn set_visible(&mut self, visible: bool) {
        self.visible = visible;
    }

    /// Read-only access to the pixels.
    pub fn raster(&self) -> &Raster {
        &self.raster
    }

    pub fn is_editing(&self) -> bool {
        self.pending.is_some()
    }

    pub(crate) fn history(&self) -> &History<TileEdit> {
        &self.history
    }

    pub(crate) fn begin_edit(&mut self) -> Result<(), Error> {
        if self.pending.is_some() {
            return Err(Error::EditInProgress);
        }
        self.pending = Some(BTreeMap::new());
        Ok(())
    }

    /// Set one pixel to palette index `value`. Off-canvas pixels are ignored,
    /// so strokes can run off the edge. The caller validates `value`.
    pub(crate) fn set_pixel(&mut self, x: i32, y: i32, value: u8) -> Result<(), Error> {
        let pending = self.pending.as_mut().ok_or(Error::NoEditInProgress)?;
        if x < 0 || y < 0 {
            return Ok(());
        }
        let Some((tile, offset)) = self.raster.locate(x as u32, y as u32) else {
            return Ok(());
        };
        // On first touch, save the tile's original contents. `entry` looks
        // the key up once and `or_insert_with` only runs the copy if it's new.
        pending
            .entry(tile)
            .or_insert_with(|| self.raster.tile_slot(tile).clone());
        self.raster.set(tile, offset, value);
        Ok(())
    }

    /// Set pixels `x0..x1` (`x1` excluded) of row `y` to palette index
    /// `value`, clipped to the canvas. Snapshots each touched tile once per
    /// span rather than once per pixel: the fast path for brush stamps.
    pub(crate) fn fill_span(&mut self, y: i32, x0: i32, x1: i32, value: u8) -> Result<(), Error> {
        let pending = self.pending.as_mut().ok_or(Error::NoEditInProgress)?;
        let (width, height) = (self.raster.width() as i32, self.raster.height() as i32);
        if y < 0 || y >= height {
            return Ok(());
        }
        let (mut x, end) = (x0.max(0), x1.min(width));
        let tile_size = crate::raster::TILE_SIZE as i32;
        while x < end {
            // The run ends at the span's end or the tile's right edge.
            let run_end = end.min((x / tile_size + 1) * tile_size);
            let (tile, offset) = self
                .raster
                .locate(x as u32, y as u32)
                .expect("clipped to canvas");
            pending
                .entry(tile)
                .or_insert_with(|| self.raster.tile_slot(tile).clone());
            self.raster
                .fill_run(tile, offset, (run_end - x) as usize, value);
            x = run_end;
        }
        Ok(())
    }

    /// Draw a one-pixel-wide line from (x0, y0) to (x1, y1), both ends included.
    ///
    /// Uses Bresenham's algorithm, which steps one pixel at a time using only
    /// integer additions and comparisons. No floating point means identical
    /// results on every machine.
    pub(crate) fn draw_line(
        &mut self,
        (x0, y0): (i32, i32),
        (x1, y1): (i32, i32),
        value: u8,
    ) -> Result<(), Error> {
        if self.pending.is_none() {
            return Err(Error::NoEditInProgress);
        }
        // `unsigned_abs`, not `abs`: `i32::MIN.abs()` doesn't fit in an i32. It
        // panics in debug builds and wraps to a negative number in release
        // builds, which would slip past this check. `unsigned_abs` returns a
        // u32, which always fits. Checking here also guarantees that the
        // subtractions below can't overflow.
        if [x0, y0, x1, y1]
            .iter()
            .any(|c| c.unsigned_abs() > MAX_COORDINATE as u32)
        {
            return Err(Error::CoordinateOutOfRange);
        }
        let dx = (x1 - x0).abs();
        let dy = -(y1 - y0).abs();
        let step_x = if x0 < x1 { 1 } else { -1 };
        let step_y = if y0 < y1 { 1 } else { -1 };
        // `err` tracks how far the drawn pixels have drifted from the ideal line.
        // Each step moves along x, y or both, whichever keeps the drift smallest.
        let mut err = dx + dy;
        let (mut x, mut y) = (x0, y0);
        loop {
            self.set_pixel(x, y, value)?;
            if x == x1 && y == y1 {
                return Ok(());
            }
            let e2 = 2 * err;
            if e2 >= dy {
                err += dy;
                x += step_x;
            }
            if e2 <= dx {
                err += dx;
                y += step_y;
            }
        }
    }

    /// Finish the current edit and record it as one history entry. Returns
    /// whether anything actually changed. An edit that left every pixel as it
    /// was (e.g. drawing over a line in its own color) records nothing.
    pub(crate) fn end_edit(&mut self) -> Result<bool, Error> {
        let pending = self.pending.take().ok_or(Error::NoEditInProgress)?;
        let mut tiles = Vec::new();
        for (index, before) in pending {
            self.raster.compact_tile(index);
            if *self.raster.tile_slot(index) != before {
                tiles.push((index, before));
            }
        }
        if tiles.is_empty() {
            return Ok(false);
        }
        self.history.push(TileEdit { tiles });
        Ok(true)
    }

    /// Abandon the current edit: put every touched tile back as it was and
    /// record nothing. For strokes that turn out to be accidental, such as a
    /// finger that becomes a two-finger zoom gesture.
    pub(crate) fn cancel_edit(&mut self) -> Result<(), Error> {
        let pending = self.pending.take().ok_or(Error::NoEditInProgress)?;
        for (index, mut original) in pending {
            self.raster.swap_tile(index, &mut original);
        }
        Ok(())
    }

    /// Tiles changed since the last call. See `Raster::take_dirty`.
    pub(crate) fn take_dirty_tiles(&mut self) -> Vec<usize> {
        self.raster.take_dirty()
    }

    pub(crate) fn undo(&mut self) -> bool {
        // Two different fields of `self`, both borrowed mutably at once.
        // Rust allows that because separate fields can't overlap in memory.
        self.history.undo(&mut self.raster)
    }

    pub(crate) fn redo(&mut self) -> bool {
        self.history.redo(&mut self.raster)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn layer() -> Layer {
        Layer::new(LayerId(1), "test".into(), 100, 100)
    }

    #[test]
    fn pixels_only_change_inside_an_edit() {
        let mut l = layer();
        assert_eq!(l.set_pixel(1, 1, 2), Err(Error::NoEditInProgress));
        l.begin_edit().unwrap();
        assert_eq!(l.begin_edit(), Err(Error::EditInProgress));
        l.set_pixel(1, 1, 2).unwrap();
        assert!(l.end_edit().unwrap());
        assert_eq!(l.raster().get(1, 1), 2);
    }

    #[test]
    fn one_edit_is_one_undo_step() {
        let mut l = layer();
        l.begin_edit().unwrap();
        l.draw_line((0, 0), (99, 99), 3).unwrap(); // crosses 2 tiles diagonally
        l.end_edit().unwrap();
        assert_eq!(l.history().lens(), (1, 0));

        assert!(l.undo());
        assert_eq!(l.raster().get(0, 0), 0);
        assert_eq!(l.raster().get(99, 99), 0);
        // Undo back to empty frees the tiles again.
        assert!(l.raster().tile(0).is_none());

        assert!(l.redo());
        assert_eq!(l.raster().get(50, 50), 3);
    }

    #[test]
    fn fill_span_crosses_tiles_and_clips_to_the_canvas() {
        let mut l = layer(); // 100×100: tiles 0..64 and 64..100 across
        l.begin_edit().unwrap();
        l.fill_span(5, -10, 200, 3).unwrap(); // whole row, clipped both ends
        l.fill_span(-1, 0, 10, 3).unwrap(); // above the canvas: ignored
        l.fill_span(150, 0, 10, 3).unwrap(); // below: ignored
        assert!(l.end_edit().unwrap());
        assert_eq!(l.raster().get(0, 5), 3);
        assert_eq!(l.raster().get(63, 5), 3);
        assert_eq!(l.raster().get(64, 5), 3);
        assert_eq!(l.raster().get(99, 5), 3);
        assert_eq!(l.raster().get(0, 6), 0);
        // One undo step restores it all.
        assert!(l.undo());
        assert_eq!(l.raster().get(70, 5), 0);
    }

    #[test]
    fn cancel_restores_pixels_and_records_nothing() {
        let mut l = layer();
        l.begin_edit().unwrap();
        l.set_pixel(1, 1, 2).unwrap();
        l.end_edit().unwrap();

        l.begin_edit().unwrap();
        l.draw_line((0, 1), (99, 1), 3).unwrap(); // overwrites (1, 1) too
        l.cancel_edit().unwrap();
        assert_eq!(l.raster().get(1, 1), 2);
        assert_eq!(l.raster().get(50, 1), 0);
        assert!(!l.is_editing());
        assert_eq!(l.history().lens(), (1, 0));
    }

    #[test]
    fn no_op_edit_records_nothing() {
        let mut l = layer();
        l.begin_edit().unwrap();
        l.set_pixel(5, 5, 0).unwrap(); // transparent onto transparent
        assert!(!l.end_edit().unwrap());
        assert_eq!(l.history().lens(), (0, 0));
    }

    #[test]
    fn off_canvas_pixels_are_ignored() {
        let mut l = layer();
        l.begin_edit().unwrap();
        l.draw_line((-50, 10), (150, 10), 1).unwrap();
        l.end_edit().unwrap();
        assert_eq!(l.raster().get(0, 10), 1);
        assert_eq!(l.raster().get(99, 10), 1);
    }

    #[test]
    fn absurd_coordinates_are_rejected() {
        let mut l = layer();
        l.begin_edit().unwrap();
        // i32::MIN is the tricky one: its absolute value doesn't fit in an i32.
        for (from, to) in [
            ((0, 0), (i32::MAX, 0)),
            ((i32::MIN, 0), (0, 0)),
            ((0, i32::MIN), (0, 0)),
            ((0, 0), (0, MAX_COORDINATE + 1)),
        ] {
            assert_eq!(
                l.draw_line(from, to, 1),
                Err(Error::CoordinateOutOfRange),
                "{from:?} → {to:?}"
            );
        }
        // The limit itself is allowed.
        assert!(l.draw_line((0, 0), (-MAX_COORDINATE, 0), 1).is_ok());
    }

    #[test]
    fn line_includes_both_endpoints_in_every_direction() {
        for (a, b) in [
            ((10, 10), (20, 14)),
            ((20, 14), (10, 10)),
            ((5, 30), (5, 2)),
        ] {
            let mut l = layer();
            l.begin_edit().unwrap();
            l.draw_line(a, b, 1).unwrap();
            l.end_edit().unwrap();
            assert_eq!(l.raster().get(a.0 as u32, a.1 as u32), 1);
            assert_eq!(l.raster().get(b.0 as u32, b.1 as u32), 1);
        }
    }
}
