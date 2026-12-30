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
//!
//! ## Locks
//!
//! A layer can be locked (`Lock`). A full lock is enforced by the document,
//! which refuses to start edits or step the history of such a layer. An
//! alpha lock is enforced here, in the pixel writes themselves: while it's
//! on, a write lands only where there's already paint, and never writes a
//! color that shows nothing, so whatever draws on the layer (a brush, a
//! line, a pixel) can only recolor it.
//!
//! What shows paint depends on the palette (a color replaced by
//! transparency shows nothing), which the layer doesn't have: the document
//! hands each edit the palette's `PaintMask` when it begins. The palette
//! can't change during an edit, so the mask holds for all of it.

use std::cell::Cell;
use std::collections::BTreeMap;

use crate::error::Error;
use crate::history::{History, Revert};
use crate::palette::PaintMask;
use crate::raster::{Raster, TILE_AREA, TILE_SIZE, TileSlot};
use crate::selection::Selection;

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

/// What a layer's lock allows. Not part of history: like visibility, it's
/// how the user is working with the layer, not a change to it.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Lock {
    /// Anything goes.
    #[default]
    None,
    /// **Alpha lock:** where the layer has paint can't change. Drawing only
    /// recolors pixels that already have paint; erasing is refused, and so
    /// is any undo or redo that would add or remove paint (owner,
    /// 2026-12-28). Steps that only recolor (every stroke made under the
    /// lock, for one) still undo and redo.
    ///
    /// "Paint" is any pixel that shows a color: not index 0, and not a
    /// color replaced by transparency (`Document::remove_color_replacing`),
    /// whose pixels keep their index but show nothing. Those count as empty
    /// (owner, 2026-12-28): what's protected is what the user sees. (A
    /// pixel's index changes only when it's drawn on; the planned culling,
    /// where history is given up anyway, will rewrite them to 0.)
    Alpha,
    /// **Full lock:** the pixels can't change at all: no drawing, no
    /// erasing, no undo or redo, as on a hidden layer (owner, 2026-12-27).
    Full,
}

impl Lock {
    /// The lock as one byte, the same everywhere it crosses a boundary (the
    /// file format's layer blobs, the wasm bridge): 0 none, 1 alpha, 2 full.
    pub fn code(self) -> u8 {
        match self {
            Lock::None => 0,
            Lock::Alpha => 1,
            Lock::Full => 2,
        }
    }

    /// The stronger of two locks (full over alpha over none): a layer's
    /// lock as it applies, given its group's (owner, 2026-12-29: locking a
    /// group locks every layer in it).
    pub fn stronger(self, other: Lock) -> Lock {
        match (self, other) {
            (Lock::Full, _) | (_, Lock::Full) => Lock::Full,
            (Lock::Alpha, _) | (_, Lock::Alpha) => Lock::Alpha,
            _ => Lock::None,
        }
    }

    /// The lock a byte from `code` stands for; `None` for any other byte.
    pub fn from_code(code: u8) -> Option<Lock> {
        match code {
            0 => Some(Lock::None),
            1 => Some(Lock::Alpha),
            2 => Some(Lock::Full),
            _ => None,
        }
    }
}

/// A colorize session's **working layers** (owner, 2026-12-29: shown as
/// different and temporary). A session is just these layers being there:
/// started, applied and cancelled as one step each on the layers chain
/// (`Document::start_colorize`), and saved with the document like any
/// layer, so it survives a reload. Not history: a layer keeps its role.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub enum Role {
    /// An ordinary layer.
    #[default]
    None,
    /// Color scribbled into the areas to fill (see `colorize`).
    Hints,
    /// Temporary lines that close gaps, as walls; gone when applied.
    Blockers,
    /// The result, previewed: written whole by each preview, with no
    /// history (it's made, not drawn), and fully locked against drawing.
    Flats,
}

impl Role {
    /// The role as a number, the same everywhere it crosses a boundary
    /// (the file format's layer flags, the wasm bridge): 0 none, 1 hints,
    /// 2 blockers, 3 flats.
    pub fn code(self) -> u8 {
        match self {
            Role::None => 0,
            Role::Hints => 1,
            Role::Blockers => 2,
            Role::Flats => 3,
        }
    }

    pub fn from_code(code: u8) -> Option<Role> {
        match code {
            0 => Some(Role::None),
            1 => Some(Role::Hints),
            2 => Some(Role::Blockers),
            3 => Some(Role::Flats),
            _ => None,
        }
    }
}

/// A layer-chain history entry: the earlier contents of each tile one edit
/// touched, sorted by tile index. Applying it swaps those tiles with the
/// layer's current ones, which turns it into the matching redo entry.
#[derive(Debug)]
pub(crate) struct TileEdit {
    pub(crate) tiles: Vec<(usize, TileSlot)>,
    /// Whether applying this entry leaves the layer's paint where it is
    /// (`keeps_paint`), with the palette mask it was worked out under:
    /// worked out the first time it's asked, then kept until the mask
    /// changes.
    ///
    /// For a given mask the answer never changes. When asked, the entry is
    /// next in line (undo's or redo's), and the layer's tiles are then
    /// always exactly the entry's other side: the state it was made from,
    /// or undone from. (Between edits, a layer's pixels change only through
    /// its own history, and a pending edit is either ended, becoming the
    /// newest entry, or cancelled, putting the tiles back.) Applying the
    /// entry swaps the two sides, and comparing paint is the same either
    /// way round, so the answer is the same for its undo and its redo. Only
    /// the palette can change it, by changing which colors show nothing:
    /// hence the mask, kept to compare.
    ///
    /// Asked on every check of what undo and redo can do (`available_steps`,
    /// read by the app whenever it redraws its buttons), which without this
    /// would compare every pixel of every tile the entry touched, each time.
    keeps_paint: Cell<Option<(PaintMask, bool)>>,
    /// For a transform's entry: the selection before it and after it, so
    /// undoing it brings the selection back as well as the pixels, and
    /// redoing moves it again (owner, 2026-12-30). The document applies
    /// it (`Document::step`): the selection is the document's. Boxed, as
    /// most entries have none. Not saved: selections never are, so after a
    /// reload the entry undoes the pixels only.
    pub(crate) selection: Option<Box<SelectionSides>>,
}

/// A transform's selection on either side of its history entry (`None`:
/// nothing selected).
#[derive(Debug)]
pub(crate) struct SelectionSides {
    pub(crate) before: Option<Selection>,
    pub(crate) after: Option<Selection>,
}

impl TileEdit {
    pub(crate) fn new(tiles: Vec<(usize, TileSlot)>) -> TileEdit {
        TileEdit {
            tiles,
            keeps_paint: Cell::new(None),
            selection: None,
        }
    }

    /// Whether applying this entry to `raster` (the layer's own, with this
    /// entry next in line) would leave its paint where it is (recoloring at
    /// most): every stored tile shows paint (per `paint`) in exactly the
    /// pixels the raster's tile does. Kept for as long as `paint` is the
    /// same (see the field).
    fn keeps_paint(&self, raster: &Raster, paint: &PaintMask) -> bool {
        if let Some((mask, keeps)) = self.keeps_paint.get()
            && mask == *paint
        {
            return keeps;
        }
        let keeps = self
            .tiles
            .iter()
            .all(|(index, slot)| Raster::same_paint(slot, raster.tile_slot(*index), paint));
        self.keeps_paint.set(Some((*paint, keeps)));
        keeps
    }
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
    lock: Lock,
    /// A **reference layer** (owner, 2026-12-29): lineart that fills can
    /// see from other layers (`FillSource::Reference`), and that colorize
    /// fills behind. How the user is working with the layer, like its lock:
    /// saved, not history.
    reference: bool,
    /// A colorize working layer's role (`Role`), or `Role::None`.
    role: Role,
    /// A **layer group** (owner, 2026-12-29) rather than a layer of pixels:
    /// a heading in the layer list that holds the layers just below it
    /// (those whose `parent` it is). It has a name, visibility and lock,
    /// which apply to every layer in it, but no pixels of its own (its
    /// raster stays empty, and drawing on it is refused). One level deep:
    /// a group is never in a group. See `Document`'s "layer groups".
    group: bool,
    /// The group this layer is in, if any (never set on a group).
    parent: Option<LayerId>,
    /// A group shown folded shut in the layer list: saved with the drawing,
    /// not history (how the user is looking at the list, like visibility).
    folded: bool,
    raster: Raster,
    history: History<TileEdit>,
    /// `Some` while an edit is in progress.
    pending: Option<Pending>,
}

/// What a layer keeps while an edit is in progress.
#[derive(Debug)]
struct Pending {
    /// The original contents of every tile the edit has touched so far,
    /// keyed by tile index. A `BTreeMap` keeps keys sorted, so the resulting
    /// history entry is the same on every machine.
    tiles: BTreeMap<usize, TileSlot>,
    /// Which pixels show paint, for an alpha lock (see the module docs).
    paint: PaintMask,
    /// Whether an alpha lock applies to this edit: the layer's own, or its
    /// group's (the document decides, as only it knows the group).
    recolor: bool,
}

impl Layer {
    /// Rebuild a layer from saved parts (see the `format` module).
    pub(crate) fn restore(
        id: LayerId,
        name: String,
        visible: bool,
        lock: Lock,
        raster: Raster,
        history: History<TileEdit>,
    ) -> Self {
        Self {
            id,
            name,
            visible,
            lock,
            reference: false, // (set after, by `set_reference`)
            role: Role::None, // (and `set_role`)
            group: false,     // (and `make_group`, `set_parent`, `set_folded`)
            parent: None,
            folded: false,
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
            lock: Lock::None,
            reference: false,
            role: Role::None,
            group: false,
            parent: None,
            folded: false,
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

    pub fn lock(&self) -> Lock {
        self.lock
    }

    pub(crate) fn set_lock(&mut self, lock: Lock) {
        self.lock = lock;
    }

    /// Whether it's a reference layer (see the field).
    pub fn reference(&self) -> bool {
        self.reference
    }

    pub(crate) fn set_reference(&mut self, reference: bool) {
        self.reference = reference;
    }

    /// A new, empty layer group (see the `group` field).
    pub(crate) fn new_group(id: LayerId, name: String, width: u32, height: u32) -> Self {
        let mut group = Layer::new(id, name, width, height);
        group.group = true;
        group
    }

    /// Whether it's a layer group, not a layer of pixels (see the field).
    pub fn is_group(&self) -> bool {
        self.group
    }

    /// Mark a restored layer as a group (loading; see `new_group`).
    pub(crate) fn make_group(&mut self) {
        self.group = true;
    }

    /// The group it's in, if any.
    pub fn parent(&self) -> Option<LayerId> {
        self.parent
    }

    pub(crate) fn set_parent(&mut self, parent: Option<LayerId>) {
        self.parent = parent;
    }

    /// Whether a group is shown folded shut (see the field).
    pub fn folded(&self) -> bool {
        self.folded
    }

    pub(crate) fn set_folded(&mut self, folded: bool) {
        self.folded = folded;
    }

    /// Its colorize role (see `Role`).
    pub fn role(&self) -> Role {
        self.role
    }

    pub(crate) fn set_role(&mut self, role: Role) {
        self.role = role;
    }

    /// Replace every pixel, outside history (`pixels`: row by row, the
    /// canvas's size): for colorize's previews, which make the flats layer
    /// whole each time rather than drawing it. Only tiles that change are
    /// touched (and marked for redrawing). Not during an edit. Any history
    /// the layer had goes: its steps were for pixels that are gone (a
    /// preview someone unlocked and drew on), and undoing one now would
    /// put stale tiles back.
    pub(crate) fn overwrite(&mut self, pixels: &[u8]) {
        debug_assert!(self.pending.is_none());
        self.history = History::default();
        let (w, h) = (self.raster.width() as usize, self.raster.height() as usize);
        let size = TILE_SIZE as usize;
        let tiles_x = self.raster.tiles_x() as usize;
        for t in 0..self.raster.tile_count() {
            let (x0, y0) = ((t % tiles_x) * size, (t / tiles_x) * size);
            let cols = size.min(w - x0);
            let mut tile = [0u8; TILE_AREA];
            for row in 0..size.min(h - y0) {
                tile[row * size..][..cols].copy_from_slice(&pixels[(y0 + row) * w + x0..][..cols]);
            }
            let painted = tile.iter().any(|&v| v != 0);
            let same = match self.raster.tile(t) {
                Some(old) => old[..] == tile[..],
                None => !painted,
            };
            if !same {
                let mut slot = painted.then(|| Box::new(tile));
                self.raster.swap_tile(t, &mut slot);
            }
        }
    }

    /// Whether the next undo (or, with `undo` false, redo) would leave the
    /// layer's paint (per the palette's `paint` mask) where it is
    /// (recoloring at most), as an alpha lock requires. True when there's
    /// no such step: nothing would change.
    pub(crate) fn next_step_keeps_paint(&self, undo: bool, paint: &PaintMask) -> bool {
        self.history
            .next(undo)
            .is_none_or(|entry| entry.keeps_paint(&self.raster, paint))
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

    /// Start an edit. `lock` is the lock that applies: the layer's own or
    /// its group's, whichever is stronger (`Document::lock_at`; a layer
    /// doesn't know its group, so it is told). Only an alpha lock matters
    /// here: the caller has already refused a full one. `paint` is the
    /// palette's `PaintMask`: which pixels show paint, which an alpha lock
    /// keeps (see the module docs).
    pub(crate) fn begin_edit(&mut self, lock: Lock, paint: PaintMask) -> Result<(), Error> {
        if self.pending.is_some() {
            return Err(Error::EditInProgress);
        }
        self.pending = Some(Pending {
            tiles: BTreeMap::new(),
            paint,
            recolor: lock == Lock::Alpha,
        });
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
        // Alpha lock: only recolor paint that's there, with a color that
        // shows (see `Lock::Alpha`).
        if pending.recolor {
            let paint = &pending.paint;
            let painted = self
                .raster
                .tile(tile)
                .is_some_and(|t| paint.shows(t[offset]));
            if !painted || !paint.shows(value) {
                return Ok(());
            }
        }
        // On first touch, save the tile's original contents. `entry` looks
        // the key up once and `or_insert_with` only runs the copy if it's new.
        pending
            .tiles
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
        // Alpha lock: never write a color that shows nothing (see
        // `Lock::Alpha`); `recolor_run` writes only over paint.
        let recolor = pending.recolor;
        if recolor && !pending.paint.shows(value) {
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
            let len = (run_end - x) as usize;
            // Skip a run this write wouldn't change, before snapshotting its
            // tile for history: refilling a big area with its own color
            // shouldn't copy every tile it covers (64 MB at 8192²).
            let changes = match self.raster.tile(tile) {
                Some(t) => t[offset..offset + len]
                    .iter()
                    .any(|&v| v != value && (!recolor || pending.paint.shows(v))),
                // An empty tile changes only if paint is added to it, which
                // recoloring never does.
                None => value != 0 && !recolor,
            };
            if !changes {
                x = run_end;
                continue;
            }
            pending
                .tiles
                .entry(tile)
                .or_insert_with(|| self.raster.tile_slot(tile).clone());
            if recolor {
                self.raster
                    .recolor_run(tile, offset, len, value, &pending.paint);
            } else {
                self.raster.fill_run(tile, offset, len, value);
            }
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
        for (index, before) in pending.tiles {
            self.raster.compact_tile(index);
            if *self.raster.tile_slot(index) != before {
                tiles.push((index, before));
            }
        }
        if tiles.is_empty() {
            return Ok(false);
        }
        self.history.push(TileEdit::new(tiles));
        Ok(true)
    }

    /// Abandon the current edit: put every touched tile back as it was and
    /// record nothing. For strokes that turn out to be accidental, such as a
    /// finger that becomes a two-finger zoom gesture.
    pub(crate) fn cancel_edit(&mut self) -> Result<(), Error> {
        let pending = self.pending.take().ok_or(Error::NoEditInProgress)?;
        for (index, mut original) in pending.tiles {
            self.raster.swap_tile(index, &mut original);
        }
        Ok(())
    }

    /// Change pixels of one tile, for a transform (`crate::transform`):
    /// `change(x, y, value)` is asked about each of the tile's pixels on
    /// the canvas (canvas coordinates, and its value now) and returns the
    /// new value, or `None` to leave it. The tile is saved before its first
    /// change, for the pending edit (commit or cancel), and in `also` if
    /// given (the transform's own record of what a placement covered).
    /// Locks aren't checked here: transforms refuse locked layers outright.
    /// Only during an edit (a transform is one): without one, a bug, it
    /// asserts in debug builds and does nothing in release.
    pub(crate) fn edit_tile(
        &mut self,
        tile: usize,
        mut also: Option<&mut BTreeMap<usize, TileSlot>>,
        mut change: impl FnMut(u32, u32, u8) -> Option<u8>,
    ) {
        debug_assert!(self.pending.is_some(), "edit_tile outside an edit");
        let Some(pending) = self.pending.as_mut() else {
            return;
        };
        let (width, height) = (self.raster.width(), self.raster.height());
        let size = TILE_SIZE;
        let tiles_x = self.raster.tiles_x();
        let (ox, oy) = (
            (tile as u32 % tiles_x) * size,
            (tile as u32 / tiles_x) * size,
        );
        let mut saved = false;
        // Only the part of the tile on the canvas (edge tiles run past it).
        for y in oy..(oy + size).min(height) {
            for x in ox..(ox + size).min(width) {
                let offset = ((y - oy) * size + (x - ox)) as usize;
                let now = self.raster.tile(tile).map_or(0, |t| t[offset]);
                let Some(value) = change(x, y, now) else {
                    continue;
                };
                if value == now {
                    continue;
                }
                if !saved {
                    let slot = self.raster.tile_slot(tile);
                    pending.tiles.entry(tile).or_insert_with(|| slot.clone());
                    if let Some(also) = also.as_deref_mut() {
                        also.entry(tile).or_insert_with(|| slot.clone());
                    }
                    saved = true;
                }
                self.raster.set(tile, offset, value);
            }
        }
    }

    /// Put each tile in `saved` back as it holds it, emptying it: undoing a
    /// transform's last placement (see `edit_tile`). Within the pending
    /// edit, which saved these tiles' originals when they were first
    /// changed (so cancelling it restores them too).
    pub(crate) fn put_back(&mut self, saved: &mut BTreeMap<usize, TileSlot>) {
        debug_assert!(self.pending.is_some(), "put_back outside an edit");
        for (index, mut slot) in std::mem::take(saved) {
            self.raster.swap_tile(index, &mut slot);
        }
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

    /// Attach a transform's selection sides to the newest entry (the
    /// transform's, just recorded by `end_edit`).
    pub(crate) fn set_newest_selection(&mut self, sides: SelectionSides) {
        if let Some(entry) = self.history.newest_mut() {
            entry.selection = Some(Box::new(sides));
        }
    }

    /// The selection the entry just undone (`undo`) or redone wants, if it
    /// is a transform's: its before or after side. (`Some(None)`: nothing
    /// selected.)
    pub(crate) fn stepped_selection(&self, undone: bool) -> Option<Option<Selection>> {
        let (undo, redo) = self.history.stacks();
        // An undone entry has moved to the redo stack; a redone one back.
        let entry = if undone { redo.last() } else { undo.last() }?;
        let sides = entry.selection.as_ref()?;
        Some(if undone {
            sides.before.clone()
        } else {
            sides.after.clone()
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// What shows paint with nothing replaced by transparency: every index
    /// but 0. (A layer has no palette; the document's tests cover
    /// replacements.)
    const PAINT: PaintMask = PaintMask::ALL_BUT_TRANSPARENT;

    fn layer() -> Layer {
        Layer::new(LayerId(1), "test".into(), 100, 100)
    }

    #[test]
    fn pixels_only_change_inside_an_edit() {
        let mut l = layer();
        assert_eq!(l.set_pixel(1, 1, 2), Err(Error::NoEditInProgress));
        l.begin_edit(Lock::None, PAINT).unwrap();
        assert_eq!(l.begin_edit(Lock::None, PAINT), Err(Error::EditInProgress));
        l.set_pixel(1, 1, 2).unwrap();
        assert!(l.end_edit().unwrap());
        assert_eq!(l.raster().get(1, 1), 2);
    }

    #[test]
    fn one_edit_is_one_undo_step() {
        let mut l = layer();
        l.begin_edit(Lock::None, PAINT).unwrap();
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
        l.begin_edit(Lock::None, PAINT).unwrap();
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
        l.begin_edit(Lock::None, PAINT).unwrap();
        l.set_pixel(1, 1, 2).unwrap();
        l.end_edit().unwrap();

        l.begin_edit(Lock::None, PAINT).unwrap();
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
        l.begin_edit(Lock::None, PAINT).unwrap();
        l.set_pixel(5, 5, 0).unwrap(); // transparent onto transparent
        assert!(!l.end_edit().unwrap());
        assert_eq!(l.history().lens(), (0, 0));
    }

    #[test]
    fn off_canvas_pixels_are_ignored() {
        let mut l = layer();
        l.begin_edit(Lock::None, PAINT).unwrap();
        l.draw_line((-50, 10), (150, 10), 1).unwrap();
        l.end_edit().unwrap();
        assert_eq!(l.raster().get(0, 10), 1);
        assert_eq!(l.raster().get(99, 10), 1);
    }

    #[test]
    fn absurd_coordinates_are_rejected() {
        let mut l = layer();
        l.begin_edit(Lock::None, PAINT).unwrap();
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
    fn alpha_lock_only_recolors_paint() {
        let mut l = layer();
        l.begin_edit(Lock::None, PAINT).unwrap();
        l.fill_span(5, 0, 10, 1).unwrap(); // paint at x 0..10 of row 5
        l.end_edit().unwrap();
        l.begin_edit(Lock::Alpha, PAINT).unwrap();
        l.fill_span(5, 5, 80, 2).unwrap(); // crosses into empty pixels and an empty tile
        l.set_pixel(20, 20, 2).unwrap(); // empty: stays empty
        l.set_pixel(1, 5, 0).unwrap(); // erasing: refused
        l.fill_span(5, 0, 2, 0).unwrap();
        assert!(l.end_edit().unwrap());
        let row: Vec<u8> = (0..12).map(|x| l.raster().get(x, 5)).collect();
        assert_eq!(row, [1, 1, 1, 1, 1, 2, 2, 2, 2, 2, 0, 0]);
        assert_eq!(l.raster().get(20, 20), 0);
        assert!(l.raster().tile(1).is_none(), "no tile made to hold nothing");
        // That stroke only recolored, so it may be undone and redone; the
        // first, which added the paint, may not.
        assert!(l.next_step_keeps_paint(true, &PAINT));
        assert!(l.undo());
        assert!(!l.next_step_keeps_paint(true, &PAINT));
        assert!(l.next_step_keeps_paint(false, &PAINT));
    }

    #[test]
    fn keeping_paint_means_the_same_pixels_whatever_their_colors() {
        let mut l = layer();
        assert!(
            l.next_step_keeps_paint(true, &PAINT),
            "no step: nothing changes"
        );
        // Paint, then recolor, then erase one pixel and paint another
        // (the same amount of paint, moved).
        for (x, value) in [(3, 1), (3, 2)] {
            l.begin_edit(Lock::None, PAINT).unwrap();
            l.set_pixel(x, 3, value).unwrap();
            l.end_edit().unwrap();
        }
        l.begin_edit(Lock::None, PAINT).unwrap();
        l.set_pixel(3, 3, 0).unwrap();
        l.set_pixel(4, 3, 2).unwrap();
        l.end_edit().unwrap();
        assert!(!l.next_step_keeps_paint(true, &PAINT)); // undo would move paint back
        l.undo();
        assert!(l.next_step_keeps_paint(true, &PAINT)); // undo would recolor 2 → 1
        assert!(!l.next_step_keeps_paint(false, &PAINT));
        l.undo();
        assert!(!l.next_step_keeps_paint(true, &PAINT)); // undo would remove the pixel
    }

    #[test]
    fn line_includes_both_endpoints_in_every_direction() {
        for (a, b) in [
            ((10, 10), (20, 14)),
            ((20, 14), (10, 10)),
            ((5, 30), (5, 2)),
        ] {
            let mut l = layer();
            l.begin_edit(Lock::None, PAINT).unwrap();
            l.draw_line(a, b, 1).unwrap();
            l.end_edit().unwrap();
            assert_eq!(l.raster().get(a.0 as u32, a.1 as u32), 1);
            assert_eq!(l.raster().get(b.0 as u32, b.1 as u32), 1);
        }
    }
}
