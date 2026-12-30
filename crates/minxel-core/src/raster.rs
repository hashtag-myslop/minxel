//! Tiled pixel storage for one layer.
//!
//! A layer's pixels are palette indices (`u8`), stored in 64×64 **tiles**
//! instead of one big array. Tiling gives us two things:
//!
//! 1. **Cheap history.** An undo entry only needs copies of the tiles a stroke
//!    touched (4 KB each), not the whole layer.
//! 2. **Free empty space.** A tile that's entirely transparent (all index 0) is
//!    stored as `None` and costs no memory. Most layers are mostly empty.
//!
//! The raster also remembers which tiles changed since someone last asked
//! ("dirty" tiles), so a renderer can re-upload just those instead of the whole
//! layer after every stroke or undo.
//!
//! Tiles are numbered row by row: tile `i` covers columns
//! `(i % tiles_x) * 64 ..` and rows `(i / tiles_x) * 64 ..`. Tiles along the
//! right and bottom edges can extend past the canvas. Those extra pixels exist
//! in memory but are never written or read.

use crate::palette::PaintMask;

/// Width and height of one tile, in pixels.
pub const TILE_SIZE: u32 = 64;
/// Pixels per tile.
pub const TILE_AREA: usize = (TILE_SIZE * TILE_SIZE) as usize;

/// One tile's pixels: palette indices, row-major (row 0 first).
pub type Tile = [u8; TILE_AREA];

/// A tile that may not exist. `None` means "entirely transparent".
///
/// `Box` puts the 4 KB array on the heap, so moving a `TileSlot` around
/// (into history, back out again) just moves a pointer.
pub type TileSlot = Option<Box<Tile>>;

/// The pixels of one layer.
#[derive(Clone, Debug)]
pub struct Raster {
    width: u32,
    height: u32,
    /// Number of tile columns (canvas width / 64, rounded up).
    tiles_x: u32,
    tiles: Vec<TileSlot>,
    /// Tiles changed since the last `take_dirty`, in the order they changed.
    dirty: Vec<usize>,
    /// `is_dirty[i]` says whether tile `i` is already in `dirty`. That makes
    /// marking a tile a cheap check instead of a search of the list, which
    /// matters because it happens on every pixel write.
    is_dirty: Vec<bool>,
    /// Bumped on every change to the pixels (wrapping), never reset: "has
    /// this layer changed since I last looked?" is one comparison. Unlike
    /// the dirty list, reading it doesn't consume anything, so several
    /// observers (e.g. a renderer and the layer thumbnails) can each keep
    /// their own last-seen value.
    version: u32,
}

impl Raster {
    /// A fully transparent raster. Allocates no tiles.
    pub(crate) fn new(width: u32, height: u32) -> Self {
        let tiles_x = width.div_ceil(TILE_SIZE);
        let tiles_y = height.div_ceil(TILE_SIZE);
        let count = (tiles_x * tiles_y) as usize;
        Self {
            width,
            height,
            tiles_x,
            tiles: vec![None; count],
            dirty: Vec::new(),
            is_dirty: vec![false; count],
            version: 0,
        }
    }

    /// A raster with every pixel of the canvas set to `value` (for a new
    /// drawing's background). Pixels of edge tiles past the canvas stay 0,
    /// as everywhere. `value` 0 gives `new`'s empty raster.
    pub(crate) fn filled(width: u32, height: u32, value: u8) -> Self {
        let mut raster = Self::new(width, height);
        if value == 0 {
            return raster;
        }
        let size = TILE_SIZE as usize;
        let (w, h) = (width as usize, height as usize);
        let tiles_x = raster.tiles_x as usize;
        for (t, slot) in raster.tiles.iter_mut().enumerate() {
            let (x0, y0) = ((t % tiles_x) * size, (t / tiles_x) * size);
            let (cols, rows) = (size.min(w - x0), size.min(h - y0));
            let mut tile = Box::new([0u8; TILE_AREA]);
            for row in 0..rows {
                tile[row * size..][..cols].fill(value);
            }
            *slot = Some(tile);
        }
        raster
    }

    /// Build a raster from row-major palette indices (`width * height` bytes,
    /// top row first), e.g. decoded from a PNG, in a single pass, tile by tile:
    ///
    /// - every pixel is checked against `palette_len` (`bad_pixel` makes the
    ///   error);
    /// - all-transparent tiles stay unallocated, as always;
    /// - `reserve_tile` is called just *before* each painted tile is
    ///   allocated, so a loader can charge its memory budget for exactly what's
    ///   used, and stop before going over.
    ///
    /// Generic over the error type `E`, so the raster module doesn't need to
    /// know about loading or budgets.
    pub(crate) fn try_from_pixels<E>(
        width: u32,
        height: u32,
        pixels: &[u8],
        palette_len: usize,
        mut reserve_tile: impl FnMut() -> Result<(), E>,
        bad_pixel: impl Fn() -> E,
    ) -> Result<Self, E> {
        debug_assert_eq!(pixels.len(), (width * height) as usize);
        let mut raster = Self::new(width, height);
        let (w, h, size) = (width as usize, height as usize, TILE_SIZE as usize);
        for t in 0..raster.tiles.len() {
            let x0 = (t % raster.tiles_x as usize) * size;
            let y0 = (t / raster.tiles_x as usize) * size;
            let cols = size.min(w - x0); // on-canvas columns in this tile
            let mut tile = [0u8; TILE_AREA];
            let mut painted = false;
            for row in 0..size.min(h - y0) {
                let src = &pixels[(y0 + row) * w + x0..][..cols];
                for &v in src {
                    if v as usize >= palette_len {
                        return Err(bad_pixel());
                    }
                    painted |= v != 0;
                }
                tile[row * size..][..cols].copy_from_slice(src);
            }
            if painted {
                reserve_tile()?;
                raster.tiles[t] = Some(Box::new(tile));
            }
        }
        Ok(raster)
    }

    /// `try_from_pixels` with no limits, for tests.
    #[cfg(test)]
    pub(crate) fn from_pixels(width: u32, height: u32, pixels: &[u8]) -> Self {
        Self::try_from_pixels::<()>(width, height, pixels, 256, || Ok(()), || ())
            .expect("no limits")
    }

    /// The pixels as row-major palette indices (`width * height` bytes, top row
    /// first), e.g. for encoding a PNG.
    pub(crate) fn to_pixels(&self) -> Vec<u8> {
        let (w, h) = (self.width as usize, self.height as usize);
        let tile = TILE_SIZE as usize;
        let mut out = vec![0u8; w * h];
        for (t, slot) in self.tiles.iter().enumerate() {
            let Some(pixels) = slot else { continue };
            let (x0, y0) = (
                (t % self.tiles_x as usize) * tile,
                (t / self.tiles_x as usize) * tile,
            );
            // Copy each tile row into place, clipped at the canvas edges.
            for row in 0..tile.min(h - y0) {
                let len = tile.min(w - x0);
                let src = &pixels[row * tile..row * tile + len];
                let dst = (y0 + row) * w + x0;
                out[dst..dst + len].copy_from_slice(src);
            }
        }
        out
    }

    pub fn width(&self) -> u32 {
        self.width
    }

    pub fn height(&self) -> u32 {
        self.height
    }

    /// Number of tile columns.
    pub fn tiles_x(&self) -> u32 {
        self.tiles_x
    }

    /// Changes whenever the pixels do (see the field). Compare it with an
    /// earlier value; the number itself means nothing.
    pub fn version(&self) -> u32 {
        self.version
    }

    /// Total number of tiles.
    pub fn tile_count(&self) -> usize {
        self.tiles.len()
    }

    /// The palette index at (x, y). Out-of-bounds and empty areas read as 0.
    pub fn get(&self, x: u32, y: u32) -> u8 {
        match self.locate(x, y) {
            Some((tile, offset)) => self.tiles[tile].as_ref().map_or(0, |t| t[offset]),
            None => 0,
        }
    }

    /// Read access to one tile's pixels, or `None` if it's empty or doesn't exist.
    ///
    /// `as_deref` turns `&Option<Box<Tile>>` into `Option<&Tile>`, hiding the
    /// `Box` from callers, who don't need to know how tiles are stored.
    pub fn tile(&self, index: usize) -> Option<&Tile> {
        self.tiles.get(index)?.as_deref()
    }

    /// Which tile holds (x, y), and where inside that tile. `None` if (x, y) is
    /// outside the canvas.
    pub(crate) fn locate(&self, x: u32, y: u32) -> Option<(usize, usize)> {
        if x >= self.width || y >= self.height {
            return None;
        }
        let tile = (y / TILE_SIZE * self.tiles_x + x / TILE_SIZE) as usize;
        let offset = ((y % TILE_SIZE) * TILE_SIZE + x % TILE_SIZE) as usize;
        Some((tile, offset))
    }

    /// The tile slot itself, for taking history snapshots.
    pub(crate) fn tile_slot(&self, index: usize) -> &TileSlot {
        &self.tiles[index]
    }

    /// Replace a whole tile, e.g. when loading a saved document.
    pub(crate) fn set_tile(&mut self, index: usize, slot: TileSlot) {
        self.tiles[index] = slot;
    }

    /// Write one pixel. Caller must have checked bounds with [`Self::locate`].
    ///
    /// `pub(crate)` means "visible inside this crate only". Outside code can't
    /// write pixels directly. It has to go through a layer edit, so every change
    /// lands in history.
    pub(crate) fn set(&mut self, tile: usize, offset: usize, value: u8) {
        match &mut self.tiles[tile] {
            // Writing the value that's already there changes nothing: don't
            // mark the tile dirty, so the renderer doesn't re-upload it.
            Some(t) if t[offset] == value => return,
            Some(t) => t[offset] = value,
            // Writing transparency into an empty tile changes nothing either,
            // and we don't allocate a tile just to store zeros.
            None if value == 0 => return,
            empty @ None => {
                let mut t = Box::new([0; TILE_AREA]);
                t[offset] = value;
                *empty = Some(t);
            }
        }
        self.mark_dirty(tile);
    }

    /// Set a run of `len` pixels within one row of one tile, starting at
    /// `offset`, to `value`. The caller keeps the run inside a single tile
    /// row (see `Layer::fill_span`). Much faster than `set` per pixel: brush
    /// stamps write whole rows at once.
    pub(crate) fn fill_run(&mut self, tile: usize, offset: usize, len: usize, value: u8) {
        match &mut self.tiles[tile] {
            Some(t) => {
                let run = &mut t[offset..offset + len];
                if run.iter().all(|&v| v == value) {
                    return; // nothing changes: don't mark the tile dirty
                }
                run.fill(value);
            }
            None if value == 0 => return,
            empty @ None => {
                let mut t = Box::new([0; TILE_AREA]);
                t[offset..offset + len].fill(value);
                *empty = Some(t);
            }
        }
        self.mark_dirty(tile);
    }

    /// Like `fill_run`, but only over pixels that already show paint (per
    /// `paint`): the run recolors, never adds or removes paint. For
    /// alpha-locked layers. An empty tile has nothing to recolor.
    pub(crate) fn recolor_run(
        &mut self,
        tile: usize,
        offset: usize,
        len: usize,
        value: u8,
        paint: &PaintMask,
    ) {
        let Some(t) = &mut self.tiles[tile] else {
            return;
        };
        let mut changed = false;
        for v in &mut t[offset..offset + len] {
            if paint.shows(*v) && *v != value {
                *v = value;
                changed = true;
            }
        }
        if changed {
            self.mark_dirty(tile);
        }
    }

    /// Whether tile slots `a` and `b` show paint (per `paint`) in exactly
    /// the same pixels, whatever its colors. An empty slot has none.
    pub(crate) fn same_paint(a: &TileSlot, b: &TileSlot, paint: &PaintMask) -> bool {
        let painted = |slot: &TileSlot, i: usize| slot.as_ref().is_some_and(|t| paint.shows(t[i]));
        match (a, b) {
            (None, None) => true,
            // Compared pixel by pixel; `zip` walks both tiles together.
            (Some(a), Some(b)) => a
                .iter()
                .zip(b.iter())
                .all(|(x, y)| paint.shows(*x) == paint.shows(*y)),
            // One empty: the other must have no paint either.
            _ => (0..TILE_AREA).all(|i| !painted(a, i) && !painted(b, i)),
        }
    }

    /// Exchange a tile with `other`. Undo and redo are built on this.
    pub(crate) fn swap_tile(&mut self, index: usize, other: &mut TileSlot) {
        self.mark_dirty(index);
        std::mem::swap(&mut self.tiles[index], other);
    }

    fn mark_dirty(&mut self, index: usize) {
        self.version = self.version.wrapping_add(1);
        if !self.is_dirty[index] {
            self.is_dirty[index] = true;
            self.dirty.push(index);
        }
    }

    /// The tiles changed since the last call, emptying the list.
    pub(crate) fn take_dirty(&mut self) -> Vec<usize> {
        for &index in &self.dirty {
            self.is_dirty[index] = false;
        }
        // `mem::take` moves the Vec out and leaves an empty one behind.
        std::mem::take(&mut self.dirty)
    }

    /// If a tile has become fully transparent, free it. (Not a visible
    /// change, so it doesn't mark the tile dirty.)
    pub(crate) fn compact_tile(&mut self, index: usize) {
        if self.tiles[index]
            .as_ref()
            .is_some_and(|t| t.iter().all(|&v| v == 0))
        {
            self.tiles[index] = None;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn new_raster_is_transparent_and_allocates_nothing() {
        let r = Raster::new(100, 70);
        // 100 / 64 → 2 columns, 70 / 64 → 2 rows
        assert_eq!(r.tile_count(), 4);
        assert!((0..4).all(|i| r.tile(i).is_none()));
        assert_eq!(r.get(50, 50), 0);
    }

    #[test]
    fn set_and_get_round_trip_across_tiles() {
        let mut r = Raster::new(100, 70);
        for (x, y, v) in [(0, 0, 1), (63, 0, 2), (64, 0, 3), (99, 69, 4)] {
            let (tile, offset) = r.locate(x, y).unwrap();
            r.set(tile, offset, v);
            assert_eq!(r.get(x, y), v);
        }
    }

    #[test]
    fn out_of_bounds_is_rejected_and_reads_as_transparent() {
        let r = Raster::new(100, 70);
        assert!(r.locate(100, 0).is_none());
        assert!(r.locate(0, 70).is_none());
        assert_eq!(r.get(500, 500), 0);
    }

    #[test]
    fn writing_transparency_to_empty_tile_does_not_allocate() {
        let mut r = Raster::new(64, 64);
        r.set(0, 0, 0);
        assert!(r.tile(0).is_none());
    }

    #[test]
    fn writes_and_swaps_mark_tiles_dirty_once() {
        let mut r = Raster::new(128, 64); // 2 tiles
        assert!(r.take_dirty().is_empty());
        r.set(1, 0, 5);
        r.set(1, 1, 5); // same tile again: listed once
        r.set(0, 0, 5);
        assert_eq!(r.take_dirty(), vec![1, 0]);
        r.set(0, 0, 5); // same value again: not a change
        r.set(1, 9, 0); // transparency where it's already transparent
        assert!(r.take_dirty().is_empty());
        assert!(r.take_dirty().is_empty()); // taking empties the list
        r.swap_tile(0, &mut None);
        assert_eq!(r.take_dirty(), vec![0]);
    }

    #[test]
    fn pixels_round_trip_through_tiles() {
        // 70×70 spans 2×2 tiles, with partial tiles on the right and bottom.
        let pixels: Vec<u8> = (0..70 * 70).map(|i| (i % 7) as u8).collect();
        let r = Raster::from_pixels(70, 70, &pixels);
        assert_eq!(r.to_pixels(), pixels);
        assert_eq!(r.get(69, 69), pixels[70 * 70 - 1]);
    }

    #[test]
    fn try_from_pixels_reserves_each_painted_tile_and_checks_pixels() {
        let mut pixels = vec![0u8; 130 * 70]; // 3×2 tiles
        pixels[0] = 1; // tile 0
        pixels[69 * 130 + 129] = 2; // tile 5 (bottom-right corner)
        let mut reserved = 0;
        let reserve = || {
            reserved += 1;
            Ok::<(), ()>(())
        };
        let r = Raster::try_from_pixels(130, 70, &pixels, 3, reserve, || ()).unwrap();
        assert_eq!(reserved, 2);
        assert_eq!((0..6).filter(|&i| r.tile(i).is_some()).count(), 2);
        // A pixel beyond the palette is an error.
        assert!(Raster::try_from_pixels(130, 70, &pixels, 2, || Ok(()), || ()).is_err());
        // And a refused reservation stops the build.
        assert!(Raster::try_from_pixels(130, 70, &pixels, 3, || Err(()), || ()).is_err());
    }

    #[test]
    fn from_pixels_leaves_empty_tiles_unallocated() {
        let mut pixels = vec![0u8; 128 * 64];
        pixels[5] = 1; // only tile 0 has paint
        let r = Raster::from_pixels(128, 64, &pixels);
        assert!(r.tile(0).is_some());
        assert!(r.tile(1).is_none());
    }

    #[test]
    fn fill_run_writes_a_row_segment_and_marks_dirty_only_on_change() {
        let mut r = Raster::new(128, 64);
        r.fill_run(1, 64 * 3 + 10, 5, 7); // tile 1, row 3, columns 10..15
        assert_eq!(r.get(64 + 10, 3), 7);
        assert_eq!(r.get(64 + 14, 3), 7);
        assert_eq!(r.get(64 + 15, 3), 0);
        assert_eq!(r.take_dirty(), vec![1]);
        r.fill_run(1, 64 * 3 + 10, 5, 7); // same again: no change
        r.fill_run(0, 0, 64, 0); // transparency on an empty tile
        assert!(r.take_dirty().is_empty());
        assert!(r.tile(0).is_none());
    }

    #[test]
    fn compact_frees_transparent_tiles() {
        let mut r = Raster::new(64, 64);
        r.set(0, 5, 3);
        r.set(0, 5, 0);
        assert!(r.tile(0).is_some());
        r.compact_tile(0);
        assert!(r.tile(0).is_none());
    }
}
