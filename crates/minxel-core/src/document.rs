//! A whole minxel document: palette, layers, and the history chains that tie
//! them together. This is the engine's main entry point.
//!
//! ## History chains
//!
//! Every undoable action belongs to exactly one chain (see docs/architecture.md):
//!
//! - each **layer** has its own chain, for pixel edits
//! - the **palette** chain records adding, recoloring and removing colors
//! - the **layers** chain records adding, deleting, moving and renaming layers
//!   (and splitting one by color: several of those as one step, `LayerOp::Batch`)
//!
//! [`Document::undo`] and [`Document::redo`] name the chain they act on, and
//! touch nothing else. Which chain a control undoes is the host's choice; the
//! app gives each its own (owner, 2026-12-28): gestures and the side bar's
//! buttons undo the active layer's drawing, and the palette and layers
//! panels have undo and redo buttons for their own chains.
//!
//! The chains can never invalidate each other, which is what makes them safe to
//! undo independently:
//! - palette slots are never destroyed, only unlisted, so pixels always point
//!   at a real color
//! - a deleted layer is kept whole (pixels and history) inside the layers
//!   chain's entry
//! - layers-chain undo uses list *positions*, which is safe because only the
//!   layers chain changes the list, and it's strictly last-in, first-out
//!
//! ## Removed colors
//!
//! Pixel edits may use any existing palette slot, including removed (unlisted)
//! ones. That's deliberate: replaying recorded strokes, and a future eyedropper,
//! need to be able to paint with colors that have since left the palette.
//! Keeping removed colors out of the color picker is the UI's job.

use crate::brush::stroke::{Canvas, Stroke, Target};
use crate::brush::{Brush, Sample};
use crate::colorize::{AutoColors, ColorizeOptions, MAX_SPECK, colorize};
use crate::error::{Error, LayerAction};
use crate::flood::{FillOptions, FillSource, MAX_FILL_GAP, flood, looked_at};
use crate::history::{History, Revert};
use crate::layer::{Layer, LayerId, Lock, Role, SelectionSides};
use crate::palette::{MAX_SLOTS, Palette, PaletteEdit, Rgb, Slot, SlotChange, TRANSPARENT};
use crate::raster::{Raster, TILE_AREA, TILE_SIZE, Tile};
use crate::selection::{SelectMode, Selection};
use crate::transform::{Affine, Floating, Rect, content_bounds};

/// Largest allowed canvas width or height, in pixels.
///
/// The limit is about memory, not math. At 8192×8192 a fully painted layer
/// takes 64 MiB, and a full RGBA composite takes 256 MiB (plus a copy on the JS
/// side). At 16384 those numbers quadruple, which risks crashing memory-limited
/// devices such as an iPad. Compositing by region, which comes with the
/// renderer, could allow raising it later.
pub const MAX_DIMENSION: u32 = 8192;

/// Most layers a document may have. Far beyond what drawing needs, but a
/// firm limit keeps loading checks fast and bounded: a file can't describe a
/// layer history that's quadratically slow to validate.
pub const MAX_LAYERS: usize = 1000;

/// The most tiles a split by color may make (`split_layer_by_color`):
/// 65,536 tiles of 4 KiB, 256 MiB. Each painted tile becomes one tile per
/// color in it, so flats (a color or two a tile) split whole at the
/// largest canvas (16,384 tiles at 8192²), while a noisy layer, every
/// color everywhere, would need up to 255 times its own memory: past what
/// a browser tab can hold, which would end the engine, unsaved work and
/// all. Refused instead. (Each piece also has a tile table, about 5 bytes
/// a tile in the browser: some 80 KB a piece at 8192², 21 MB for 255
/// pieces, not counted here.)
pub const MAX_SPLIT_TILES: usize = 65_536;

/// Longest layer name, in bytes of UTF-8 (256: plenty for a name, and a
/// firm bound on how large a saved file's manifest can get).
pub const MAX_NAME_BYTES: usize = 256;

/// One of the document's history chains: what undo and redo act on.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Chain {
    /// One layer's pixel edits.
    Layer(LayerId),
    Palette,
    /// Structural layer operations.
    Layers,
}

/// A layers-chain history entry. Positions are indices into the layer list,
/// with 0 at the bottom.
#[derive(Debug)]
pub(crate) enum LayerOp {
    /// Insert this layer at `index`. Applying it turns it into `Remove`.
    Insert { index: usize, layer: Box<Layer> },
    /// Remove the layer at `index`. Applying it turns it into `Insert`, which
    /// holds the removed layer, history and all.
    Remove { index: usize },
    /// Take the layer at `from` and put it at `to`. Its own inverse, with the
    /// two positions swapped.
    Move { from: usize, to: usize },
    /// Give the layer at `index` this name, keeping the old one for the way back.
    Rename { index: usize, name: String },
    /// Put the layer at `index` in this group (or none), keeping the old one
    /// for the way back (layer groups, owner 2026-12-29).
    SetParent {
        index: usize,
        parent: Option<LayerId>,
    },
    /// Several of the above as one step, a **batch**, applied in order
    /// (splitting a layer by color: its pieces inserted, then it removed).
    /// Each applies in the list as the one before it left it, so the way
    /// back is each one's inverse in reverse order: applying a batch turns
    /// every entry into its inverse and reverses the list. Never nested:
    /// batches hold only single operations (the file format relies on it).
    /// The layer limit holds at every moment inside a batch, both ways, not
    /// just at its end: loading checks each entry (so a batch that inserts
    /// before it removes needs room for the extra layers in between).
    /// (Called a "group" until layer groups came, 2026-12-29: the file
    /// format's tag 4 is the same.)
    Batch(Vec<LayerOp>),
}

/// A layer's name with a word after it, for a layer made from it (a split
/// piece's color, a duplicate's "copy"): `"Lines #1a1c2c"`, or just the
/// word for a layer with no name. The name is cut short (at a character
/// boundary) so the whole fits `MAX_NAME_BYTES`.
fn name_with(layer: &str, word: &str) -> String {
    if layer.is_empty() {
        return word.to_owned();
    }
    let mut end = layer.len().min(MAX_NAME_BYTES - 1 - word.len());
    while !layer.is_char_boundary(end) {
        end -= 1;
    }
    format!("{} {word}", &layer[..end])
}

/// A split piece's name: the layer's, then its color as `#rrggbb`.
fn piece_name(layer: &str, hex: u32) -> String {
    name_with(layer, &format!("#{hex:06x}"))
}

/// Check layer groups' rules (see `Document`'s "layer groups") over a
/// layer list given as (id, is a group, parent), bottom first: a group is
/// never in a group, and a layer in a group sits directly below it or below
/// another layer of the same group. (So following the layers up from any
/// layer in a group always reaches the group.) The reason, if broken.
pub(crate) fn check_groups(list: &[(LayerId, bool, Option<LayerId>)]) -> Result<(), &'static str> {
    for (i, &(_, group, parent)) in list.iter().enumerate() {
        let Some(parent) = parent else { continue };
        if group {
            return Err("a group inside a group");
        }
        match list.get(i + 1) {
            Some(&(id, true, _)) if id == parent => {}
            Some(&(_, false, above)) if above == Some(parent) => {}
            _ => return Err("a layer apart from its group"),
        }
    }
    Ok(())
}

/// `check_groups`' view of a list of layers.
pub(crate) fn group_shape(layers: &[Layer]) -> Vec<(LayerId, bool, Option<LayerId>)> {
    layers
        .iter()
        .map(|l| (l.id(), l.is_group(), l.parent()))
        .collect()
}

impl Revert<Vec<Layer>> for LayerOp {
    fn revert(&mut self, layers: &mut Vec<Layer>) {
        match self {
            LayerOp::Move { from, to } => {
                let layer = layers.remove(*from);
                layers.insert(*to, layer);
                std::mem::swap(from, to);
            }
            LayerOp::Rename { index, name } => {
                std::mem::swap(&mut layers[*index].name, name);
            }
            LayerOp::SetParent { index, parent } => {
                let old = layers[*index].parent();
                layers[*index].set_parent(*parent);
                *parent = old;
            }
            LayerOp::Batch(ops) => {
                for op in ops.iter_mut() {
                    op.revert(layers);
                }
                ops.reverse();
            }
            LayerOp::Remove { index } => {
                let index = *index;
                let layer = Box::new(layers.remove(index));
                *self = LayerOp::Insert { index, layer };
            }
            LayerOp::Insert { .. } => {
                // To move the layer out of `self`, swap a cheap placeholder in
                // first. Rust won't let us leave `self` half-empty, even briefly.
                let LayerOp::Insert { index, layer } =
                    std::mem::replace(self, LayerOp::Remove { index: 0 })
                else {
                    unreachable!("we just matched Insert");
                };
                layers.insert(index, *layer);
                *self = LayerOp::Remove { index };
            }
        }
    }
}

#[derive(Debug)]
// Fields are `pub(crate)` so the `format` module can save and rebuild
// documents. Everything outside the crate goes through the methods below.
pub struct Document {
    pub(crate) width: u32,
    pub(crate) height: u32,
    pub(crate) palette: Palette,
    pub(crate) palette_history: History<PaletteEdit>,
    /// Bottom layer first.
    pub(crate) layers: Vec<Layer>,
    pub(crate) layers_history: History<LayerOp>,
    pub(crate) active_layer: LayerId,
    /// Next id to hand out. Ids are never reused within a document.
    pub(crate) next_layer_id: u32,
    /// Bumped on every change worth saving. See "Change tracking".
    pub(crate) revision: u32,
    /// The brush stroke in progress, if any (see `begin_stroke`). Boxed: it's
    /// large, and most of the time there isn't one.
    pub(crate) stroke: Option<Box<Stroke>>,
    /// Bumped whenever any palette slot changes (its color, or whether it's
    /// listed). See "Change tracking".
    pub(crate) palette_version: u32,
    /// Bumped whenever the layer list or a layer's properties change.
    pub(crate) layers_version: u32,
    /// What's selected, `None` for nothing (never an empty `Selection`).
    /// The document's, not a layer's; how the user is working, so not
    /// history and not saved (see `crate::selection`).
    pub(crate) selection: Option<Selection>,
    /// Bumped whenever the selection changes. See "Change tracking".
    pub(crate) selection_version: u32,
    /// The transform in progress, if any (see `begin_transform`). Boxed,
    /// as `stroke` is.
    pub(crate) transform: Option<Box<Floating>>,
}

/// Everything a saved document consists of: what the `format` module reads
/// from a file and hands to `Document::from_parts`. Change-tracking counters
/// aren't part of it; a rebuilt document starts them fresh.
pub(crate) struct Parts {
    pub width: u32,
    pub height: u32,
    pub palette: Palette,
    pub palette_history: History<PaletteEdit>,
    pub layers: Vec<Layer>,
    pub layers_history: History<LayerOp>,
    pub active_layer: LayerId,
    pub next_layer_id: u32,
}

impl Document {
    /// Rebuild a document from validated parts. This is how the format
    /// module builds documents, so it never touches the change-tracking
    /// counters or edit state: those always start fresh here.
    pub(crate) fn from_parts(p: Parts) -> Self {
        Self {
            width: p.width,
            height: p.height,
            palette: p.palette,
            palette_history: p.palette_history,
            layers: p.layers,
            layers_history: p.layers_history,
            active_layer: p.active_layer,
            next_layer_id: p.next_layer_id,
            palette_version: 0,
            layers_version: 0,
            revision: 0,
            stroke: None,
            selection: None,
            selection_version: 0,
            transform: None,
        }
    }

    /// A new document with one empty layer and the given starting colors.
    /// The starting colors aren't recorded in history, since there's nothing
    /// before them to undo back to.
    pub fn new(width: u32, height: u32, colors: &[Rgb]) -> Result<Self, Error> {
        if width == 0 || height == 0 || width > MAX_DIMENSION || height > MAX_DIMENSION {
            return Err(Error::InvalidSize { width, height });
        }
        // Index 0 is reserved, so at most MAX_SLOTS - 1 = 255 colors fit.
        if colors.len() >= MAX_SLOTS {
            return Err(Error::PaletteFull {
                listed: MAX_SLOTS - 1,
            });
        }
        let mut palette = Palette::default();
        for &color in colors {
            palette
                .push(Slot::new(color, true))
                .expect("room for every color was checked above");
        }
        let first = LayerId(1);
        Ok(Self {
            width,
            height,
            palette,
            palette_history: History::default(),
            layers: vec![Layer::new(first, "Layer 1".into(), width, height)],
            layers_history: History::default(),
            active_layer: first,
            next_layer_id: 2,
            palette_version: 0,
            layers_version: 0,
            revision: 0,
            stroke: None,
            selection: None,
            selection_version: 0,
            transform: None,
        })
    }

    /// `new`, with a background: a layer named "Background" at the bottom,
    /// every pixel palette index `background` (1-based, as everywhere: one
    /// of `colors`; 0, transparent, leaves it empty, a layer ready to paint
    /// a background on: owner, 2026-12-30), under the empty "Layer 1",
    /// which is selected. Part of the starting state, like the colors: not
    /// in history. Refused for an index past `colors` (`NoSuchColor`).
    pub fn with_background(
        width: u32,
        height: u32,
        colors: &[Rgb],
        background: u8,
    ) -> Result<Self, Error> {
        let mut doc = Self::new(width, height, colors)?;
        if background as usize > colors.len() {
            return Err(Error::NoSuchColor(background));
        }
        let id = LayerId(doc.next_layer_id);
        doc.next_layer_id += 1;
        let raster = Raster::filled(width, height, background);
        let layer = Layer::restore(
            id,
            "Background".into(),
            true,
            Lock::None,
            raster,
            History::default(),
        );
        doc.layers.insert(0, layer);
        Ok(doc)
    }

    // ----- reading ---------------------------------------------------------

    pub fn width(&self) -> u32 {
        self.width
    }

    pub fn height(&self) -> u32 {
        self.height
    }

    pub fn palette(&self) -> &Palette {
        &self.palette
    }

    /// All layers, bottom first.
    pub fn layers(&self) -> &[Layer] {
        &self.layers
    }

    pub fn layer(&self, id: LayerId) -> Option<&Layer> {
        self.layers.iter().find(|l| l.id() == id)
    }

    /// The layer that drawing goes to.
    pub fn active_layer(&self) -> LayerId {
        self.active_layer
    }

    /// Whether an edit is in progress: a stroke, a fill or other pixel
    /// edit between `begin_edit` and `end_edit`, or a transform (which is
    /// one edit of its layer until committed or cancelled).
    pub fn is_editing(&self) -> bool {
        self.active().is_editing()
    }

    /// (undo entries, redo entries) for any chain, as stored. `None` if the
    /// chain is a layer that doesn't exist. (What can be undone right now
    /// is `available_steps`.)
    pub fn history_lens(&self, chain: Chain) -> Option<(usize, usize)> {
        match chain {
            Chain::Layer(id) => Some(self.layer(id)?.history().lens()),
            Chain::Palette => Some(self.palette_history.lens()),
            Chain::Layers => Some(self.layers_history.lens()),
        }
    }

    /// How many steps undo and redo can take right now, on `chain`: none if
    /// its next step would be refused (a hidden layer's, a locked one's:
    /// `step_refusal`) or it's a layer that doesn't exist.
    ///
    /// On an alpha-locked layer, at most 1 each way: whether the next step
    /// is allowed. Each step there is allowed or not by what it changes
    /// (whether it keeps the paint), and only the next one can be checked
    /// against the layer as it is: the ones past it were made from states
    /// the layer isn't in now. (So the count doesn't promise more steps
    /// than undo will take; nothing needs more than "is there one".)
    pub fn available_steps(&self, chain: Chain) -> (usize, usize) {
        let (undo, redo) = self.history_lens(chain).unwrap_or((0, 0));
        let alpha_locked = match chain {
            Chain::Layer(id) => self
                .index_of(id)
                .is_ok_and(|i| self.lock_at(i) == Lock::Alpha),
            _ => false,
        };
        let count = |len: usize, undo| match self.step_refusal(chain, undo) {
            Some(_) => 0,
            None if alpha_locked => len.min(1),
            None => len,
        };
        (count(undo, true), count(redo, false))
    }

    /// Why `chain`'s next undo (or, with `undo` false, redo) is refused, if
    /// it is: on a layer's own history, when that layer is
    /// hidden or fully locked, or alpha-locked and the step would add or
    /// remove paint. Structural layer operations (the layers chain) and the
    /// palette are never refused: they act on rows and swatches the user
    /// can see, and aren't the layer's pixels. (A palette change can still
    /// recolor a locked layer's pixels, or replace a color with
    /// transparency: the palette is the whole document's.)
    fn step_refusal(&self, chain: Chain, undo: bool) -> Option<Error> {
        let Chain::Layer(id) = chain else {
            return None;
        };
        let i = self.index_of(id).ok()?;
        let layer = &self.layers[i];
        let action = if undo {
            LayerAction::Undo
        } else {
            LayerAction::Redo
        };
        // (A group's own history is always empty: nothing to refuse.)
        if !self.shown_at(i) {
            return Some(Error::LayerHidden(action));
        }
        match self.lock_at(i) {
            Lock::None => None,
            Lock::Full => Some(Error::LayerLocked(action, Lock::Full)),
            Lock::Alpha if layer.next_step_keeps_paint(undo, &self.palette.paint_mask()) => None,
            Lock::Alpha => Some(Error::LayerLocked(action, Lock::Alpha)),
        }
    }

    // ----- undo / redo -----------------------------------------------------

    /// Undo the latest entry in `chain`. Returns whether anything was
    /// undone (false when there's nothing to undo). Refused while an edit is
    /// open, and on a hidden or locked layer's chain (`step_refusal`);
    /// `NoSuchLayer` for a layer that doesn't exist. (The refusals' messages
    /// say "selected layer": the app only undoes the selected layer's chain.
    /// A host undoing others would want them reworded.)
    pub fn undo(&mut self, chain: Chain) -> Result<bool, Error> {
        self.step(chain, true)
    }

    /// Redo the latest undone entry in `chain` (see `undo`).
    pub fn redo(&mut self, chain: Chain) -> Result<bool, Error> {
        self.step(chain, false)
    }

    fn step(&mut self, chain: Chain, undo: bool) -> Result<bool, Error> {
        self.ensure_idle()?;
        if let Some(refusal) = self.step_refusal(chain, undo) {
            return Err(refusal);
        }
        let changed = match chain {
            Chain::Layer(id) => {
                // Look the index up first: `self.layers[...]` borrows `self`
                // mutably, so we can't also read `self` inside the brackets.
                let index = self.index_of(id)?;
                let layer = &mut self.layers[index];
                let changed = if undo { layer.undo() } else { layer.redo() };
                if changed {
                    // A transform's step brings its selection along.
                    if let Some(selection) = layer.stepped_selection(undo) {
                        self.set_selection(selection);
                    }
                    self.touched();
                }
                changed
            }
            Chain::Palette => {
                let (h, p) = (&mut self.palette_history, &mut self.palette);
                let changed = if undo { h.undo(p) } else { h.redo(p) };
                if changed {
                    self.palette_changed();
                }
                changed
            }
            Chain::Layers => {
                let hint = self.active_index();
                let before: Vec<LayerId> = self.layers.iter().map(Layer::id).collect();
                let (h, l) = (&mut self.layers_history, &mut self.layers);
                let changed = if undo { h.undo(l) } else { h.redo(l) };
                if changed {
                    self.layers_changed();
                }
                // If the active layer went, and the step brought layers back,
                // select the topmost of them: undoing a split selects the
                // layer that was split, and redoing it, its top piece (as the
                // split itself did); undoing a colorize apply or cancel, its
                // hints layer (the top working layer). Otherwise the usual
                // fallback. (Only a batch both removes and brings back.)
                if self.layer(self.active_layer).is_none()
                    && let Some(back) = self.layers.iter().rev().find(|l| !before.contains(&l.id()))
                {
                    self.active_layer = back.id();
                }
                self.repair_active_layer(hint);
                changed
            }
        };
        Ok(changed)
    }

    // ----- selection -------------------------------------------------------

    /// Make `id` the active layer: the one drawing goes to.
    pub fn select_layer(&mut self, id: LayerId) -> Result<(), Error> {
        self.ensure_idle()?;
        self.index_of(id)?;
        if self.active_layer != id {
            self.active_layer = id;
            self.touched(); // the active layer is saved with the document
        }
        Ok(())
    }

    /// Show or hide a layer. View state only, not recorded in history.
    ///
    /// The layer being drawn on can't be hidden mid-stroke (hidden layers
    /// can't be drawn on: `begin_edit`); other layers can, any time.
    pub fn set_layer_visible(&mut self, id: LayerId, visible: bool) -> Result<(), Error> {
        let i = self.index_of(id)?;
        if !visible && self.holds_active(id) {
            self.ensure_idle()?;
        }
        if self.layers[i].visible() != visible {
            self.layers[i].set_visible(visible);
            self.layers_changed();
        }
        Ok(())
    }

    /// Lock or unlock a layer (`Lock`). View state like visibility: not
    /// recorded in history, so undo never unlocks anything.
    ///
    /// The layer being drawn on can't change lock mid-stroke (the stroke
    /// was begun under the old one); other layers can, any time.
    pub fn set_layer_lock(&mut self, id: LayerId, lock: Lock) -> Result<(), Error> {
        let i = self.index_of(id)?;
        if self.holds_active(id) {
            self.ensure_idle()?;
        }
        if self.layers[i].lock() != lock {
            self.layers[i].set_lock(lock);
            self.layers_changed();
        }
        Ok(())
    }

    /// Whether `id` is the active layer or the group it's in: what can't
    /// be hidden or change lock mid-stroke.
    fn holds_active(&self, id: LayerId) -> bool {
        id == self.active_layer || self.active().parent() == Some(id)
    }

    /// Make a layer a reference layer or not (owner, 2026-12-29): lineart
    /// that a fill seeing "reference" layers finds its area in, wherever it
    /// paints. Like a lock, it's how the user works with the layer: saved,
    /// not history. Any time, even mid-edit (a fill reads it as it starts).
    /// Not a group (`IsGroup`: it has no lines; mark the layers in it).
    pub fn set_layer_reference(&mut self, id: LayerId, reference: bool) -> Result<(), Error> {
        let i = self.index_of(id)?;
        if self.layers[i].is_group() {
            return Err(Error::IsGroup);
        }
        if self.layers[i].reference() != reference {
            self.layers[i].set_reference(reference);
            self.layers_changed();
        }
        Ok(())
    }

    // ----- pixel edits (active layer's chain) ------------------------------

    /// Start an edit (usually one stroke) on the active layer. Refused if
    /// that layer is hidden or fully locked (`Error::LayerHidden`,
    /// `Error::LayerLocked`). Every pixel edit, brush strokes included,
    /// starts here, so the rule holds for all of them. (On an alpha-locked
    /// layer an edit can only recolor: the layer itself sees to that, told
    /// by the palette which pixels show paint. The palette can't change
    /// until the edit ends, so that holds for the whole edit.)
    pub fn begin_edit(&mut self) -> Result<(), Error> {
        self.ensure_editable(LayerAction::Draw)?;
        let paint = self.palette.paint_mask();
        // The lock as it applies: a group's alpha lock holds its layers too.
        let lock = self.lock_at(self.active_index());
        self.active_mut().begin_edit(lock, paint)?;
        Ok(())
    }

    /// Set one pixel to palette index `color` (0 erases).
    ///
    /// Not during a brush stroke: a stroke's pixels must come only from its
    /// samples, so that a recorded stroke replays to exactly the same edit.
    /// Erasing is refused on an alpha-locked layer, as an erasing stroke is.
    pub fn set_pixel(&mut self, x: i32, y: i32, color: u8) -> Result<(), Error> {
        self.check_plain_edit()?;
        self.check_pixel_color(color)?;
        self.check_erase(color)?;
        self.active_mut().set_pixel(x, y, color)
    }

    /// Draw a one-pixel line, both endpoints included. Not during a brush
    /// stroke (see `set_pixel`); erasing is refused on an alpha-locked layer.
    pub fn draw_line(&mut self, from: (i32, i32), to: (i32, i32), color: u8) -> Result<(), Error> {
        self.check_plain_edit()?;
        self.check_pixel_color(color)?;
        self.check_erase(color)?;
        self.active_mut().draw_line(from, to, color)
    }

    /// Bucket fill: paint the region around pixel (x, y) with palette index
    /// `color` (0 erases): every pixel reachable from it by steps up, down,
    /// left or right through the same color, or every pixel of that color
    /// anywhere, as `options` say, seeing the active layer or everything
    /// visible. See `flood` for the rules.
    ///
    /// Inside an edit, like `set_pixel` (so a host can open it on pen-down
    /// and cancel it if the touch turns out to be a pinch). Not during a
    /// brush stroke; erasing is refused on an alpha-locked layer, and on
    /// one the region's empty pixels stay empty (only paint is recolored).
    /// A point off the canvas fills nothing.
    pub fn fill(&mut self, x: i32, y: i32, color: u8, options: FillOptions) -> Result<(), Error> {
        self.check_plain_edit()?;
        self.check_pixel_color(color)?;
        // Bad options are refused whatever the state or the tap (even one
        // off the canvas, which otherwise does nothing).
        if options.close_gaps > MAX_FILL_GAP {
            return Err(Error::InvalidGapSize(options.close_gaps));
        }
        // Seeing reference layers needs one to see: with none, every pixel
        // would look empty, and the fill would cover the whole canvas. (A
        // check of the document, not the options, but refused just as
        // early, so a tap off the canvas says why too.)
        if options.source == FillSource::Reference
            && !(0..self.layers.len()).any(|i| self.layers[i].reference() && self.shown_at(i))
        {
            return Err(Error::NoReferenceLayers);
        }
        self.check_erase(color)?;
        if !self.active().is_editing() {
            return Err(Error::NoEditInProgress);
        }
        let (Ok(x), Ok(y)) = (u32::try_from(x), u32::try_from(y)) else {
            return Ok(());
        };
        if x >= self.width || y >= self.height {
            return Ok(());
        }
        let resolve = self.palette.resolve_table();
        let active = self.active_index();
        let looked = looked_at(&self.layers, &self.layers_shown(), active, options.source);
        flood(
            &mut self.layers,
            &looked,
            active,
            &resolve,
            (x, y),
            color,
            options,
        )
    }

    /// A pixel write that shows nothing is erasing: refuse it where
    /// erasing is refused (`ensure_editable`). Strokes are checked once, at
    /// `begin_stroke`; single pixels and lines only learn their color here,
    /// inside an edit that `begin_edit` allowed as drawing. (The layer's
    /// alpha mask would skip the write anyway; this makes it an error the
    /// caller hears about, rather than a silent no-op.)
    fn check_erase(&self, color: u8) -> Result<(), Error> {
        if self.erases(color) {
            self.ensure_editable(LayerAction::Erase)?;
        }
        Ok(())
    }

    /// Whether painting with `color` erases: it shows nothing, being
    /// transparency itself or a color replaced by it (`Palette::resolve`).
    /// (Painting with a replaced color is possible through the engine, for
    /// replaying old strokes; the app's pickers don't offer one.)
    fn erases(&self, color: u8) -> bool {
        self.palette.resolve(color) == TRANSPARENT
    }

    /// Pixel edits by hand (`set_pixel`, `draw_line`, `fill`) and
    /// `end_edit` can't happen inside a brush stroke (its pixels come only
    /// from its samples) or a transform (whose edit is the transform's:
    /// `commit_transform` ends it).
    fn check_plain_edit(&self) -> Result<(), Error> {
        if self.transform.is_some() {
            return Err(Error::TransformInProgress);
        }
        match self.stroke {
            Some(_) => Err(Error::StrokeInProgress),
            None => Ok(()),
        }
    }

    /// Finish the edit, recording it in the active layer's history.
    /// Returns whether any pixel changed.
    ///
    /// An edit that changed nothing (e.g. tapping a pixel already that color,
    /// or erasing empty space) is treated like a cancelled one: no history
    /// entry, so nothing for undo to step back through. (Owner decision,
    /// 2026-12-24.)
    ///
    /// During a brush stroke, use `end_stroke` instead: ending the edit here
    /// would drop the stroke's unpainted last segment, so it's an error.
    pub fn end_edit(&mut self) -> Result<bool, Error> {
        self.check_plain_edit()?;
        let changed = self.active_mut().end_edit()?;
        if changed {
            self.touched();
        }
        Ok(changed)
    }

    /// Abandon the edit: restore every pixel it changed and record nothing,
    /// so it leaves no trace at all.
    ///
    /// During a brush stroke, this abandons the stroke too (the same as
    /// `cancel_stroke`); during a transform, the transform (the same as
    /// `cancel_transform`).
    pub fn cancel_edit(&mut self) -> Result<(), Error> {
        self.stroke = None;
        self.transform = None;
        self.active_mut().cancel_edit()?;
        Ok(())
    }

    // ----- brush strokes (active layer's chain) -----------------------------
    //
    // A stroke is an edit (one undo step) whose pixels come from the brush
    // engine: `begin_stroke`, then `add_samples` as pen input arrives (in any
    // batch sizes), then `end_stroke` (or `cancel_stroke`).

    /// Start a brush stroke on the active layer, painting palette index
    /// `color` (0 erases). The brush is copied: changing it mid-stroke has
    /// no effect on this stroke. `seed` picks the stroke's rotation jitter
    /// and scatter, if the brush has any: the same seed repeats them
    /// exactly (a host gives each drawn stroke its own, and previews a
    /// fixed one so they hold still).
    pub fn begin_stroke(&mut self, brush: &Brush, color: u8, seed: u32) -> Result<(), Error> {
        brush.validate()?;
        self.check_pixel_color(color)?;
        // Checked here too (`begin_edit` checks it as well), to name the
        // refused action as the user would: erasing or drawing. (And only
        // here is erasing known to be erasing, which an alpha lock refuses.)
        let action = if self.erases(color) {
            LayerAction::Erase
        } else {
            LayerAction::Draw
        };
        self.ensure_editable(action)?;
        // Build the stroke before opening the edit, so nothing about the
        // document has changed if building it were ever to fail.
        let mut stroke = Box::new(Stroke::new(brush.clone()));
        stroke.color = color;
        stroke.seed = seed;
        self.begin_edit()?;
        self.stroke = Some(stroke);
        Ok(())
    }

    /// Feed pen samples to the stroke in progress, painting what they settle.
    pub fn add_samples(&mut self, samples: &[Sample]) -> Result<(), Error> {
        let canvas = self.canvas();
        let index = self.active_index();
        // `self.stroke` and `self.layers` are separate fields, so both can be
        // borrowed mutably at once.
        let stroke = self
            .stroke
            .as_deref_mut()
            .ok_or(Error::NoStrokeInProgress)?;
        let mut target = LayerTarget {
            layer: &mut self.layers[index],
        };
        stroke.add(samples, canvas, &mut target)
    }

    /// Finish the stroke: paint the rest of its path and record it as one
    /// undo step. Returns whether any pixel changed.
    pub fn end_stroke(&mut self) -> Result<bool, Error> {
        let canvas = self.canvas();
        let index = self.active_index();
        let stroke = self
            .stroke
            .as_deref_mut()
            .ok_or(Error::NoStrokeInProgress)?;
        let mut target = LayerTarget {
            layer: &mut self.layers[index],
        };
        stroke.finish(canvas, &mut target)?;
        // Only once the stroke is fully painted: drop it and end its edit.
        // (Had painting failed, the stroke would still be there to cancel.)
        self.stroke = None;
        self.end_edit()
    }

    /// Abandon the stroke: its pixels are restored, nothing is recorded.
    pub fn cancel_stroke(&mut self) -> Result<(), Error> {
        if self.stroke.is_none() {
            return Err(Error::NoStrokeInProgress);
        }
        self.cancel_edit()
    }

    fn canvas(&self) -> Canvas {
        Canvas {
            width: self.width as i32,
            height: self.height as i32,
        }
    }

    // ----- palette (palette chain) -----------------------------------------

    /// Add a color and return its palette index.
    pub fn add_color(&mut self, color: Rgb) -> Result<u8, Error> {
        self.ensure_idle()?;
        // Create the slot unlisted, then list it through history. Undoing the
        // add then unlists it again, and the slot itself is never destroyed.
        // (So slots can run out even with few colors listed, until reclaiming
        // removed slots exists. See "Culling" in docs/architecture.md.)
        let index =
            self.palette
                .push(Slot::new(color, false))
                .ok_or_else(|| Error::PaletteFull {
                    listed: self.palette.listed().count(),
                })?;
        self.change_slot(index, Slot::new(color, true));
        Ok(index)
    }

    /// Change a listed color. Every pixel using it changes with it.
    pub fn set_color(&mut self, index: u8, color: Rgb) -> Result<(), Error> {
        self.ensure_idle()?;
        self.listed_slot(index)?;
        self.change_slot(index, Slot::new(color, true));
        Ok(())
    }

    /// Remove a color from the palette. Pixels that use it keep it (see the
    /// module docs). To change those pixels too, use
    /// `remove_color_replacing`; `color_in_use` says whether any would.
    pub fn remove_color(&mut self, index: u8) -> Result<(), Error> {
        self.ensure_idle()?;
        let slot = self.listed_slot(index)?;
        self.change_slot(index, Slot::new(slot.color, false));
        Ok(())
    }

    /// Remove a color and show `replacement` wherever it was used: another
    /// listed color, or `TRANSPARENT` to erase it. Recorded as one palette
    /// change, so one undo restores the color *and* its pixels. (The pixels
    /// keep their index; the removed slot just points at the replacement.
    /// See `Palette::resolve`.) Later edits to the replacement's color show
    /// on these pixels too, since they're now that color.
    ///
    /// `NoSuchColor` if either index isn't a listed color, or they're the same.
    pub fn remove_color_replacing(&mut self, index: u8, replacement: u8) -> Result<(), Error> {
        self.ensure_idle()?;
        let slot = self.listed_slot(index)?;
        if replacement != TRANSPARENT {
            if replacement == index {
                return Err(Error::NoSuchColor(replacement));
            }
            self.listed_slot(replacement)?;
        }
        self.change_slot(
            index,
            Slot {
                replaced_by: Some(replacement),
                ..Slot::new(slot.color, false)
            },
        );
        Ok(())
    }

    /// Whether any pixel on any layer (hidden ones included) shows the color
    /// at `index`, directly or through a replaced color that points at it.
    /// Undo history isn't searched: it's only the drawing as it is now.
    ///
    /// Scans every painted tile, so it costs about as much as a thumbnail.
    /// Meant for occasional questions like "may I remove this quietly?".
    pub fn color_in_use(&self, index: u8) -> bool {
        if index == TRANSPARENT {
            return false;
        }
        let resolve = self.palette.resolve_table();
        self.layers.iter().any(|layer| {
            let raster = layer.raster();
            (0..raster.tile_count())
                .filter_map(|t| raster.tile(t))
                .any(|pixels| pixels.iter().any(|&p| resolve[p as usize] == index))
        })
    }

    /// The color showing at canvas pixel (x, y), as a palette index: the
    /// topmost visible layer's paint there, with replacements followed, or
    /// `TRANSPARENT` if there's none or the point is off the canvas. What an
    /// eyedropper picks.
    pub fn color_at(&self, x: i32, y: i32) -> u8 {
        if x < 0 || y < 0 || x >= self.width as i32 || y >= self.height as i32 {
            return TRANSPARENT;
        }
        self.shown_layers()
            .rev() // topmost first
            .map(|l| self.palette.resolve(l.raster().get(x as u32, y as u32)))
            .find(|&index| index != TRANSPARENT)
            .unwrap_or(TRANSPARENT)
    }

    fn change_slot(&mut self, index: u8, slot: Slot) {
        // A no-op change would only clutter history.
        if self.palette.slot(index) != Some(&slot) {
            self.palette_history
                .perform(PaletteEdit::one(index, slot), &mut self.palette);
            self.palette_changed();
        }
    }

    /// Swap the palette for `colors` (owner, 2026-12-29/31): they become the
    /// palette, in their order, and each color listed now shows as one of
    /// them from then on. `mapping` says which: for every listed color
    /// (its palette index), a position in `colors`, or `None` for
    /// transparent (its pixels erased). `palette_swap::suggest_mapping`
    /// suggests one.
    ///
    /// One palette undo step, and no layer is touched: pixels keep their
    /// indices, and the slots they use show the new colors. One undo brings
    /// every old color back, pixels and all.
    ///
    /// Which slot each new color takes, so the palette (listed in slot
    /// order) shows them in `colors`' order:
    /// - **an old slot, recolored in place**, where one maps to it, or a
    ///   spare one already holding it (unlisted, standing in for nothing:
    ///   what an undone swap leaves behind, so trying a swap again after
    ///   undoing it takes no more room): the lowest such slot after the
    ///   one the color before took. This is tried from the first color on,
    ///   until a color has none;
    /// - **a new slot**, added at the end, for that color and every one
    ///   after it (new slots come after every old one, so once one is
    ///   needed the rest must be new too, to keep the order).
    ///
    /// Every other old color is removed and *replaced* by the slot of the
    /// color it becomes (as `remove_color_replacing` does), or by
    /// transparency. So swapping between palettes of a size "in order"
    /// takes no new slots at all, and matching by look usually few. Slots
    /// aren't reclaimed yet (see "Culling" in docs/architecture.md), so
    /// new slots run out eventually: `SwapNeedsSlots` if there aren't
    /// enough, checked before anything changes.
    ///
    /// Only listed colors are mapped: a removed color with no replacement
    /// (one a pen still holds, or brought back into the pixels by a layer
    /// undo) keeps its own color.
    ///
    /// `InvalidSwap` if `colors` isn't 1 to 255 colors, or `mapping` doesn't
    /// name each listed color once (and nothing else), or names a position
    /// past the end of `colors`.
    pub fn swap_palette(
        &mut self,
        colors: &[Rgb],
        mapping: &[(u8, Option<usize>)],
    ) -> Result<(), Error> {
        self.ensure_idle()?;
        let invalid = |why: String| Err(Error::InvalidSwap(why));
        if colors.is_empty() || colors.len() >= MAX_SLOTS {
            return invalid("a palette has 1 to 255 colors".into());
        }
        // The mapping: each listed color once, nothing else. (A mapping
        // made for the palette as it was, before a color was added or
        // removed, fails here rather than mapping the wrong colors.)
        let mut mapped = [false; MAX_SLOTS];
        for &(old, target) in mapping {
            if !self.palette.slot(old).is_some_and(|s| s.listed) {
                return invalid(format!("color {old} isn't in the palette"));
            }
            if std::mem::replace(&mut mapped[usize::from(old)], true) {
                return invalid(format!("color {old} is mapped twice"));
            }
            if target.is_some_and(|j| j >= colors.len()) {
                return invalid(format!("no such color in a palette of {}", colors.len()));
            }
        }
        let listed = self.palette.listed().count();
        if mapping.len() != listed {
            return invalid(format!("{listed} colors to map, {} given", mapping.len()));
        }

        // Which existing slot each new color can take (see above):
        // `slot_of[j]`, for as many colors from the first as can.
        let mut slot_of: Vec<u8> = Vec::with_capacity(colors.len());
        let mut reused = [false; MAX_SLOTS];
        for (j, &color) in colors.iter().enumerate() {
            let after = slot_of.last().copied().unwrap_or(TRANSPARENT);
            let old = mapping
                .iter()
                .filter(|&&(old, target)| target == Some(j) && old > after)
                .map(|&(old, _)| old)
                .min();
            // A spare slot holding exactly this color: listing it again
            // changes no pixel (any using it already show the color).
            let spare = (usize::from(after) + 1..self.palette.len())
                .map(|i| i as u8) // (below MAX_SLOTS: fits)
                .find(|&i| {
                    self.palette
                        .slot(i)
                        .is_some_and(|s| !s.listed && s.replaced_by.is_none() && s.color == color)
                });
            let Some(slot) = old.into_iter().chain(spare).min() else {
                break;
            };
            slot_of.push(slot);
            reused[usize::from(slot)] = true;
        }
        // The rest take new slots: is there room? (Checked before any slot
        // is added, so a refused swap leaves the palette as it was.)
        let needed = colors.len() - slot_of.len();
        let free = MAX_SLOTS - self.palette.len();
        if needed > free {
            return Err(Error::SwapNeedsSlots { needed, free });
        }
        // The new slots, unlisted for now: listing them is part of the
        // history step below (as `add_color` does), so undo unlists them.
        // (Their indices fit a u8: the room check above.)
        for &color in &colors[slot_of.len()..] {
            slot_of.push(self.palette.len() as u8);
            self.palette.push(Slot::new(color, false));
        }

        // The step: each new color listed in its slot (an old slot
        // recolored, or a new one listed), and each other old color
        // replaced by what it becomes.
        let mut changes: Vec<SlotChange> = colors
            .iter()
            .zip(&slot_of)
            .map(|(&color, &index)| SlotChange {
                index,
                slot: Slot::new(color, true),
            })
            .collect();
        for &(old, target) in mapping {
            if reused[usize::from(old)] {
                continue; // recolored above
            }
            let color = self.palette.color(old).unwrap_or(Rgb::new(0, 0, 0));
            changes.push(SlotChange {
                index: old,
                slot: Slot {
                    replaced_by: Some(target.map_or(TRANSPARENT, |j| slot_of[j])),
                    ..Slot::new(color, false)
                },
            });
        }
        // An old slot already holding its new color needs no change (and
        // swapping in the very same palette, in order, is no step at all).
        changes.retain(|c| self.palette.slot(c.index) != Some(&c.slot));
        // Distinct slots: each new color has its own, and each old one is
        // either one of those or replaced once.
        if let Some(edit) = PaletteEdit::new(changes) {
            self.palette_history.perform(edit, &mut self.palette);
            self.palette_changed();
        }
        Ok(())
    }

    fn listed_slot(&self, index: u8) -> Result<Slot, Error> {
        match self.palette.slot(index) {
            Some(slot) if slot.listed => Ok(*slot),
            _ => Err(Error::NoSuchColor(index)),
        }
    }

    // ----- selection (not history, not saved) -------------------------------
    //
    // Which pixels are selected: a transform moves the active layer's pixels
    // inside it. Changing it waits for an edit to finish, as most things do
    // (a transform's selection moves along when it's committed).

    /// What's selected, or `None` for nothing.
    pub fn selection(&self) -> Option<&Selection> {
        self.selection.as_ref()
    }

    /// Bumped whenever the selection changes (wrapping): a renderer redraws
    /// its outline when this differs from what it last drew.
    pub fn selection_version(&self) -> u32 {
        self.selection_version
    }

    /// Select a rectangle, `from` and `to` its opposite corners (pixel
    /// edges, so (0, 0) to (2, 2) is four pixels), combined with what's
    /// selected by `mode`. Clipped to the canvas.
    pub fn select_rect(
        &mut self,
        from: (i64, i64),
        to: (i64, i64),
        mode: SelectMode,
    ) -> Result<(), Error> {
        self.ensure_idle()?;
        let shape = Selection::rect(self.width, self.height, from, to);
        self.combine_selection(shape, mode);
        Ok(())
    }

    /// Select the pixels whose centers are inside a polygon (a lasso's
    /// path, in canvas pixels, closed back to its start; see
    /// `Selection::polygon`), combined with what's selected by `mode`.
    pub fn select_polygon(&mut self, points: &[(f64, f64)], mode: SelectMode) -> Result<(), Error> {
        self.ensure_idle()?;
        let shape = Selection::polygon(self.width, self.height, points);
        self.combine_selection(shape, mode);
        Ok(())
    }

    /// Select the whole canvas.
    pub fn select_all(&mut self) -> Result<(), Error> {
        self.ensure_idle()?;
        self.set_selection(Some(Selection::all(self.width, self.height)));
        Ok(())
    }

    /// Select nothing.
    pub fn select_none(&mut self) -> Result<(), Error> {
        self.ensure_idle()?;
        self.set_selection(None);
        Ok(())
    }

    /// Select what isn't, unselect what is. (Nothing selected: everything.)
    pub fn invert_selection(&mut self) -> Result<(), Error> {
        self.ensure_idle()?;
        let mut inverted = self
            .selection
            .take()
            .unwrap_or_else(|| Selection::empty(self.width, self.height));
        inverted.invert();
        self.set_selection(Some(inverted));
        Ok(())
    }

    fn combine_selection(&mut self, shape: Selection, mode: SelectMode) {
        let mut selection = self
            .selection
            .take()
            .unwrap_or_else(|| Selection::empty(self.width, self.height));
        selection.combine(&shape, mode);
        self.set_selection(Some(selection));
    }

    /// The one place the selection changes: an empty one is stored as
    /// `None`, and the version is bumped if it really changed (a renderer
    /// re-uploads the whole mask when it does).
    fn set_selection(&mut self, selection: Option<Selection>) {
        let selection = selection.filter(|s| !s.is_empty());
        if selection != self.selection {
            self.selection = selection;
            self.selection_version = self.selection_version.wrapping_add(1);
        }
    }

    // ----- transforms (active layer's chain) --------------------------------
    //
    // `begin_transform` lifts the selected pixels of the active layer (all of
    // them with nothing selected), `set_transform` places them by a map as
    // often as the user moves them, and `commit_transform` keeps the result
    // as one step on the layer's chain (or `cancel_transform` puts it all
    // back). See `crate::transform`.

    /// Whether a transform is in progress.
    pub fn is_transforming(&self) -> bool {
        self.transform.is_some()
    }

    /// Start a transform of the active layer: lift the selected pixels
    /// (with nothing selected, the whole layer) to move them. Returns the
    /// rectangle they were lifted from (the selection's bounds, or the
    /// layer's painted pixels'), which the host draws its handles around.
    ///
    /// Refused on a group, a hidden layer, or a locked one, fully or alpha
    /// (owner, 2026-12-30: lifting erases what it lifts); and with nothing
    /// selected on an empty layer (`NothingToTransform`). With a selection
    /// over empty pixels it goes ahead: the selection itself moves.
    pub fn begin_transform(&mut self) -> Result<Rect, Error> {
        self.ensure_idle()?;
        self.ensure_editable(LayerAction::Transform)?;
        let rect = match &self.selection {
            Some(selection) => {
                let (x, y, width, height) = selection.bounds().expect("never empty");
                Rect {
                    x,
                    y,
                    width,
                    height,
                }
            }
            None => content_bounds(self.active()).ok_or(Error::NothingToTransform)?,
        };
        let paint = self.palette.paint_mask();
        let selection = self.selection.clone();
        let layer = self.active_mut();
        // No lock applies (refused above), so the edit writes freely.
        layer.begin_edit(Lock::None, paint)?;
        self.transform = Some(Box::new(Floating::lift(layer, rect, selection)));
        Ok(rect)
    }

    /// Place the lifted pixels mapped by `matrix` (canvas pixels to canvas
    /// pixels: the identity leaves them where they were). Replaces the last
    /// placement, so it can be called on every move. Refused for a map
    /// that isn't finite or squashes the pixels flat (`InvalidTransform`).
    pub fn set_transform(&mut self, matrix: Affine) -> Result<(), Error> {
        if matrix.inverse().is_none() {
            return Err(Error::InvalidTransform);
        }
        let i = self.active_index();
        let floating = self.transform.as_mut().ok_or(Error::NoTransform)?;
        floating.place(&mut self.layers[i], matrix);
        Ok(())
    }

    /// The transform's current map (`None` without one).
    pub fn transform_matrix(&self) -> Option<Affine> {
        self.transform.as_ref().map(|t| t.matrix)
    }

    /// Keep the transform: one step on the layer's chain (none if nothing
    /// changed, as for any edit). The selection moves with the pixels, and
    /// undoing the step moves it back (owner, 2026-12-30; redo, forward
    /// again). Returns whether any pixel changed.
    pub fn commit_transform(&mut self) -> Result<bool, Error> {
        let floating = self.transform.take().ok_or(Error::NoTransform)?;
        let changed = self.active_mut().end_edit()?;
        if changed {
            self.touched();
        }
        if floating.selection_moves() {
            let before = floating.selection().cloned();
            self.set_selection(floating.moved_selection());
            if changed {
                let after = self.selection.clone();
                self.active_mut()
                    .set_newest_selection(SelectionSides { before, after });
            }
        }
        Ok(changed)
    }

    /// Abandon the transform: every pixel goes back, nothing is recorded,
    /// the selection stays as it was.
    pub fn cancel_transform(&mut self) -> Result<(), Error> {
        self.transform.take().ok_or(Error::NoTransform)?;
        self.active_mut().cancel_edit()
    }

    // ----- layer structure (layers chain) ----------------------------------

    /// Add an empty layer just above the active one and make it active,
    /// named "Layer N" (`next_layer_name`). With a layer in a group
    /// selected, it goes in that group too; with a group selected, it goes
    /// in at the group's top.
    pub fn add_layer(&mut self) -> Result<LayerId, Error> {
        self.ensure_idle()?;
        if self.layers.len() >= MAX_LAYERS {
            return Err(Error::TooManyLayers);
        }
        let (first, next) = self.reserve_ids(1)?;
        let id = LayerId(first);
        let mut layer = Layer::new(id, self.next_layer_name(), self.width, self.height);
        let active = self.active_index();
        let selected = &self.layers[active];
        let index = if selected.is_group() {
            // Just below the group: its top layer.
            layer.set_parent(Some(selected.id()));
            active
        } else {
            layer.set_parent(selected.parent());
            active + 1
        };
        self.next_layer_id = next;
        self.perform_layer_op(LayerOp::Insert {
            index,
            layer: Box::new(layer),
        });
        self.active_layer = id;
        Ok(id)
    }

    /// Ids for `n` new layers: the first, and what `next_layer_id` becomes
    /// once they're made. `checked_add` returns None instead of wrapping
    /// around past u32::MAX, which would hand out ids that are already
    /// taken. (Unreachable by adding layers, but a file could start near
    /// the limit.)
    fn reserve_ids(&self, n: u32) -> Result<(u32, u32), Error> {
        let first = self.next_layer_id;
        let next = first.checked_add(n).ok_or(Error::LayerIdsExhausted)?;
        Ok((first, next))
    }

    /// "Layer N", one past the highest N of the layers named that way now
    /// (owner, 2026-12-30: numbers count layers, not ids, so a starting
    /// "Background" is a "layer 0" and the next added after "Layer 1" is
    /// "Layer 2"; groups take ids too, which used to skip numbers).
    fn next_layer_name(&self) -> String {
        let highest = self
            .layers
            .iter()
            .filter_map(|l| l.name().strip_prefix("Layer ")?.parse::<u32>().ok())
            .max()
            .unwrap_or(0);
        format!("Layer {}", highest.saturating_add(1))
    }

    /// Delete a layer, or a group with every layer in it. It can be
    /// restored, history and all, by undo. Refused if no layer of pixels
    /// would be left (`LastLayer`; colorize's working layers don't count,
    /// as they go when the session ends), and for colorize's working layers, or a
    /// group holding one (`WorkingLayer`).
    pub fn delete_layer(&mut self, id: LayerId) -> Result<(), Error> {
        self.ensure_idle()?;
        let index = self.index_of(id)?;
        let block = self.block(index);
        // Colorize's working layers come and go together (a session missing
        // one couldn't preview or apply, and couldn't restart either).
        if self.layers[block.clone()]
            .iter()
            .any(|l| l.role() != Role::None)
        {
            return Err(Error::WorkingLayer);
        }
        let left = (0..self.layers.len())
            .filter(|i| !block.contains(i) && self.is_lasting_pixels(*i))
            .count();
        if left == 0 {
            return Err(Error::LastLayer);
        }
        let hint = self.active_index();
        // Top down, so each position still holds when it's reached.
        let mut ops: Vec<LayerOp> = block.rev().map(|index| LayerOp::Remove { index }).collect();
        let op = if ops.len() == 1 {
            ops.remove(0)
        } else {
            LayerOp::Batch(ops)
        };
        self.perform_layer_op(op);
        self.repair_active_layer(hint);
        Ok(())
    }

    /// Move a layer, or a group with its layers, so that it ends up at
    /// position `to` (0 = bottom; for a group, where the group itself ends
    /// up, its layers just below), in group `parent` (None: in no group).
    /// One step on the layers chain. Refused if the result would break
    /// groups' rules: a group into a group (`GroupInGroup`), a layer into a
    /// group apart from the group's other layers, or `parent` not a group
    /// (`NotAGroup`); and for moving colorize's working layers in or out of
    /// a group (`WorkingLayer`). Out-of-range positions are refused
    /// (`InvalidPosition`).
    pub fn move_layer(
        &mut self,
        id: LayerId,
        to: usize,
        parent: Option<LayerId>,
    ) -> Result<(), Error> {
        self.ensure_idle()?;
        let from = self.index_of(id)?;
        let block = self.block(from);
        let size = block.clone().count();
        if to >= self.layers.len() || to + 1 < size {
            return Err(Error::InvalidPosition(to));
        }
        let moved = &self.layers[from];
        if let Some(p) = parent {
            if moved.is_group() {
                return Err(Error::GroupInGroup);
            }
            if !self.layer(p).is_some_and(Layer::is_group) {
                return Err(Error::NotAGroup);
            }
        }
        if moved.role() != Role::None && moved.parent() != parent {
            return Err(Error::WorkingLayer);
        }
        // The order after the move (ids, bottom first), and each entry's
        // group: checked against groups' rules before anything changes.
        let mut order: Vec<LayerId> = self.layers.iter().map(Layer::id).collect();
        let taken: Vec<LayerId> = order.drain(block.clone()).collect();
        let at = to + 1 - size;
        order.splice(at..at, taken);
        let shape: Vec<_> = order
            .iter()
            .map(|&x| {
                let l = self.layer(x).expect("an id from the list");
                (x, l.is_group(), if x == id { parent } else { l.parent() })
            })
            .collect();
        check_groups(&shape).map_err(|_| Error::InvalidPosition(to))?;
        // The moves that make that order: each entry of the block on its
        // own (history stores single moves), from the end it's moving
        // toward, so the rest of the block stays where it was until its
        // turn. Then the layer's new group, if that changed.
        let (bottom, mut ops) = (*block.start(), Vec::new());
        let one = |k: usize| LayerOp::Move {
            from: bottom + k,
            to: at + k,
        };
        if at < bottom {
            ops.extend((0..size).map(one));
        } else if at > bottom {
            ops.extend((0..size).rev().map(one));
        }
        if moved.parent() != parent {
            ops.push(LayerOp::SetParent { index: to, parent });
        }
        match ops.len() {
            0 => {}
            1 => self.perform_layer_op(ops.remove(0)),
            _ => self.perform_layer_op(LayerOp::Batch(ops)),
        }
        Ok(())
    }

    /// Put a layer in a new group of its own (owner, 2026-12-29), just
    /// above it, named "Group N"; more layers go in by moving them there
    /// (`move_layer`). The layer stays selected. One step on the layers
    /// chain. Refused for a group or a layer already in one (groups go one
    /// level deep: `GroupInGroup`), and colorize's working layers. Returns
    /// the group's id.
    pub fn group_layer(&mut self, id: LayerId) -> Result<LayerId, Error> {
        self.ensure_idle()?;
        let index = self.index_of(id)?;
        let layer = &self.layers[index];
        if layer.is_group() || layer.parent().is_some() {
            return Err(Error::GroupInGroup);
        }
        if layer.role() != Role::None {
            return Err(Error::WorkingLayer);
        }
        if self.layers.len() >= MAX_LAYERS {
            return Err(Error::TooManyLayers);
        }
        let (first, next) = self.reserve_ids(1)?;
        let group_id = LayerId(first);
        let group = Layer::new_group(group_id, format!("Group {first}"), self.width, self.height);
        self.next_layer_id = next;
        self.perform_layer_op(LayerOp::Batch(vec![
            LayerOp::Insert {
                index: index + 1,
                layer: Box::new(group),
            },
            LayerOp::SetParent {
                index,
                parent: Some(group_id),
            },
        ]));
        Ok(group_id)
    }

    /// Take a group away, leaving its layers where they are, in no group.
    /// If the group was selected, its top layer is (if it had any). One
    /// step on the layers chain. Refused for a layer (`NotAGroup`), and
    /// for a group holding one of colorize's working layers
    /// (`WorkingLayer`: they don't move in or out of groups).
    pub fn ungroup(&mut self, id: LayerId) -> Result<(), Error> {
        self.ensure_idle()?;
        let index = self.index_of(id)?;
        if !self.layers[index].is_group() {
            return Err(Error::NotAGroup);
        }
        let block = self.block(index);
        if self.layers[block.clone()]
            .iter()
            .any(|l| l.role() != Role::None)
        {
            return Err(Error::WorkingLayer);
        }
        let mut ops: Vec<LayerOp> = (*block.start()..index)
            .map(|index| LayerOp::SetParent {
                index,
                parent: None,
            })
            .collect();
        ops.push(LayerOp::Remove { index });
        let hint = self.active_index();
        self.perform_layer_op(LayerOp::Batch(ops));
        if self.active_layer == id && index > *block.start() {
            self.active_layer = self.layers[index - 1].id();
        }
        self.repair_active_layer(hint);
        Ok(())
    }

    /// Show a group folded shut, or open, in the layer list. Saved with the
    /// drawing; not history (how the list is looked at). Refused for a
    /// layer (`NotAGroup`).
    pub fn set_group_folded(&mut self, id: LayerId, folded: bool) -> Result<(), Error> {
        let i = self.index_of(id)?;
        if !self.layers[i].is_group() {
            return Err(Error::NotAGroup);
        }
        if self.layers[i].folded() != folded {
            self.layers[i].set_folded(folded);
            self.layers_changed();
        }
        Ok(())
    }

    pub fn rename_layer(&mut self, id: LayerId, name: String) -> Result<(), Error> {
        self.ensure_idle()?;
        if name.len() > MAX_NAME_BYTES {
            return Err(Error::NameTooLong);
        }
        let index = self.index_of(id)?;
        if self.layers[index].name() != name {
            self.perform_layer_op(LayerOp::Rename { index, name });
        }
        Ok(())
    }

    /// Split a layer into one new layer per color on it (owner,
    /// 2026-12-29): each piece holds just that color's pixels, so it can be
    /// alpha-locked and painted alone (flats from colorize, say). One step
    /// on the layers chain: undo puts the original back, history and all.
    ///
    /// Colors are as they *show*: a removed color replaced by another goes
    /// with that one (its pixels keep their own index, so the palette's
    /// undo still works on them), and pixels replaced by transparency,
    /// which show nothing, are left out. The pieces take the layer's place,
    /// in palette order from the bottom, named after it and their color
    /// ("Lines #1a1c2c"), with its visibility, lock and reference mark, and new, empty
    /// histories. If the layer was selected, the top piece is.
    ///
    /// Returns the pieces' ids, bottom first; empty, changing nothing, if
    /// the layer has fewer than two colors (nothing to split). Refused if
    /// the pieces would take more than `MAX_SPLIT_TILES` tiles, for
    /// colorize's working layers (`Error::WorkingLayer`), and for a group
    /// (`IsGroup`). The pieces stay in the layer's group, if any.
    pub fn split_layer_by_color(&mut self, id: LayerId) -> Result<Vec<LayerId>, Error> {
        self.ensure_idle()?;
        let index = self.index_of(id)?;
        if self.layers[index].is_group() {
            return Err(Error::IsGroup);
        }
        if self.layers[index].role() != Role::None {
            return Err(Error::WorkingLayer); // (see `delete_layer`)
        }
        let resolve = self.palette.resolve_table();
        let source = &self.layers[index];
        let raster = source.raster();
        // First, count, allocating nothing: which colors show, and how many
        // piece tiles they'd make (one per color per tile it's in). A
        // tile's colors as a 256-bit set: four words.
        let mut present = [0u64; 4];
        let mut piece_tiles = 0usize;
        for t in 0..raster.tile_count() {
            let Some(tile) = raster.tile(t) else {
                continue;
            };
            let mut here = [0u64; 4];
            for &v in tile.iter() {
                let color = resolve[v as usize] as usize;
                here[color / 64] |= 1 << (color % 64);
            }
            let t = TRANSPARENT as usize; // (transparent shows nothing)
            here[t / 64] &= !(1 << (t % 64));
            for (all, word) in present.iter_mut().zip(here) {
                *all |= word;
                piece_tiles += word.count_ones() as usize;
            }
        }
        let colors: Vec<usize> = (0..MAX_SLOTS)
            .filter(|&c| present[c / 64] & (1 << (c % 64)) != 0)
            .collect();
        if colors.len() < 2 {
            return Ok(Vec::new());
        }
        // The pieces go in before the layer comes out (below), so for a
        // moment there's one more layer than at the end: room for it too
        // (see `LayerOp::Batch`).
        if self.layers.len() + colors.len() > MAX_LAYERS {
            return Err(Error::TooManyLayers);
        }
        if piece_tiles > MAX_SPLIT_TILES {
            return Err(Error::SplitTooBig);
        }
        let first = self.next_layer_id;
        let next = u32::try_from(colors.len())
            .ok()
            .and_then(|n| first.checked_add(n))
            .ok_or(Error::LayerIdsExhausted)?;
        // Then, one pass over the painted tiles: each pixel goes to the tile
        // of its color's piece, made when first needed. `pieces[c]` is color
        // c's raster (None until it has a pixel).
        let mut pieces: Vec<Option<Raster>> = vec![None; MAX_SLOTS];
        let mut tiles: Vec<Option<Box<Tile>>> = vec![None; MAX_SLOTS];
        let mut used = Vec::new(); // the colors in this tile, to hand on
        for t in 0..raster.tile_count() {
            let Some(tile) = raster.tile(t) else {
                continue;
            };
            for (k, &v) in tile.iter().enumerate() {
                let color = resolve[v as usize] as usize;
                if color == TRANSPARENT as usize {
                    continue;
                }
                let piece = tiles[color].get_or_insert_with(|| {
                    used.push(color);
                    Box::new([0; TILE_AREA])
                });
                piece[k] = v;
            }
            for color in used.drain(..) {
                pieces[color]
                    .get_or_insert_with(|| Raster::new(self.width, self.height))
                    .set_tile(t, tiles[color].take());
            }
        }
        let (name, visible, lock, reference, parent) = (
            source.name().to_owned(),
            source.visible(),
            source.lock(),
            source.reference(),
            source.parent(),
        );
        // Pieces in above the layer first, then the layer out: so the list
        // is never empty along the way (a one-layer document splits too).
        let mut ops = Vec::with_capacity(colors.len() + 1);
        let mut ids = Vec::with_capacity(colors.len());
        for (n, &color) in colors.iter().enumerate() {
            let id = LayerId(first + n as u32);
            let hex = self.palette.color(color as u8).map_or(0, Rgb::to_hex);
            let raster = pieces[color]
                .take()
                .expect("a color with pixels has a piece");
            // (No tiles to mark changed: a new layer list has the host
            // redraw everything, as for an undone delete.)
            let mut layer = Layer::restore(
                id,
                piece_name(&name, hex),
                visible,
                lock,
                raster,
                History::default(),
            );
            layer.set_reference(reference);
            layer.set_parent(parent);
            ops.push(LayerOp::Insert {
                index: index + 1 + n,
                layer: Box::new(layer),
            });
            ids.push(id);
        }
        ops.push(LayerOp::Remove { index });
        self.next_layer_id = next;
        self.perform_layer_op(LayerOp::Batch(ops));
        if self.active_layer == id {
            self.active_layer = ids[ids.len() - 1];
        }
        Ok(ids)
    }

    /// Duplicate a layer (owner, 2026-12-29): a copy of its pixels just
    /// above it, in its group if it's in one, named "‹name› copy", with its
    /// visibility, lock and reference mark, selected. The copy starts with
    /// an **empty history**: it's a new layer from here on (copying the
    /// history would double its memory, and undo on the copy would go back
    /// past its own making).
    ///
    /// A group is duplicated whole: a copy of it ("‹name› copy") just above
    /// it, holding copies of its layers (under their own names), selected.
    ///
    /// One step on the layers chain; undo takes the copy away. Not for
    /// colorize's working layers, or a group holding one
    /// (`Error::WorkingLayer`: a session has one of each). Returns the
    /// copy's id.
    pub fn duplicate_layer(&mut self, id: LayerId) -> Result<LayerId, Error> {
        self.ensure_idle()?;
        let index = self.index_of(id)?;
        let block = self.block(index);
        if self.layers[block.clone()]
            .iter()
            .any(|l| l.role() != Role::None)
        {
            return Err(Error::WorkingLayer);
        }
        let size = block.clone().count();
        if self.layers.len() + size > MAX_LAYERS {
            return Err(Error::TooManyLayers);
        }
        let (first, next) = self.reserve_ids(size as u32)?;
        // The copy's group, if it's a group: its layers' copies are in it.
        let copy_group = self.layers[index]
            .is_group()
            .then_some(LayerId(first + size as u32 - 1));
        let ops: Vec<LayerOp> = block
            .enumerate()
            .map(|(n, i)| {
                let source = &self.layers[i];
                // A whole copy of the tiles (empty tiles stay unallocated).
                // The clone carries the source's list of changed tiles too:
                // cleared, as a new layer list has the host redraw
                // everything anyway.
                let mut raster = source.raster().clone();
                raster.take_dirty();
                // The copied layer (or group) is named as a copy; a group's
                // layers keep their names.
                let name = if i == index {
                    name_with(source.name(), "copy")
                } else {
                    source.name().to_owned()
                };
                let mut copy = Layer::restore(
                    LayerId(first + n as u32),
                    name,
                    source.visible(),
                    source.lock(),
                    raster,
                    History::default(),
                );
                copy.set_reference(source.reference());
                if source.is_group() {
                    copy.make_group();
                    copy.set_folded(source.folded());
                } else {
                    copy.set_parent(copy_group.or(source.parent()));
                }
                // Each in just above the source's top, in order.
                LayerOp::Insert {
                    index: index + 1 + n,
                    layer: Box::new(copy),
                }
            })
            .collect();
        let copy_id = LayerId(first + size as u32 - 1);
        self.next_layer_id = next;
        self.perform_layer_op(match ops.len() {
            1 => ops.into_iter().next().expect("one"),
            _ => LayerOp::Batch(ops),
        });
        self.active_layer = copy_id;
        Ok(copy_id)
    }

    /// Merge a layer down (owner, 2026-12-29): paint it over the layer just
    /// below, as it shows, into one layer that takes the lower one's place,
    /// group, name and reference mark, selected. Each pixel keeps its own
    /// palette index (the upper one's where it shows paint, the lower one's
    /// elsewhere), so the palette's undo still works on both.
    ///
    /// For a group, **merge the group** into one layer: its layers, as they
    /// stack, in the group's place (in no group), with the group's name.
    ///
    /// One step on the layers chain: undo brings back what was merged,
    /// histories and all. The merged layer starts with an empty history (as
    /// a split's pieces do): its pixels came from several histories, and
    /// undoing one's strokes on it would make no sense.
    ///
    /// Refused for the bottom layer of the drawing or of its group
    /// (`NoLayerBelow`); onto a group (`LayerBelowIsGroup`); if either layer
    /// is hidden (`LayerHidden`, `LayerBelowHidden`: the hidden-layer rule,
    /// no changing what can't be seen); if the lower one is locked, fully
    /// or alpha (`LayerBelowLocked`: the merge paints on it); and for
    /// colorize's working layers (`WorkingLayer`). The upper layer's own
    /// lock doesn't matter: it goes, as deleting a locked layer may. A group
    /// is refused if it or a layer in it is hidden (`LayerHidden`,
    /// `HiddenInGroup`) or it's empty (`EmptyGroup`); its layers become one
    /// with the group's name and lock, not a reference layer. Returns the
    /// merged layer's id.
    pub fn merge_layer_down(&mut self, id: LayerId) -> Result<LayerId, Error> {
        self.ensure_idle()?;
        let index = self.index_of(id)?;
        if self.layers[index].is_group() {
            return self.merge_group(index);
        }
        if index == 0 {
            return Err(Error::NoLayerBelow);
        }
        let (upper, lower) = (&self.layers[index], &self.layers[index - 1]);
        if lower.is_group() {
            return Err(Error::LayerBelowIsGroup);
        }
        // The layer below in its own group (or out of any, alike).
        if lower.parent() != upper.parent() {
            return Err(Error::NoLayerBelow);
        }
        if upper.role() != Role::None || lower.role() != Role::None {
            return Err(Error::WorkingLayer);
        }
        if !self.shown_at(index) {
            return Err(Error::LayerHidden(LayerAction::MergeDown));
        }
        if !self.shown_at(index - 1) {
            return Err(Error::LayerBelowHidden);
        }
        let lock = self.lock_at(index - 1);
        if lock != Lock::None {
            return Err(Error::LayerBelowLocked(lock));
        }
        let (first, next) = self.reserve_ids(1)?;
        let mut merged = Layer::restore(
            LayerId(first),
            lower.name().to_owned(),
            true,
            Lock::None,
            self.flatten(&[index - 1, index]),
            History::default(),
        );
        merged.set_reference(lower.reference());
        merged.set_parent(lower.parent());
        // The upper layer out, the merged one in its place (just above the
        // lower one), then the lower one out: never more layers than before
        // (the limit holds at every moment of a batch, `LayerOp::Batch`),
        // and never none (a two-layer document merges too).
        self.next_layer_id = next;
        self.perform_layer_op(LayerOp::Batch(vec![
            LayerOp::Remove { index },
            LayerOp::Insert {
                index,
                layer: Box::new(merged),
            },
            LayerOp::Remove { index: index - 1 },
        ]));
        self.active_layer = LayerId(first);
        Ok(LayerId(first))
    }

    /// `merge_layer_down` for the group at `index`.
    fn merge_group(&mut self, index: usize) -> Result<LayerId, Error> {
        let block = self.block(index);
        let bottom = *block.start();
        if self.layers[block.clone()]
            .iter()
            .any(|l| l.role() != Role::None)
        {
            return Err(Error::WorkingLayer);
        }
        if !self.shown_at(index) {
            return Err(Error::LayerHidden(LayerAction::MergeDown));
        }
        if bottom == index {
            return Err(Error::EmptyGroup);
        }
        if self.layers[bottom..index].iter().any(|l| !l.visible()) {
            return Err(Error::HiddenInGroup);
        }
        let (first, next) = self.reserve_ids(1)?;
        let inside: Vec<usize> = (bottom..index).collect();
        let merged = Layer::restore(
            LayerId(first),
            self.layers[index].name().to_owned(),
            true,
            // The group's lock, which held all of these pixels, holds them
            // still. (Its layers' reference marks don't carry over: whether
            // the flattened picture should wall fills is the user's call.)
            self.layers[index].lock(),
            self.flatten(&inside),
            History::default(),
        );
        // The group out, the merged layer in its place (above the group's
        // layers), then they go, top down: never more than before, never
        // none (as for a merge down).
        let mut ops = vec![
            LayerOp::Remove { index },
            LayerOp::Insert {
                index,
                layer: Box::new(merged),
            },
        ];
        ops.extend(inside.iter().rev().map(|&index| LayerOp::Remove { index }));
        self.next_layer_id = next;
        self.perform_layer_op(LayerOp::Batch(ops));
        self.active_layer = LayerId(first);
        Ok(LayerId(first))
    }

    /// The layers at `indices` (bottom first) painted into one raster, each
    /// over those before it, as it shows: the bottom one's pixels as they
    /// are, then each layer's pixels that show paint (a color removed and
    /// replaced by transparency shows nothing, so what's below stays, as
    /// the screen shows it). Every pixel keeps its own palette index.
    fn flatten(&self, indices: &[usize]) -> Raster {
        let resolve = self.palette.resolve_table();
        let mut raster = Raster::new(self.width, self.height);
        for t in 0..raster.tile_count() {
            let mut tile: Option<Box<Tile>> = None;
            for (n, &i) in indices.iter().enumerate() {
                let Some(src) = self.layers[i].raster().tile(t) else {
                    continue;
                };
                match &mut tile {
                    // The bottom layer with paint here: as it is.
                    None if n == 0 => tile = Some(Box::new(*src)),
                    _ => {
                        let out = tile.get_or_insert_with(|| Box::new([TRANSPARENT; TILE_AREA]));
                        for (o, &v) in out.iter_mut().zip(src.iter()) {
                            if resolve[v as usize] != TRANSPARENT {
                                *o = v;
                            }
                        }
                    }
                }
            }
            if tile.is_some() {
                raster.set_tile(t, tile);
                // (Layers showing nothing here, over no paint, made an
                // empty tile: freed, as empty tiles are never kept.)
                raster.compact_tile(t);
            }
        }
        raster
    }

    // ----- colorize --------------------------------------------------------
    //
    // Flats behind lineart, all at once (`colorize` module; owner,
    // 2026-12-29). A session is three working layers (`Role`): hints and
    // blockers, drawn on with any brush, at the top; and the flats preview,
    // just under the lowest reference layer so the lines sit on top.
    // Starting, applying and cancelling are one layers-chain step each, so
    // each can be undone, and the session is saved with the document.

    /// Whether a colorize session is on (any of its working layers is
    /// there).
    pub fn colorize_on(&self) -> bool {
        // (A session is all three or none: the engine keeps it so, and
        // loading refuses a file that doesn't. "Any" is only in case: a
        // session missing a layer could still be cancelled.)
        self.layers.iter().any(|l| l.role() != Role::None)
    }

    /// The topmost layer with `role`, by position.
    fn role_index(&self, role: Role) -> Option<usize> {
        self.layers.iter().rposition(|l| l.role() == role)
    }

    /// Start colorize: add the working layers (preview, hidden and fully
    /// locked, under the lowest visible reference layer; blockers, then
    /// hints, at the top) and select the hints layer. Refused with no
    /// visible reference layer, or with a session already on.
    pub fn start_colorize(&mut self) -> Result<(), Error> {
        self.ensure_idle()?;
        if self.layers.iter().any(|l| l.role() != Role::None) {
            return Err(Error::ColorizeInProgress);
        }
        let lowest = (0..self.layers.len())
            .find(|&i| self.layers[i].reference() && self.shown_at(i))
            .ok_or(Error::NoReferenceLayers)?;
        if self.layers.len() + 3 > MAX_LAYERS {
            return Err(Error::TooManyLayers);
        }
        let first = self.next_layer_id;
        let next = first.checked_add(3).ok_or(Error::LayerIdsExhausted)?;
        let (w, h) = (self.width, self.height);
        let make = |n: u32, name: &str, role: Role| {
            let mut layer = Layer::new(LayerId(first + n), name.into(), w, h);
            layer.set_role(role);
            Box::new(layer)
        };
        let mut flats = make(0, "flats preview", Role::Flats);
        // In the lineart's group, if it's in one: just below it, it's
        // among the group's layers (or below them all, still fine).
        flats.set_parent(self.layers[lowest].parent());
        flats.set_visible(false); // until previewed
        flats.set_lock(Lock::Full); // made, not drawn on
        // (After the preview's insert, the stack is one longer.)
        let top = self.layers.len() + 1;
        self.next_layer_id = next;
        self.perform_layer_op(LayerOp::Batch(vec![
            LayerOp::Insert {
                index: lowest,
                layer: flats,
            },
            LayerOp::Insert {
                index: top,
                layer: make(1, "blockers", Role::Blockers),
            },
            LayerOp::Insert {
                index: top + 1,
                layer: make(2, "hints", Role::Hints),
            },
        ]));
        self.active_layer = LayerId(first + 2);
        Ok(())
    }

    /// Work out the flats and write them into the preview layer, outside
    /// history (it's made, not drawn). Its visibility is the host's to
    /// set. Refused with no session, or no visible reference layer.
    pub fn colorize_preview(&mut self, options: ColorizeOptions) -> Result<(), Error> {
        self.ensure_idle()?;
        let flats = self
            .role_index(Role::Flats)
            .ok_or(Error::NoColorizeSession)?;
        let pixels = self.colorize_pixels(options)?;
        self.layers[flats].overwrite(&pixels);
        self.touched(); // saved with the document
        Ok(())
    }

    /// Finish colorize: work out the flats once more, as a new ordinary
    /// layer ("Flats", where the preview was), and take every working layer
    /// away; one step on the layers chain, so undo brings the session back.
    /// Selects and returns the new layer. Refused with no session.
    pub fn apply_colorize(&mut self, options: ColorizeOptions) -> Result<LayerId, Error> {
        self.ensure_idle()?;
        let at = self
            .role_index(Role::Flats)
            .ok_or(Error::NoColorizeSession)?;
        let pixels = self.colorize_pixels(options)?;
        if self.layers.len() >= MAX_LAYERS {
            return Err(Error::TooManyLayers); // (one more, briefly)
        }
        let id = LayerId(self.next_layer_id);
        let next = id.0.checked_add(1).ok_or(Error::LayerIdsExhausted)?;
        let mut result = Layer::new(id, "Flats".into(), self.width, self.height);
        result.overwrite(&pixels);
        // Where the preview was, so in its group (the lineart's) if any:
        // the preview's layers below would otherwise be cut off from it.
        result.set_parent(self.layers[at].parent());
        // The result in above the preview, then the working layers out,
        // highest first, so each position still holds when it applies.
        let mut ops = vec![LayerOp::Insert {
            index: at + 1,
            layer: Box::new(result),
        }];
        ops.extend(
            self.working_positions(Some(at))
                .map(|index| LayerOp::Remove { index }),
        );
        self.next_layer_id = next;
        self.perform_layer_op(LayerOp::Batch(ops));
        self.active_layer = id;
        Ok(id)
    }

    /// Stop colorize without a result: take the working layers away (one
    /// step on the layers chain). Refused with no session.
    pub fn cancel_colorize(&mut self) -> Result<(), Error> {
        self.ensure_idle()?;
        let ops: Vec<LayerOp> = self
            .working_positions(None)
            .map(|index| LayerOp::Remove { index })
            .collect();
        if ops.is_empty() {
            return Err(Error::NoColorizeSession);
        }
        // Only in case (deleting refuses to leave just working layers): a
        // drawing always keeps a layer of pixels, and groups have none.
        if !(0..self.layers.len()).any(|i| self.is_lasting_pixels(i)) {
            return Err(Error::LastLayer);
        }
        let hint = self.active_index();
        self.perform_layer_op(LayerOp::Batch(ops));
        self.repair_active_layer(hint);
        Ok(())
    }

    /// The working layers' positions, highest first, as they'll be once a
    /// layer is inserted just above position `inserted_above` (if any).
    fn working_positions(
        &self,
        inserted_above: Option<usize>,
    ) -> impl Iterator<Item = usize> + use<> {
        let mut positions: Vec<usize> = self
            .layers
            .iter()
            .enumerate()
            .filter(|(_, l)| l.role() != Role::None)
            .map(|(i, _)| match inserted_above {
                Some(at) if i > at => i + 1,
                _ => i,
            })
            .collect();
        positions.reverse();
        positions.into_iter()
    }

    /// The flats for the session as it stands (see the `colorize` module):
    /// walls from the visible reference layers (not working ones) and the
    /// blockers; hints from the hints layer; colors for unhinted areas from
    /// the listed palette, not the lineart's, the hints' last.
    fn colorize_pixels(&self, options: ColorizeOptions) -> Result<Vec<u8>, Error> {
        if options.close_gaps > MAX_FILL_GAP {
            return Err(Error::InvalidGapSize(options.close_gaps));
        }
        if options.specks > MAX_SPECK {
            return Err(Error::InvalidSpeckSize(options.specks));
        }
        let lines: Vec<&Layer> = (0..self.layers.len())
            .filter(|&i| {
                let l = &self.layers[i];
                l.reference() && self.shown_at(i) && l.role() == Role::None
            })
            .map(|i| &self.layers[i])
            .collect();
        if lines.is_empty() {
            return Err(Error::NoReferenceLayers);
        }
        let blockers = self.role_index(Role::Blockers).map(|i| &self.layers[i]);
        let hints = self.role_index(Role::Hints).map(|i| &self.layers[i]);
        let resolve = self.palette.resolve_table();
        // Which colors (as they show) a set of layers uses.
        let colors_in = |layers: &[&Layer]| {
            let mut used = [false; MAX_SLOTS];
            for layer in layers {
                let raster = layer.raster();
                for t in 0..raster.tile_count() {
                    for &v in raster.tile(t).into_iter().flatten() {
                        used[resolve[v as usize] as usize] = true;
                    }
                }
            }
            used
        };
        let in_lines = colors_in(&lines);
        let in_hints = colors_in(&hints.into_iter().collect::<Vec<_>>());
        let listed: Vec<u8> = self.palette.listed().map(|(i, _)| i).collect();
        let mut auto = AutoColors {
            preferred: listed
                .iter()
                .copied()
                .filter(|&c| !in_lines[c as usize] && !in_hints[c as usize])
                .collect(),
            fallback: listed
                .iter()
                .copied()
                .filter(|&c| !in_lines[c as usize] && in_hints[c as usize])
                .collect(),
        };
        if auto.preferred.is_empty() && auto.fallback.is_empty() {
            // Only the lineart's colors are listed: better those than none.
            auto.fallback = listed;
        }
        if auto.fallback.is_empty() && auto.preferred.is_empty() {
            return Err(Error::NoColorsToFill);
        }
        let shows = |layer: &Layer, x: usize, y: usize| {
            resolve[layer.raster().get(x as u32, y as u32) as usize]
        };
        let wall = |x: usize, y: usize| {
            lines.iter().any(|l| shows(l, x, y) != 0)
                || blockers.is_some_and(|b| shows(b, x, y) != 0)
        };
        let hint = |x: usize, y: usize| hints.map_or(0, |l| shows(l, x, y));
        Ok(colorize(
            self.width as usize,
            self.height as usize,
            wall,
            hint,
            &auto,
            options,
        ))
    }

    fn perform_layer_op(&mut self, op: LayerOp) {
        self.layers_history.perform(op, &mut self.layers);
        self.layers_changed();
    }

    /// After the layer list changes, make sure the active layer still exists.
    /// If it was removed, fall back to the layer that was below it, or the new
    /// bottom layer if it was at the bottom. That exactly reverses `add_layer`,
    /// which inserts above the active layer: undoing an add returns you to the
    /// layer you added from.
    fn repair_active_layer(&mut self, old_index: usize) {
        if self.layer(self.active_layer).is_none() {
            // `saturating_sub` stops at 0 instead of underflowing.
            let index = old_index.saturating_sub(1).min(self.layers.len() - 1);
            self.active_layer = self.layers[index].id();
        }
    }

    // ----- change tracking -------------------------------------------------
    //
    // How a renderer (or anything else mirroring the document) finds out what
    // to redraw, without comparing whole layers:
    //
    // - `palette_version` and `layers_version` are counters bumped on every
    //   change. A consumer remembers the last value it saw. If the counter
    //   differs, re-read the palette or the layer list. (`wrapping_add` lets
    //   the counter roll over instead of overflowing; only "is it different?"
    //   matters.)
    // - `take_dirty_tiles` hands over the tiles whose pixels changed since the
    //   last call and clears the list. Because taking clears it, the document
    //   supports one such consumer at a time.

    pub fn palette_version(&self) -> u32 {
        self.palette_version
    }

    pub fn layers_version(&self) -> u32 {
        self.layers_version
    }

    /// Changes whenever layer `id`'s pixels do (strokes, undo, redo): its
    /// raster's `version()`. For a host keeping something per layer, such
    /// as a thumbnail, to know when to remake it.
    pub fn layer_version(&self, id: LayerId) -> Result<u32, Error> {
        let layer = self.layer(id).ok_or(Error::NoSuchLayer(id))?;
        Ok(layer.raster().version())
    }

    /// Bumped on every change worth saving: pixels (finished edits, undo,
    /// redo), palette, layers, and the active layer/chain, all of which a
    /// saved file records. An autosaver remembers the revision it last saved
    /// and saves again when it differs. Unlike `take_dirty_tiles`, reading it
    /// consumes nothing, so any number of consumers can watch it.
    pub fn revision(&self) -> u32 {
        self.revision
    }

    fn touched(&mut self) {
        self.revision = self.revision.wrapping_add(1);
    }

    /// `(layer, tile index)` for every tile whose pixels changed since the
    /// last call, across all current layers.
    ///
    /// A layer that has just appeared (added, or restored by undo) should be
    /// read in full by the consumer: `layers_version` changes when that
    /// happens. Its dirty tiles may then be reported again, which is harmless.
    pub fn take_dirty_tiles(&mut self) -> Vec<(LayerId, usize)> {
        let mut out = Vec::new();
        for layer in &mut self.layers {
            let id = layer.id();
            out.extend(layer.take_dirty_tiles().into_iter().map(|t| (id, t)));
        }
        out
    }

    fn palette_changed(&mut self) {
        self.palette_version = self.palette_version.wrapping_add(1);
        self.touched();
    }

    fn layers_changed(&mut self) {
        // Every change keeps groups' rules (tests run with this on).
        debug_assert_eq!(check_groups(&group_shape(&self.layers)), Ok(()));
        self.layers_version = self.layers_version.wrapping_add(1);
        self.touched();
    }

    // ----- output ----------------------------------------------------------

    /// The palette as a lookup table: 256 entries of RGBA, 4 bytes each.
    /// Entry 0 (transparent) and entries for missing slots are all zeros.
    /// A replaced color's entry holds its replacement's color, or zeros
    /// (transparent) if it was replaced by transparency.
    ///
    /// The GPU renderer uploads this as a 256×1 texture. The CPU compositor
    /// below uses the same table, so the two can't disagree about colors.
    pub fn palette_rgba(&self) -> [u8; 1024] {
        let mut table = [0u8; 1024];
        for i in 1..=255u8 {
            if let Some(c) = self.palette.color(self.palette.resolve(i)) {
                let o = i as usize * 4;
                table[o..o + 4].copy_from_slice(&[c.r, c.g, c.b, 255]);
            }
        }
        table
    }

    /// Flatten all visible layers into straight RGBA bytes (4 per pixel, rows
    /// top to bottom). Transparent where no layer has a pixel.
    ///
    /// CPU compositing, for thumbnails, tests and headless hosts. (PNG export
    /// flattens to indices instead, through `for_each_visible_pixel`.) The
    /// screen is drawn by the GPU renderer, which does the same palette
    /// lookup per frame.
    pub fn composite_rgba(&self) -> Vec<u8> {
        let (w, h) = (self.width as usize, self.height as usize);
        let mut out = vec![0u8; w * h * 4];
        let lut = self.palette_rgba();
        self.for_each_visible_pixel(|offset, index| {
            let (o, l) = (offset * 4, index as usize * 4);
            out[o..o + 4].copy_from_slice(&lut[l..l + 4]);
        });
        out
    }

    /// Width and height of `thumbnail_rgba(max_side)`: the canvas shrunk by
    /// a whole-number step until it fits within `max_side` (a canvas already
    /// that small keeps its size). `max_side` 0 is treated as 1.
    pub fn thumbnail_size(&self, max_side: u32) -> (u32, u32) {
        let step = self.thumbnail_step(max_side);
        (self.width.div_ceil(step), self.height.div_ceil(step))
    }

    fn thumbnail_step(&self, max_side: u32) -> u32 {
        self.width.max(self.height).div_ceil(max_side.max(1))
    }

    /// A small preview of the visible layers as RGBA (4 bytes per pixel,
    /// rows top to bottom), sized by `thumbnail_size`, for document lists.
    ///
    /// Each thumbnail pixel stands for a `step × step` block of the canvas
    /// and shows paint from that block if there is any, so even one-pixel
    /// lines survive shrinking (sampling one pixel per block would lose
    /// them). Colors stay exact palette colors, never averaged. Built from
    /// `for_each_visible_pixel`, the same flattening as everywhere else.
    ///
    /// Cost grows with the painted pixels of visible layers (empty tiles
    /// are skipped): fractions of a millisecond for sketches, ~10 ms per
    /// fully painted 2048² layer, ~170 ms per fully painted 8192² layer
    /// (native; slower in WebAssembly). Hosts shouldn't make one on every
    /// autosave; when a list is about to show it is enough.
    pub fn thumbnail_rgba(&self, max_side: u32) -> Vec<u8> {
        self.thumbnail_of(self.shown_layers(), max_side)
    }

    /// A small preview of one layer alone, shown or hidden, by the same
    /// rules as `thumbnail_rgba` (same size, `thumbnail_size`): for a layer
    /// list. Its cost is that layer's painted pixels; `Layer::raster()`'s
    /// `version()` says when it's worth making again.
    ///
    /// A group (no pixels of its own) previews its layers flattened
    /// together (owner, 2026-12-30: a combined picture on the group's
    /// row). Like a layer's own preview it ignores the group's own eye,
    /// but a layer inside that's switched off is left out, since it adds
    /// nothing to the group's picture. Its cost is its layers' painted
    /// pixels; their versions, and which are switched on, say when to
    /// make it again.
    pub fn layer_thumbnail_rgba(&self, id: LayerId, max_side: u32) -> Result<Vec<u8>, Error> {
        let i = self.index_of(id)?;
        if self.layers[i].is_group() {
            // `block` runs bottom child ..= the group itself; the group has
            // no pixels, so including it would change nothing, but leave
            // it out anyway for clarity.
            let inside = self.layers[self.block(i)]
                .iter()
                .filter(|l| !l.is_group() && l.visible());
            return Ok(self.thumbnail_of(inside, max_side));
        }
        Ok(self.thumbnail_of(std::iter::once(&self.layers[i]), max_side))
    }

    /// The thumbnail of `layers` (bottom first), flattened by `for_each_pixel_of`.
    fn thumbnail_of<'a>(&self, layers: impl Iterator<Item = &'a Layer>, max_side: u32) -> Vec<u8> {
        let step = self.thumbnail_step(max_side) as usize;
        let (tw, th) = self.thumbnail_size(max_side);
        let mut out = vec![0u8; tw as usize * th as usize * 4];
        let tw = tw as usize;
        let w = self.width as usize;
        let lut = self.palette_rgba();
        // Which block each pixel falls in; within a block, the last paint
        // visited wins (the topmost layer's, as layers come bottom first).
        self.for_each_pixel_of(layers, |offset, index| {
            let (x, y) = (offset % w, offset / w);
            let (o, l) = (((y / step) * tw + x / step) * 4, index as usize * 4);
            out[o..o + 4].copy_from_slice(&lut[l..l + 4]);
        });
        out
    }

    /// The one rule for flattening layers: visit every painted pixel of
    /// every visible layer, bottom layer first, as `(offset, index)` where
    /// `offset` is `y * width + x`. A later visit to the same offset is a
    /// higher layer, so writing each visit over the last leaves the topmost
    /// paint. (Layers are hard-edged indices, so there's no blending.)
    ///
    /// Indices arrive resolved (`Palette::resolve`): a replaced color comes
    /// as its replacement, and one replaced by transparency isn't visited at
    /// all, so lower layers show through it just as they do on screen.
    ///
    /// Walks tiles, skipping empty ones and clipping edge tiles to the
    /// canvas, so empty areas and empty layers cost nothing. Used by
    /// `composite_rgba`, PNG export and thumbnails.
    pub(crate) fn for_each_visible_pixel(&self, visit: impl FnMut(usize, u8)) {
        self.for_each_pixel_of(self.shown_layers(), visit);
    }

    /// `for_each_visible_pixel`'s walk over any `layers` (bottom first),
    /// e.g. a single layer for its thumbnail.
    fn for_each_pixel_of<'a>(
        &self,
        layers: impl Iterator<Item = &'a Layer>,
        mut visit: impl FnMut(usize, u8),
    ) {
        let (w, h) = (self.width as usize, self.height as usize);
        let tile = TILE_SIZE as usize;
        let resolve = self.palette.resolve_table();
        for layer in layers {
            let raster = layer.raster();
            let tiles_x = raster.tiles_x() as usize;
            for t in 0..raster.tile_count() {
                let Some(pixels) = raster.tile(t) else {
                    continue; // empty tile: nothing to draw
                };
                let (x0, y0) = ((t % tiles_x) * tile, (t / tiles_x) * tile);
                // Edge tiles may extend past the canvas: clip them.
                for ty in 0..tile.min(h - y0) {
                    for tx in 0..tile.min(w - x0) {
                        let index = resolve[pixels[ty * tile + tx] as usize];
                        if index != TRANSPARENT {
                            visit((y0 + ty) * w + x0 + tx, index);
                        }
                    }
                }
            }
        }
    }

    // ----- helpers ---------------------------------------------------------

    fn index_of(&self, id: LayerId) -> Result<usize, Error> {
        self.layers
            .iter()
            .position(|l| l.id() == id)
            .ok_or(Error::NoSuchLayer(id))
    }

    fn active_index(&self) -> usize {
        // The active layer always exists: every operation that removes layers
        // repairs it afterwards.
        self.index_of(self.active_layer)
            .expect("active layer exists")
    }

    fn active(&self) -> &Layer {
        &self.layers[self.active_index()]
    }

    fn active_mut(&mut self) -> &mut Layer {
        let i = self.active_index();
        &mut self.layers[i]
    }

    // ----- layer groups ----------------------------------------------------
    //
    // A layer group (owner, 2026-12-29) is an entry in the same list as the
    // layers: a `Layer` marked as a group, with no pixels, sitting directly
    // above the layers in it, which name it as their `parent`. So the list
    // is still the stacking order, bottom first, and everything that walks
    // it (rendering, fills, saving) only needs to skip groups (they have no
    // tiles) and ask whether a layer is shown (`shown_at`). The rules,
    // checked after every change (`check_groups`):
    //
    // - one level deep: a group is never in a group;
    // - a group's layers are together, directly below it (a group with
    //   none is fine: just made, or emptied by dragging);
    // - a layer's parent is a group in the list.
    //
    // A group's visibility and lock apply to every layer in it (owner):
    // a layer is shown only if it and its group are (`shown_at`), and its
    // lock is the stronger of its own and its group's (`lock_at`). A group
    // can be selected (for its own actions: rename, hide, lock, move,
    // duplicate, merge, delete), but not drawn on (`Error::GroupSelected`).

    /// Whether the layer at `i` shows: it and its group (if any) are
    /// visible. What "visible" means everywhere pixels are seen.
    pub(crate) fn shown_at(&self, i: usize) -> bool {
        let layer = &self.layers[i];
        layer.visible() && self.group_of(i).is_none_or(Layer::visible)
    }

    /// The layer at `i`'s lock as it applies: its own or its group's,
    /// whichever is stronger.
    pub(crate) fn lock_at(&self, i: usize) -> Lock {
        let own = self.layers[i].lock();
        self.group_of(i).map_or(own, |g| own.stronger(g.lock()))
    }

    /// The group the layer at `i` is in, if any.
    fn group_of(&self, i: usize) -> Option<&Layer> {
        let parent = self.layers[i].parent()?;
        // The group sits just above its layers: look up from here.
        self.layers[i + 1..].iter().find(|l| l.id() == parent)
    }

    /// Whether the entry at `i` is a layer of pixels that stays: not a
    /// group, nor one of colorize's working layers (which go when the
    /// session does). A drawing always keeps one.
    fn is_lasting_pixels(&self, i: usize) -> bool {
        let l = &self.layers[i];
        !l.is_group() && l.role() == Role::None
    }

    /// Whether layer `id` shows on the canvas (it and its group are
    /// visible). For hosts drawing the layers themselves.
    pub fn is_shown(&self, id: LayerId) -> bool {
        self.index_of(id).is_ok_and(|i| self.shown_at(i))
    }

    /// The layers that show, bottom first (groups have no pixels, so
    /// whether they're in the list doesn't matter; they're left out).
    pub(crate) fn shown_layers(&self) -> impl DoubleEndedIterator<Item = &Layer> {
        (0..self.layers.len())
            .filter(|&i| !self.layers[i].is_group() && self.shown_at(i))
            .map(|i| &self.layers[i])
    }

    /// Whether each layer shows (`is_shown`), in list order, in one pass:
    /// for a host listing layers, and a fill, which paints one layer while
    /// reading others.
    pub fn layers_shown(&self) -> Vec<bool> {
        (0..self.layers.len()).map(|i| self.shown_at(i)).collect()
    }

    /// The positions the entry at `i` covers: a group and its layers (the
    /// group last, at the top), or just the layer.
    fn block(&self, i: usize) -> std::ops::RangeInclusive<usize> {
        let layer = &self.layers[i];
        if !layer.is_group() {
            return i..=i;
        }
        let id = layer.id();
        let inside = self.layers[..i]
            .iter()
            .rev()
            .take_while(|l| l.parent() == Some(id))
            .count();
        i - inside..=i
    }

    /// Refuse `action` if the active layer can't take it: hidden or fully
    /// locked (no changes at all), or alpha-locked and erasing. For pixel
    /// edits, which always go to the active layer; undo and redo check the
    /// layer of the chain they name instead (`step_refusal`), which may not
    /// be a layer at all.
    fn ensure_editable(&self, action: LayerAction) -> Result<(), Error> {
        let i = self.active_index();
        if self.layers[i].is_group() {
            return Err(Error::GroupSelected(action));
        }
        if !self.shown_at(i) {
            return Err(Error::LayerHidden(action));
        }
        match (self.lock_at(i), action) {
            (Lock::Full, _) => Err(Error::LayerLocked(action, Lock::Full)),
            (Lock::Alpha, LayerAction::Erase | LayerAction::Transform) => {
                Err(Error::LayerLocked(action, Lock::Alpha))
            }
            _ => Ok(()),
        }
    }

    /// Most operations must wait until the current edit ends. During a
    /// transform, which is one edit until done, the refusal says so
    /// (`TransformInProgress`: the user can finish it; a stroke ends on
    /// its own).
    fn ensure_idle(&self) -> Result<(), Error> {
        if self.transform.is_some() {
            Err(Error::TransformInProgress)
        } else if self.is_editing() {
            Err(Error::EditInProgress)
        } else {
            Ok(())
        }
    }

    fn check_pixel_color(&self, color: u8) -> Result<(), Error> {
        if self.palette.is_valid_index(color) {
            Ok(())
        } else {
            Err(Error::NoSuchColor(color))
        }
    }
}

/// The brush engine's view of the layer a stroke paints on.
struct LayerTarget<'a> {
    layer: &'a mut Layer,
}

impl Target for LayerTarget<'_> {
    fn fill_span(&mut self, y: i32, x0: i32, x1: i32, value: u8) -> Result<(), Error> {
        self.layer.fill_span(y, x0, x1, value)
    }

    fn pixel(&self, x: i32, y: i32) -> u8 {
        // Negative coordinates are off the canvas; `get` reads those as 0.
        match (u32::try_from(x), u32::try_from(y)) {
            (Ok(x), Ok(y)) => self.layer.raster().get(x, y),
            _ => 0,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const INK: Rgb = Rgb::new(34, 32, 52);
    const RED: Rgb = Rgb::new(190, 50, 40);

    fn doc() -> Document {
        Document::new(100, 80, &[INK, RED]).unwrap()
    }

    #[test]
    fn a_new_drawing_can_start_on_a_background() {
        // 100×80: edge tiles run past the canvas.
        let mut d = Document::with_background(100, 80, &[INK, RED], 2).unwrap();
        let names: Vec<&str> = d.layers().iter().map(Layer::name).collect();
        assert_eq!(names, ["Background", "Layer 1"]);
        let (bg, top) = (d.layers()[0].id(), d.layers()[1].id());
        assert_eq!(d.active_layer(), top, "the empty layer is selected");
        assert_ne!(bg, top);
        let r = d.layer(bg).unwrap().raster();
        assert!(
            (0..80).all(|y| (0..100).all(|x| r.get(x, y) == 2)),
            "every pixel"
        );
        // Nothing past the canvas in the edge tiles (the last tile's last pixel).
        let last = r.tile(r.tile_count() - 1).unwrap();
        assert_eq!(last[TILE_AREA - 1], 0);
        // The starting state: nothing to undo.
        assert_eq!(d.available_steps(Chain::Layers), (0, 0));
        assert_eq!(d.available_steps(Chain::Layer(bg)), (0, 0));
        assert_eq!(d.color_at(50, 40), 2);
        // Adding a layer gets a fresh id, and the next number: Background
        // is a "layer 0".
        let next = d.add_layer().unwrap();
        assert!(next != bg && next != top);
        assert_eq!(d.layer(next).unwrap().name(), "Layer 2");
        // Only one of the colors, or transparent: an empty "Background".
        assert_eq!(
            Document::with_background(10, 10, &[INK, RED], 3).err(),
            Some(Error::NoSuchColor(3))
        );
        let empty = Document::with_background(100, 80, &[INK, RED], 0).unwrap();
        assert_eq!(empty.layers()[0].name(), "Background");
        let r = empty.layers()[0].raster();
        assert!((0..r.tile_count()).all(|t| r.tile(t).is_none()), "no tiles");
    }

    /// Draw one pixel at (x, y) as its own stroke on the active layer.
    fn dot(d: &mut Document, x: i32, y: i32, color: u8) {
        d.begin_edit().unwrap();
        d.set_pixel(x, y, color).unwrap();
        d.end_edit().unwrap();
    }

    fn pixel(d: &Document, id: LayerId, x: u32, y: u32) -> u8 {
        d.layer(id).unwrap().raster().get(x, y)
    }

    /// The active layer's chain: what the app's gestures undo.
    fn drawing(d: &Document) -> Chain {
        Chain::Layer(d.active_layer())
    }

    #[test]
    fn rejects_bad_sizes() {
        assert!(Document::new(0, 10, &[]).is_err());
        assert!(Document::new(10, MAX_DIMENSION + 1, &[]).is_err());
    }

    #[test]
    fn each_layer_undoes_independently() {
        let mut d = doc();
        let bottom = d.active_layer();
        dot(&mut d, 1, 1, 1);
        let top = d.add_layer().unwrap();
        dot(&mut d, 2, 2, 2);

        // Undo on the bottom layer's chain hits only it.
        assert!(d.undo(Chain::Layer(bottom)).unwrap());
        assert_eq!(pixel(&d, bottom, 1, 1), 0);
        assert_eq!(pixel(&d, top, 2, 2), 2);
    }

    #[test]
    fn undo_acts_on_the_chain_it_names() {
        let mut d = doc();
        let layer = d.active_layer();
        dot(&mut d, 1, 1, 1);
        d.set_color(1, RED).unwrap();
        d.add_layer().unwrap();

        // The palette's undo takes back the recolor, nothing else.
        assert!(d.undo(Chain::Palette).unwrap());
        assert_eq!(d.palette().color(1), Some(INK));
        assert_eq!(pixel(&d, layer, 1, 1), 1);
        assert_eq!(d.layers().len(), 2);
        // The layer's, the dot; the layer list's, the add.
        assert!(d.undo(Chain::Layer(layer)).unwrap());
        assert_eq!(pixel(&d, layer, 1, 1), 0);
        assert!(d.undo(Chain::Layers).unwrap());
        assert_eq!(d.layers().len(), 1);
        // Nothing left on any of them; a layer that's gone is an error.
        assert!(!d.undo(Chain::Palette).unwrap());
        assert!(!d.undo(Chain::Layers).unwrap());
        assert!(!d.undo(Chain::Layer(layer)).unwrap());
        assert_eq!(
            d.undo(Chain::Layer(LayerId(99))),
            Err(Error::NoSuchLayer(LayerId(99)))
        );
    }

    #[test]
    fn removing_a_color_keeps_its_pixels_renderable() {
        let mut d = doc();
        let added = d.add_color(Rgb::new(1, 2, 3)).unwrap();
        dot(&mut d, 0, 0, added);
        // Undo the add, on the palette chain: the color is unlisted...
        d.undo(Chain::Palette).unwrap();
        assert!(!d.palette().slot(added).unwrap().listed);
        // ...but the pixel still composites in that color.
        assert_eq!(&d.composite_rgba()[0..4], &[1, 2, 3, 255]);
        // An unlisted color can't be edited or removed.
        assert_eq!(d.set_color(added, RED), Err(Error::NoSuchColor(added)));
        assert_eq!(d.remove_color(added), Err(Error::NoSuchColor(added)));
    }

    #[test]
    fn deleted_layer_comes_back_with_its_history() {
        let mut d = doc();
        let a = d.active_layer();
        let b = d.add_layer().unwrap();
        dot(&mut d, 3, 3, 1);
        dot(&mut d, 4, 4, 2);

        d.delete_layer(b).unwrap();
        assert!(d.layer(b).is_none());
        assert_eq!(d.active_layer(), a); // the layer that was below b

        d.undo(Chain::Layers).unwrap(); // restore b
        assert_eq!(pixel(&d, b, 4, 4), 2);

        // b's own history survived: undo its strokes one by one.
        d.undo(Chain::Layer(b)).unwrap();
        assert_eq!(pixel(&d, b, 4, 4), 0);
        assert_eq!(pixel(&d, b, 3, 3), 1);
    }

    /// A layer with ink across row 1 and red across row 2, then a red dot
    /// over the ink at (0, 1): two colors, in two tiles' worth of width.
    fn two_color_layer(d: &mut Document) -> LayerId {
        d.begin_edit().unwrap();
        d.draw_line((0, 1), (99, 1), 1).unwrap();
        d.draw_line((0, 2), (99, 2), 2).unwrap();
        d.set_pixel(0, 1, 2).unwrap();
        d.end_edit().unwrap();
        d.active_layer()
    }

    #[test]
    fn splitting_a_layer_makes_a_layer_per_color() {
        let mut d = doc();
        let below = d.active_layer();
        d.add_layer().unwrap();
        let lines = two_color_layer(&mut d);
        d.rename_layer(lines, "Lines".into()).unwrap();
        d.set_layer_lock(lines, Lock::Alpha).unwrap();
        let pieces = d.split_layer_by_color(lines).unwrap();
        assert_eq!(pieces.len(), 2);
        // In the layer's place, in palette order from the bottom.
        let ids: Vec<LayerId> = d.layers().iter().map(Layer::id).collect();
        assert_eq!(ids, [below, pieces[0], pieces[1]]);
        let (ink, red) = (d.layer(pieces[0]).unwrap(), d.layer(pieces[1]).unwrap());
        assert_eq!(ink.name(), "Lines #222034");
        assert_eq!(red.name(), "Lines #be3228");
        assert_eq!((ink.lock(), red.lock()), (Lock::Alpha, Lock::Alpha));
        // Each holds just its color's pixels.
        assert_eq!(pixel(&d, pieces[0], 5, 1), 1);
        assert_eq!(pixel(&d, pieces[0], 0, 1), 0, "the red dot isn't ink");
        assert_eq!(pixel(&d, pieces[0], 5, 2), 0);
        assert_eq!(pixel(&d, pieces[1], 0, 1), 2);
        assert_eq!(pixel(&d, pieces[1], 99, 2), 2);
        assert_eq!(pixel(&d, pieces[1], 5, 1), 0);
        assert_eq!(d.active_layer(), pieces[1], "the split layer was selected");
        // One step: undo puts the layer back, selected, history and all.
        assert_eq!(d.history_lens(Chain::Layers), Some((3, 0)));
        assert!(d.undo(Chain::Layers).unwrap());
        let ids: Vec<LayerId> = d.layers().iter().map(Layer::id).collect();
        assert_eq!(ids, [below, lines]);
        assert_eq!(d.active_layer(), lines);
        assert_eq!(d.layer(lines).unwrap().lock(), Lock::Alpha);
        d.set_layer_lock(lines, Lock::None).unwrap(); // (its undo removes paint)
        assert!(
            d.undo(Chain::Layer(lines)).unwrap(),
            "its own history came back"
        );
        assert!(d.redo(Chain::Layer(lines)).unwrap());
        // And redo splits again, selecting the top piece.
        assert!(d.redo(Chain::Layers).unwrap());
        assert_eq!(d.layers().len(), 3);
        assert_eq!(d.active_layer(), pieces[1]);
        assert_eq!(pixel(&d, pieces[1], 0, 1), 2);
    }

    #[test]
    fn splitting_the_only_layer_works_and_undoes() {
        let mut d = doc();
        let only = two_color_layer(&mut d);
        let pieces = d.split_layer_by_color(only).unwrap();
        assert_eq!(d.layers().len(), 2);
        assert!(d.undo(Chain::Layers).unwrap());
        assert_eq!(d.layers().len(), 1);
        assert_eq!(d.active_layer(), only);
        assert!(d.redo(Chain::Layers).unwrap());
        assert_eq!(d.active_layer(), pieces[1]);
    }

    #[test]
    fn a_layer_of_one_color_has_nothing_to_split() {
        let mut d = doc();
        let id = d.active_layer();
        assert_eq!(d.split_layer_by_color(id).unwrap(), [], "empty");
        dot(&mut d, 3, 3, 1);
        dot(&mut d, 30, 30, 1);
        assert_eq!(d.split_layer_by_color(id).unwrap(), [], "one color");
        assert_eq!(d.history_lens(Chain::Layers), Some((0, 0)));
        assert_eq!(d.layers().len(), 1);
    }

    #[test]
    fn splitting_goes_by_the_colors_as_they_show() {
        // A removed color replaced by another goes with that one, keeping
        // its own index; one replaced by transparency shows nothing and is
        // left out.
        let mut d = doc();
        let gold = d.add_color(Rgb::new(245, 200, 110)).unwrap();
        let gone = d.add_color(Rgb::new(0, 90, 160)).unwrap();
        let id = two_color_layer(&mut d);
        dot(&mut d, 50, 50, gold);
        dot(&mut d, 60, 60, gone);
        d.remove_color_replacing(gold, 2).unwrap(); // gold shows red
        d.remove_color_replacing(gone, TRANSPARENT).unwrap();
        let pieces = d.split_layer_by_color(id).unwrap();
        assert_eq!(pieces.len(), 2, "ink and red");
        assert_eq!(
            pixel(&d, pieces[1], 50, 50),
            gold,
            "with red, as its own index"
        );
        assert!(pieces.iter().all(|&p| pixel(&d, p, 60, 60) == 0));
    }

    #[test]
    fn splitting_refuses_mid_edit_and_unknown_layers() {
        let mut d = doc();
        let id = two_color_layer(&mut d);
        d.begin_edit().unwrap();
        assert!(matches!(
            d.split_layer_by_color(id),
            Err(Error::EditInProgress)
        ));
        d.cancel_edit().unwrap();
        assert!(matches!(
            d.split_layer_by_color(LayerId(99)),
            Err(Error::NoSuchLayer(_))
        ));
    }

    #[test]
    fn a_split_piece_name_fits_the_name_limit() {
        // An odd byte first, so the cut (at 248) lands mid-"é" and backs off.
        let long = format!("x{}", "é".repeat(MAX_NAME_BYTES / 2 - 1));
        let name = piece_name(&long, 0x1a1c2c);
        assert!(name.len() <= MAX_NAME_BYTES);
        assert_eq!(name.len(), 247 + 8);
        assert!(name.ends_with(" #1a1c2c"));
        assert_eq!(piece_name("", 0x1a1c2c), "#1a1c2c");
    }

    #[test]
    fn a_split_needs_room_for_its_pieces_and_the_layer_at_once() {
        let mut d = Document::new(100, 8, &[INK, RED]).unwrap();
        let lines = two_color_layer(&mut d);
        for _ in 2..MAX_LAYERS {
            d.add_layer().unwrap();
        }
        // 999 layers: 2 pieces in before the layer comes out would be 1001.
        assert_eq!(d.split_layer_by_color(lines), Err(Error::TooManyLayers));
        d.delete_layer(d.active_layer()).unwrap();
        // 998: the moment in between is 1000, which saves and loads.
        assert_eq!(d.split_layer_by_color(lines).unwrap().len(), 2);
        let back = Document::from_bytes(&d.to_bytes().unwrap()).unwrap();
        assert_eq!(back.layers().len(), MAX_LAYERS - 1);
        d.undo(Chain::Layers).unwrap();
        assert!(Document::from_bytes(&d.to_bytes().unwrap()).is_ok());
    }

    #[test]
    fn a_split_too_big_for_memory_is_refused_before_making_anything() {
        // Noise in many colors: every tile holds them all.
        // 512 tiles of 254 colors: 130,048 piece tiles, twice the limit.
        let mut d = Document::new(2048, 1024, &[INK; 254]).unwrap();
        d.begin_edit().unwrap();
        for y in 0..1024 {
            for x in 0..2048 {
                d.set_pixel(x, y, 1 + ((x * 7 + y * 13) % 254) as u8)
                    .unwrap();
            }
        }
        d.end_edit().unwrap();
        let before = d.layers().len();
        assert_eq!(
            d.split_layer_by_color(d.active_layer()),
            Err(Error::SplitTooBig)
        );
        assert_eq!(d.layers().len(), before);
    }

    /// A document set up for colorize: a vertical line down x = 50 on a
    /// reference layer (ink), and a session started (hints selected).
    fn colorizing() -> (Document, LayerId) {
        let mut d = doc();
        let lines = d.active_layer();
        d.begin_edit().unwrap();
        d.draw_line((50, 0), (50, 79), 1).unwrap();
        d.end_edit().unwrap();
        d.set_layer_reference(lines, true).unwrap();
        d.start_colorize().unwrap();
        (d, lines)
    }

    fn roles(d: &Document) -> Vec<Role> {
        d.layers().iter().map(Layer::role).collect()
    }

    #[test]
    fn colorize_starts_with_its_working_layers_in_place() {
        let (d, lines) = colorizing();
        // The preview under the lineart; blockers then hints on top.
        assert_eq!(
            roles(&d),
            [Role::Flats, Role::None, Role::Blockers, Role::Hints]
        );
        assert_eq!(d.layers()[1].id(), lines);
        let preview = &d.layers()[0];
        assert!(!preview.visible());
        assert_eq!(preview.lock(), Lock::Full);
        assert_eq!(d.layer(d.active_layer()).unwrap().role(), Role::Hints);
        assert!(d.colorize_on());
        assert_eq!(d.history_lens(Chain::Layers), Some((1, 0)), "one step");
    }

    #[test]
    fn colorize_needs_lineart_and_one_session_at_a_time() {
        let mut d = doc();
        assert!(matches!(d.start_colorize(), Err(Error::NoReferenceLayers)));
        let (mut d, _) = colorizing();
        assert!(matches!(d.start_colorize(), Err(Error::ColorizeInProgress)));
        assert!(matches!(
            doc().colorize_preview(ColorizeOptions::default()),
            Err(Error::NoColorizeSession)
        ));
    }

    #[test]
    fn a_colorize_preview_fills_every_pixel_meeting_under_the_line() {
        let (mut d, _) = colorizing();
        // Hints: red on the left of the line; the right gets a palette
        // color, not the lineart's ink (1) and, the palette allowing, not
        // the hint's red: here there's no third color, so red is all that's
        // left. With a third (gold) listed, gold.
        let gold = d.add_color(Rgb::new(245, 200, 110)).unwrap();
        dot(&mut d, 10, 10, 2);
        d.colorize_preview(ColorizeOptions::default()).unwrap();
        let preview = d.layers()[0].id();
        assert_eq!(
            d.layer(preview).unwrap().history().lens(),
            (0, 0),
            "no history"
        );
        for (x, y) in [(0, 0), (49, 40), (99, 79), (50, 3)] {
            assert_ne!(pixel(&d, preview, x, y), 0, "({x}, {y}) is empty");
        }
        assert_eq!(pixel(&d, preview, 0, 0), 2);
        assert_eq!(pixel(&d, preview, 99, 79), gold);
        // And again, after more hints: the preview is remade.
        dot(&mut d, 90, 10, 2);
        d.colorize_preview(ColorizeOptions::default()).unwrap();
        assert_eq!(pixel(&d, preview, 99, 79), 2);
    }

    #[test]
    fn blockers_are_walls_until_applied() {
        let (mut d, lines) = colorizing();
        // A blocker across the left half at y = 40 splits it in two; hints
        // above (red) and below (gold).
        let gold = d.add_color(Rgb::new(245, 200, 110)).unwrap();
        let blockers = d.layers()[2].id();
        d.select_layer(blockers).unwrap();
        d.begin_edit().unwrap();
        d.draw_line((0, 40), (49, 40), 2).unwrap();
        d.end_edit().unwrap();
        let hints = d.layers()[3].id();
        d.select_layer(hints).unwrap();
        dot(&mut d, 10, 10, 2);
        dot(&mut d, 10, 70, gold);
        let flats = d.apply_colorize(ColorizeOptions::default()).unwrap();
        assert_eq!(pixel(&d, flats, 20, 20), 2);
        assert_eq!(pixel(&d, flats, 20, 60), gold);
        // The working layers are gone; the result is an ordinary layer
        // under the lineart, selected.
        let ids: Vec<LayerId> = d.layers().iter().map(Layer::id).collect();
        assert_eq!(ids, [flats, lines]);
        assert_eq!(roles(&d), [Role::None, Role::None]);
        assert_eq!(d.active_layer(), flats);
        // One step: undo brings the session back, hints selected.
        assert!(d.undo(Chain::Layers).unwrap());
        assert!(d.colorize_on());
        assert_eq!(d.active_layer(), hints);
        assert_eq!(d.layers().len(), 4);
    }

    #[test]
    fn cancelling_colorize_takes_the_working_layers_away_in_one_step() {
        let (mut d, lines) = colorizing();
        d.cancel_colorize().unwrap();
        let ids: Vec<LayerId> = d.layers().iter().map(Layer::id).collect();
        assert_eq!(ids, [lines]);
        assert!(!d.colorize_on());
        assert!(matches!(d.cancel_colorize(), Err(Error::NoColorizeSession)));
        // Undone, the session is back; the selection stays where it was
        // (the lineart, selected once the hints went).
        assert!(d.undo(Chain::Layers).unwrap());
        assert!(d.colorize_on());
        assert_eq!(d.active_layer(), lines);
    }

    // ----- duplicate and merge down ------------------------------------------

    #[test]
    fn duplicating_copies_the_pixels_above_with_a_fresh_history() {
        let mut d = doc();
        let source = d.active_layer();
        d.rename_layer(source, "Lines".into()).unwrap();
        dot(&mut d, 3, 3, 1);
        d.set_layer_reference(source, true).unwrap();
        d.set_layer_lock(source, Lock::Alpha).unwrap();
        let copy = d.duplicate_layer(source).unwrap();

        let ids: Vec<LayerId> = d.layers().iter().map(Layer::id).collect();
        assert_eq!(ids, [source, copy], "just above it");
        assert_eq!(d.active_layer(), copy);
        let c = d.layer(copy).unwrap();
        assert_eq!(c.name(), "Lines copy");
        assert_eq!(
            (c.lock(), c.reference(), c.visible()),
            (Lock::Alpha, true, true)
        );
        assert_eq!(pixel(&d, copy, 3, 3), 1);
        assert_eq!(d.history_lens(Chain::Layer(copy)), Some((0, 0)), "fresh");
        assert_eq!(d.history_lens(Chain::Layer(source)), Some((1, 0)), "kept");

        // Each changes alone from here on.
        d.set_layer_lock(copy, Lock::None).unwrap();
        dot(&mut d, 4, 4, 2);
        assert_eq!(pixel(&d, source, 4, 4), 0);

        // One layers step: undo takes the copy away and selects the source.
        assert!(d.undo(Chain::Layers).unwrap());
        assert_eq!(d.layers().len(), 1);
        assert_eq!(d.active_layer(), source);
    }

    #[test]
    fn a_duplicate_is_refused_at_the_limit_and_for_working_layers() {
        let mut d = Document::new(16, 8, &[INK]).unwrap();
        let first = d.active_layer();
        for _ in 1..MAX_LAYERS {
            d.add_layer().unwrap();
        }
        assert_eq!(d.duplicate_layer(first), Err(Error::TooManyLayers));

        let mut d = doc();
        d.set_layer_reference(d.active_layer(), true).unwrap();
        d.start_colorize().unwrap();
        let hints = d
            .layers()
            .iter()
            .find(|l| l.role() == Role::Hints)
            .unwrap()
            .id();
        assert_eq!(d.duplicate_layer(hints), Err(Error::WorkingLayer));
        // A copy of a nameless layer is just "copy"; a long name is cut.
        let mut d = doc();
        let id = d.active_layer();
        d.rename_layer(id, String::new()).unwrap();
        let copy = d.duplicate_layer(id).unwrap();
        assert_eq!(d.layer(copy).unwrap().name(), "copy");
        assert!(name_with(&"é".repeat(MAX_NAME_BYTES / 2), "copy").len() <= MAX_NAME_BYTES);
    }

    /// A two-layer document: ink at (1, 1) and (2, 2) on the bottom layer,
    /// red at (2, 2) and (3, 3) on the top one (selected). (bottom, top).
    fn two_layers() -> (Document, LayerId, LayerId) {
        let mut d = doc();
        let bottom = d.active_layer();
        d.rename_layer(bottom, "Lines".into()).unwrap();
        dot(&mut d, 1, 1, 1);
        dot(&mut d, 2, 2, 1);
        let top = d.add_layer().unwrap();
        dot(&mut d, 2, 2, 2);
        dot(&mut d, 3, 3, 2);
        (d, bottom, top)
    }

    #[test]
    fn merging_down_paints_the_layer_over_the_one_below() {
        let (mut d, bottom, top) = two_layers();
        d.set_layer_reference(bottom, true).unwrap();
        let merged = d.merge_layer_down(top).unwrap();
        assert_eq!(d.layers().len(), 1);
        assert_eq!(d.active_layer(), merged);
        let m = d.layer(merged).unwrap();
        assert_eq!(
            (m.name(), m.reference()),
            ("Lines", true),
            "the lower one's"
        );
        assert_eq!(
            [(1, 1), (2, 2), (3, 3), (4, 4)].map(|(x, y)| pixel(&d, merged, x, y)),
            [1, 2, 2, 0],
            "the upper layer on top"
        );
        assert_eq!(d.history_lens(Chain::Layer(merged)), Some((0, 0)));

        // Undo brings both back, histories and all, the upper one selected.
        assert!(d.undo(Chain::Layers).unwrap());
        let ids: Vec<LayerId> = d.layers().iter().map(Layer::id).collect();
        assert_eq!(ids, [bottom, top]);
        assert_eq!(d.active_layer(), top);
        assert_eq!(d.history_lens(Chain::Layer(bottom)), Some((2, 0)));
        assert_eq!(pixel(&d, bottom, 2, 2), 1);
        assert!(d.redo(Chain::Layers).unwrap());
        assert_eq!(pixel(&d, merged, 2, 2), 2);
    }

    #[test]
    fn merging_down_keeps_each_pixels_own_index_as_it_shows() {
        // A removed color replaced by another stays its own index (so the
        // palette's undo still works); one replaced by transparency shows
        // nothing, so the pixel below shows through.
        let (mut d, _, top) = two_layers();
        let gold = d.add_color(Rgb::new(245, 200, 110)).unwrap();
        let gone = d.add_color(Rgb::new(0, 90, 160)).unwrap();
        dot(&mut d, 1, 1, gone);
        dot(&mut d, 5, 5, gold);
        d.remove_color_replacing(gold, 2).unwrap();
        d.remove_color_replacing(gone, TRANSPARENT).unwrap();
        let merged = d.merge_layer_down(top).unwrap();
        assert_eq!(pixel(&d, merged, 5, 5), gold);
        assert_eq!(pixel(&d, merged, 1, 1), 1, "the ink below");
    }

    #[test]
    fn merging_down_takes_tiles_only_one_layer_has() {
        // Tiles are 64 px: (80, 10) is in a tile only the upper layer
        // paints, (10, 70) in one only the lower layer does, and (80, 70)
        // in one where the upper layer shows nothing (its color replaced
        // by transparency) over no lower tile, which stays unallocated.
        let (mut d, bottom, top) = two_layers();
        let gone = d.add_color(Rgb::new(0, 90, 160)).unwrap();
        dot(&mut d, 80, 10, 2);
        dot(&mut d, 80, 70, gone);
        d.select_layer(bottom).unwrap();
        dot(&mut d, 10, 70, 1);
        d.remove_color_replacing(gone, TRANSPARENT).unwrap();
        let merged = d.merge_layer_down(top).unwrap();
        assert_eq!(pixel(&d, merged, 80, 10), 2, "upper only");
        assert_eq!(pixel(&d, merged, 10, 70), 1, "lower only");
        let raster = d.layer(merged).unwrap().raster();
        let tile = raster.tiles_x() as usize + 1; // (80, 70): the tile at (1, 1)
        assert!(raster.tile(tile).is_none(), "nothing shows: no tile");
    }

    #[test]
    fn merging_down_is_refused_where_it_would_change_what_it_mustnt() {
        let (mut d, bottom, top) = two_layers();
        let before = d.history_lens(Chain::Layers);
        assert_eq!(d.merge_layer_down(bottom), Err(Error::NoLayerBelow));
        d.set_layer_visible(top, false).unwrap();
        assert_eq!(
            d.merge_layer_down(top),
            Err(Error::LayerHidden(LayerAction::MergeDown))
        );
        d.set_layer_visible(top, true).unwrap();
        d.set_layer_visible(bottom, false).unwrap();
        assert_eq!(d.merge_layer_down(top), Err(Error::LayerBelowHidden));
        d.set_layer_visible(bottom, true).unwrap();
        for lock in [Lock::Alpha, Lock::Full] {
            d.set_layer_lock(bottom, lock).unwrap();
            assert_eq!(d.merge_layer_down(top), Err(Error::LayerBelowLocked(lock)));
        }
        assert_eq!(d.history_lens(Chain::Layers), before, "nothing changed");
        // The upper layer's own lock doesn't matter: it goes.
        d.set_layer_lock(bottom, Lock::None).unwrap();
        d.set_layer_lock(top, Lock::Full).unwrap();
        assert!(d.merge_layer_down(top).is_ok());
    }

    #[test]
    fn merging_down_works_at_the_layer_limit_and_saves() {
        let (mut d, _, _) = two_layers();
        for _ in 2..MAX_LAYERS {
            d.add_layer().unwrap();
        }
        let top = d.active_layer();
        d.merge_layer_down(top).unwrap();
        assert_eq!(d.layers().len(), MAX_LAYERS - 1);
        // Its history (a batch never past the limit, never empty) loads,
        // and undoes after loading.
        let mut back = Document::from_bytes(&d.to_bytes().unwrap()).unwrap();
        assert!(back.undo(Chain::Layers).unwrap());
        assert_eq!(back.layers().len(), MAX_LAYERS);
        // A two-layer document merges into one.
        let (mut d, _, top) = two_layers();
        d.merge_layer_down(top).unwrap();
        let mut back = Document::from_bytes(&d.to_bytes().unwrap()).unwrap();
        assert!(back.undo(Chain::Layers).unwrap());
        assert_eq!(back.layers().len(), 2);
    }

    #[test]
    fn working_layers_are_not_merged() {
        let (mut d, bottom, _) = two_layers();
        d.set_layer_reference(bottom, true).unwrap();
        d.start_colorize().unwrap();
        // The hints layer is at the top, above blockers.
        let hints = d
            .layers()
            .iter()
            .find(|l| l.role() == Role::Hints)
            .unwrap()
            .id();
        assert_eq!(d.merge_layer_down(hints), Err(Error::WorkingLayer));
    }

    #[test]
    fn working_layers_are_not_deleted_or_split_one_at_a_time() {
        let (mut d, _) = colorizing();
        for layer in d.layers().iter().map(Layer::id).collect::<Vec<_>>() {
            if d.layer(layer).unwrap().role() == Role::None {
                continue;
            }
            assert_eq!(d.delete_layer(layer), Err(Error::WorkingLayer));
            assert_eq!(d.split_layer_by_color(layer), Err(Error::WorkingLayer));
        }
        assert_eq!(d.layers().len(), 4);
    }

    #[test]
    fn a_preview_drops_any_history_its_layer_had() {
        // The preview, unlocked and drawn on, then remade: undoing the
        // drawing would put back tiles of a preview that's gone.
        let (mut d, _) = colorizing();
        let preview = d.layers()[0].id();
        d.set_layer_lock(preview, Lock::None).unwrap();
        d.set_layer_visible(preview, true).unwrap();
        d.select_layer(preview).unwrap();
        d.begin_edit().unwrap();
        d.set_pixel(1, 1, 1).unwrap();
        d.end_edit().unwrap();
        assert_eq!(d.layer(preview).unwrap().history().lens().0, 1);
        d.colorize_preview(ColorizeOptions::default()).unwrap();
        assert_eq!(d.layer(preview).unwrap().history().lens().0, 0);
    }

    #[test]
    fn cannot_delete_the_last_layer() {
        let mut d = doc();
        assert_eq!(d.delete_layer(d.active_layer()), Err(Error::LastLayer));
    }

    #[test]
    fn move_and_rename_undo_and_redo() {
        let mut d = doc();
        let a = d.active_layer();
        let b = d.add_layer().unwrap(); // order: a, b
        d.move_layer(b, 0, None).unwrap(); // order: b, a
        d.rename_layer(a, "sky".into()).unwrap();
        let ids = |d: &Document| d.layers().iter().map(|l| l.id()).collect::<Vec<_>>();
        assert_eq!(ids(&d), vec![b, a]);

        d.undo(Chain::Layers).unwrap(); // rename
        assert_eq!(d.layer(a).unwrap().name(), "Layer 1");
        d.undo(Chain::Layers).unwrap(); // move
        assert_eq!(ids(&d), vec![a, b]);
        d.redo(Chain::Layers).unwrap();
        assert_eq!(ids(&d), vec![b, a]);
    }

    #[test]
    fn undoing_add_layer_returns_to_the_layer_it_was_added_from() {
        let mut d = doc();
        let a = d.active_layer();
        let c = d.add_layer().unwrap(); // [a, c]
        d.select_layer(a).unwrap();
        let b = d.add_layer().unwrap(); // [a, b, c]: b went above a, below c
        assert_eq!(d.active_layer(), b);
        d.undo(Chain::Layers).unwrap();
        assert_eq!(d.active_layer(), a); // not c, the layer above
        assert!(d.layer(c).is_some());
    }

    #[test]
    fn deleting_the_active_layer_selects_the_one_below() {
        let mut d = doc();
        let a = d.active_layer();
        let b = d.add_layer().unwrap();
        d.add_layer().unwrap(); // [a, b, c]
        d.select_layer(b).unwrap();
        d.delete_layer(b).unwrap(); // the active layer, in the middle
        assert_eq!(d.active_layer(), a);
        // Deleting the active bottom layer falls back to the new bottom.
        let bottom = d.layers()[1].id();
        d.delete_layer(a).unwrap();
        assert_eq!(d.active_layer(), bottom);
    }

    #[test]
    fn starting_palette_holds_at_most_255_colors() {
        assert!(Document::new(8, 8, &[RED; 255]).is_ok());
        let err = Document::new(8, 8, &[RED; 256]).unwrap_err();
        assert_eq!(err, Error::PaletteFull { listed: 255 });
        assert_eq!(err.to_string(), "the palette is full (255 colors)");
    }

    #[test]
    fn palette_full_reports_how_many_colors_are_listed() {
        let mut d = Document::new(8, 8, &[]).unwrap();
        // Add and undo 255 times: every slot is used, none listed.
        for _ in 0..255 {
            d.add_color(RED).unwrap();
            d.undo(Chain::Palette).unwrap();
        }
        assert_eq!(d.add_color(RED), Err(Error::PaletteFull { listed: 0 }));
    }

    #[test]
    fn removed_colors_can_still_be_painted() {
        // Deliberately permissive. See "Removed colors" in the module docs.
        let mut d = doc();
        d.remove_color(2).unwrap();
        d.begin_edit().unwrap();
        assert!(d.set_pixel(0, 0, 2).is_ok());
    }

    #[test]
    fn replacing_a_color_shows_the_replacement_and_one_undo_restores_it() {
        let mut d = doc();
        let layer = d.active_layer();
        dot(&mut d, 3, 3, 2); // RED
        assert!(d.color_in_use(2));
        assert!(!d.color_in_use(1));

        d.remove_color_replacing(2, 1).unwrap(); // RED → INK
        // The pixel itself still holds 2; it *shows* INK everywhere.
        assert_eq!(pixel(&d, layer, 3, 3), 2);
        assert_eq!(d.color_at(3, 3), 1);
        assert_eq!(&d.palette_rgba()[8..12], &[34, 32, 52, 255]);
        assert_eq!(
            &d.composite_rgba()[(3 * 100 + 3) * 4..][..4],
            &[34, 32, 52, 255]
        );
        assert!(
            d.color_in_use(1),
            "INK is now used, through the replacement"
        );
        assert!(d.palette().listed().all(|(i, _)| i != 2));
        // Palette chain only: the layer's history wasn't touched.
        assert_eq!(d.history_lens(Chain::Palette), Some((1, 0)));
        assert_eq!(d.history_lens(Chain::Layer(layer)), Some((1, 0)));

        assert!(d.undo(Chain::Palette).unwrap());
        assert_eq!(d.color_at(3, 3), 2);
        assert_eq!(&d.palette_rgba()[8..12], &[190, 50, 40, 255]);
    }

    #[test]
    fn replacing_with_transparency_lets_lower_layers_show() {
        let mut d = doc();
        dot(&mut d, 0, 0, 1); // INK below
        d.add_layer().unwrap();
        dot(&mut d, 0, 0, 2); // RED above
        d.remove_color_replacing(2, TRANSPARENT).unwrap();
        assert_eq!(d.color_at(0, 0), 1);
        assert_eq!(&d.palette_rgba()[8..12], &[0, 0, 0, 0]);
        assert_eq!(&d.composite_rgba()[..4], &[34, 32, 52, 255]);
        assert!(!d.color_in_use(2));
    }

    #[test]
    fn replacements_follow_later_changes_to_their_target() {
        let mut d = doc();
        dot(&mut d, 0, 0, 2);
        d.remove_color_replacing(2, 1).unwrap();
        d.set_color(1, Rgb::new(1, 2, 3)).unwrap();
        assert_eq!(&d.composite_rgba()[..4], &[1, 2, 3, 255]);
        // And removing the target too passes its pixels along again.
        let green = d.add_color(Rgb::new(0, 200, 0)).unwrap();
        d.remove_color_replacing(1, green).unwrap();
        assert_eq!(d.color_at(0, 0), green);
    }

    #[test]
    fn a_palette_swap_is_one_palette_step() {
        let mut d = doc();
        let layer = d.active_layer();
        dot(&mut d, 0, 0, 1); // INK
        dot(&mut d, 1, 0, 2); // RED
        let (gold, sky, grey) = (
            Rgb::new(240, 200, 60),
            Rgb::new(90, 160, 230),
            Rgb::new(9, 9, 9),
        );
        // INK → grey (the third), RED → gold (the first); sky nothing maps to.
        // Gold takes RED's slot (2) in place; sky and grey can't come
        // before it, so they take new slots, and INK is replaced by grey's.
        d.swap_palette(&[gold, sky, grey], &[(1, Some(2)), (2, Some(0))])
            .unwrap();
        assert_eq!(d.palette().len(), 5);
        // The new palette, in its own order, and nothing else listed.
        let listed: Vec<Rgb> = d.palette().listed().map(|(_, c)| c).collect();
        assert_eq!(listed, [gold, sky, grey]);
        // The pixels keep their indices and show the new colors.
        assert_eq!(pixel(&d, layer, 0, 0), 1);
        assert_eq!(&d.composite_rgba()[..8], &[9, 9, 9, 255, 240, 200, 60, 255]);
        // One palette step; the layer's history untouched.
        assert_eq!(d.history_lens(Chain::Palette), Some((1, 0)));
        assert_eq!(d.history_lens(Chain::Layer(layer)), Some((2, 0)));
        // One undo brings the old palette back; redo the new.
        d.undo(Chain::Palette).unwrap();
        let listed: Vec<Rgb> = d.palette().listed().map(|(_, c)| c).collect();
        assert_eq!(listed, [INK, RED]);
        assert_eq!(d.color_at(1, 0), 2);
        d.redo(Chain::Palette).unwrap();
        assert_eq!(d.palette().listed().count(), 3);
        assert_eq!(&d.composite_rgba()[4..8], &[240, 200, 60, 255]);
    }

    #[test]
    fn a_palette_swap_reuses_slots_where_the_order_allows() {
        let (gold, sky) = (Rgb::new(240, 200, 60), Rgb::new(90, 160, 230));
        // In order, same size: every old slot recolored, none added.
        let mut d = doc();
        dot(&mut d, 0, 0, 2);
        d.swap_palette(&[gold, sky], &[(1, Some(0)), (2, Some(1))])
            .unwrap();
        assert_eq!(d.palette().len(), 3);
        assert_eq!(d.color_at(0, 0), 2);
        assert_eq!(&d.composite_rgba()[..4], &[90, 160, 230, 255]);
        // Both onto one color: the lower slot takes it, the other is
        // replaced by it; sky takes a new slot after it.
        d.undo(Chain::Palette).unwrap();
        d.swap_palette(&[gold, sky], &[(1, Some(0)), (2, Some(0))])
            .unwrap();
        let listed: Vec<(u8, Rgb)> = d.palette().listed().collect();
        assert_eq!(listed, [(1, gold), (3, sky)]);
        assert_eq!(d.color_at(0, 0), 1);
        // Undone and tried again: the slots the first try added are spare,
        // already in order, and taken again (no more room used).
        let mut f = doc();
        f.swap_palette(&[sky, gold, sky], &[(1, Some(2)), (2, Some(1))])
            .unwrap();
        let used = f.palette().len();
        f.undo(Chain::Palette).unwrap();
        f.swap_palette(&[sky, gold, sky], &[(1, Some(2)), (2, Some(1))])
            .unwrap();
        assert_eq!(f.palette().len(), used);
        let listed: Vec<Rgb> = f.palette().listed().map(|(_, c)| c).collect();
        assert_eq!(listed, [sky, gold, sky]);
        // The very same palette, in order: nothing changes, no step.
        let mut e = doc();
        e.swap_palette(&[INK, RED], &[(1, Some(0)), (2, Some(1))])
            .unwrap();
        assert_eq!(e.history_lens(Chain::Palette), Some((0, 0)));
    }

    #[test]
    fn a_palette_swap_can_erase_and_is_checked() {
        let mut d = doc();
        dot(&mut d, 0, 0, 2);
        let gold = Rgb::new(240, 200, 60);
        // 0: RED's pixels erased.
        d.swap_palette(&[gold], &[(1, Some(0)), (2, None)]).unwrap();
        assert_eq!(d.color_at(0, 0), TRANSPARENT);
        d.undo(Chain::Palette).unwrap();
        let bad = |d: &mut Document, colors: &[Rgb], mapping: &[(u8, Option<usize>)]| {
            matches!(d.swap_palette(colors, mapping), Err(Error::InvalidSwap(_)))
        };
        let both = [(1, Some(0)), (2, Some(0))];
        assert!(bad(&mut d, &[], &both));
        assert!(bad(&mut d, &[gold], &[(1, Some(0))])); // RED unmapped
        assert!(bad(&mut d, &[gold], &[(1, Some(0)), (2, Some(1))])); // no second color
        assert!(bad(&mut d, &[gold], &[(1, Some(0)), (1, None)])); // INK twice
        assert!(bad(&mut d, &[gold], &[(1, Some(0)), (3, None)])); // no color 3
        // No room: refused before any slot is taken, saying what's needed.
        // (In order, gold takes INK's slot; the other 254 need new ones.)
        let before = d.palette().len();
        let many = vec![gold; 255];
        assert_eq!(
            d.swap_palette(&many, &both),
            Err(Error::SwapNeedsSlots {
                needed: 254,
                free: 253
            })
        );
        assert_eq!(d.palette().len(), before);
        // Not mid-edit.
        d.begin_edit().unwrap();
        assert_eq!(d.swap_palette(&[gold], &both), Err(Error::EditInProgress));
    }

    #[test]
    fn a_replacement_must_be_another_listed_color() {
        let mut d = doc();
        assert_eq!(d.remove_color_replacing(2, 2), Err(Error::NoSuchColor(2)));
        assert_eq!(d.remove_color_replacing(2, 9), Err(Error::NoSuchColor(9)));
        d.remove_color(1).unwrap();
        assert_eq!(d.remove_color_replacing(2, 1), Err(Error::NoSuchColor(1)));
        assert_eq!(d.remove_color_replacing(9, 2), Err(Error::NoSuchColor(9)));
    }

    #[test]
    fn color_at_reads_the_topmost_visible_layer() {
        let mut d = doc();
        dot(&mut d, 5, 5, 1);
        let top = d.add_layer().unwrap();
        dot(&mut d, 5, 5, 2);
        assert_eq!(d.color_at(5, 5), 2);
        d.set_layer_visible(top, false).unwrap();
        assert_eq!(d.color_at(5, 5), 1);
        assert_eq!(d.color_at(6, 5), TRANSPARENT);
        assert_eq!(d.color_at(-1, 5), TRANSPARENT);
        assert_eq!(d.color_at(100, 5), TRANSPARENT);
        // Hidden layers still count as "in use".
        assert!(d.color_in_use(2));
    }

    #[test]
    fn new_action_discards_only_its_own_chains_redo() {
        let mut d = doc();
        let layer = d.active_layer();
        dot(&mut d, 1, 1, 1);
        d.undo(Chain::Layer(layer)).unwrap(); // a redo entry on the layer
        d.set_color(1, RED).unwrap(); // palette action, different chain
        assert_eq!(d.history_lens(Chain::Layer(layer)), Some((0, 1)));
        assert_eq!(d.available_steps(Chain::Layer(layer)), (0, 1));
    }

    #[test]
    fn most_operations_wait_for_the_stroke_to_end() {
        let mut d = doc();
        d.begin_edit().unwrap();
        assert_eq!(d.undo(Chain::Palette), Err(Error::EditInProgress));
        assert_eq!(d.add_layer(), Err(Error::EditInProgress));
        assert_eq!(d.add_color(RED), Err(Error::EditInProgress));
        d.end_edit().unwrap();
        assert!(d.add_layer().is_ok());
    }

    #[test]
    fn drawing_with_a_missing_color_is_rejected() {
        let mut d = doc();
        d.begin_edit().unwrap();
        assert_eq!(d.set_pixel(0, 0, 9), Err(Error::NoSuchColor(9)));
    }

    #[test]
    fn composite_stacks_visible_layers_bottom_to_top() {
        let mut d = doc();
        dot(&mut d, 0, 0, 1); // ink on the bottom layer
        let top = d.add_layer().unwrap();
        dot(&mut d, 0, 0, 2); // red on top
        assert_eq!(&d.composite_rgba()[0..4], &[190, 50, 40, 255]);
        d.set_layer_visible(top, false).unwrap();
        assert_eq!(&d.composite_rgba()[0..4], &[34, 32, 52, 255]);
        // An untouched pixel stays transparent.
        assert_eq!(&d.composite_rgba()[4..8], &[0, 0, 0, 0]);
    }

    #[test]
    fn strokes_undo_and_cancel_report_dirty_tiles() {
        let mut d = doc(); // 100×80 → 2×2 tiles
        let id = d.active_layer();
        d.begin_edit().unwrap();
        d.draw_line((0, 0), (99, 0), 1).unwrap(); // tiles 0 and 1
        d.end_edit().unwrap();
        assert_eq!(d.take_dirty_tiles(), vec![(id, 0), (id, 1)]);
        assert!(d.take_dirty_tiles().is_empty());

        d.undo(Chain::Layer(id)).unwrap();
        assert_eq!(d.take_dirty_tiles(), vec![(id, 0), (id, 1)]);

        d.begin_edit().unwrap();
        d.set_pixel(70, 70, 1).unwrap(); // tile 3
        d.cancel_edit().unwrap();
        assert_eq!(d.take_dirty_tiles(), vec![(id, 3)]);
        assert_eq!(pixel(&d, id, 70, 70), 0);
    }

    #[test]
    fn cancelled_edits_and_edits_that_change_nothing_leave_no_history() {
        let mut d = doc();
        let layer = Chain::Layer(d.active_layer());
        let before = d.revision();
        d.begin_edit().unwrap();
        d.set_pixel(1, 1, 1).unwrap();
        d.cancel_edit().unwrap();
        d.begin_edit().unwrap();
        d.set_pixel(5, 5, 0).unwrap(); // erase where nothing is drawn
        assert!(!d.end_edit().unwrap());
        assert_eq!(d.history_lens(layer), Some((0, 0)));
        assert_eq!(d.revision(), before);

        // An edit that does change something is a step.
        d.begin_edit().unwrap();
        d.set_pixel(5, 5, 1).unwrap();
        assert!(d.end_edit().unwrap());
        assert_eq!(d.history_lens(layer), Some((1, 0)));
    }

    #[test]
    fn versions_change_with_palette_and_layer_list() {
        let mut d = doc();
        let (p, l) = (d.palette_version(), d.layers_version());
        dot(&mut d, 0, 0, 1); // pixels only
        assert_eq!((d.palette_version(), d.layers_version()), (p, l));

        d.set_color(1, RED).unwrap();
        assert_ne!(d.palette_version(), p);
        let p = d.palette_version();
        d.undo(Chain::Palette).unwrap();
        assert_ne!(d.palette_version(), p);

        let id = d.add_layer().unwrap();
        assert_ne!(d.layers_version(), l);
        let l = d.layers_version();
        d.set_layer_visible(id, true).unwrap(); // already visible: no change
        assert_eq!(d.layers_version(), l);
        d.set_layer_visible(id, false).unwrap();
        assert_ne!(d.layers_version(), l);
    }

    #[test]
    fn hidden_layers_cannot_be_drawn_on() {
        let mut d = doc();
        let id = d.active_layer();
        d.set_layer_visible(id, false).unwrap();
        let before = d.revision();
        // Neither a pixel edit nor a brush stroke can start, and nothing
        // about the document changes (it can still be edited after).
        assert_eq!(d.begin_edit(), Err(Error::LayerHidden(LayerAction::Draw)));
        assert_eq!(
            d.begin_stroke(&round_brush(6.0), 1, 0),
            Err(Error::LayerHidden(LayerAction::Draw))
        );
        let refused = d.begin_stroke(&round_brush(6.0), TRANSPARENT, 0);
        assert_eq!(refused, Err(Error::LayerHidden(LayerAction::Erase)));
        assert_eq!(
            refused.unwrap_err().to_string(),
            "can't erase, selected layer is hidden"
        );
        assert!(!d.is_editing());
        assert_eq!(d.revision(), before);
        // Shown again, it can.
        d.set_layer_visible(id, true).unwrap();
        dot(&mut d, 3, 4, 1);
        assert_eq!(pixel(&d, id, 3, 4), 1);
    }

    #[test]
    fn hidden_layers_cannot_be_undone_or_redone() {
        let mut d = doc();
        let id = d.active_layer();
        dot(&mut d, 1, 1, 1);
        dot(&mut d, 2, 2, 1);
        d.undo(drawing(&d)).unwrap(); // one to undo, one to redo
        assert_eq!(d.available_steps(drawing(&d)), (1, 1));
        d.set_layer_visible(id, false).unwrap();
        // Nothing can be undone or redone, and trying changes nothing.
        assert_eq!(d.available_steps(drawing(&d)), (0, 0));
        assert_eq!(
            d.undo(drawing(&d)),
            Err(Error::LayerHidden(LayerAction::Undo))
        );
        assert_eq!(
            d.redo(drawing(&d)),
            Err(Error::LayerHidden(LayerAction::Redo))
        );
        assert_eq!(pixel(&d, id, 1, 1), 1);
        assert_eq!(pixel(&d, id, 2, 2), 0);
        assert_eq!(d.history_lens(Chain::Layer(id)), Some((1, 1))); // kept
        // Shown again, both work.
        d.set_layer_visible(id, true).unwrap();
        assert!(d.redo(drawing(&d)).unwrap());
        assert!(d.undo(drawing(&d)).unwrap() && d.undo(drawing(&d)).unwrap());
        assert_eq!(pixel(&d, id, 1, 1), 0);
    }

    #[test]
    fn a_fully_locked_layer_refuses_every_change_to_its_pixels() {
        let mut d = doc();
        let id = d.active_layer();
        dot(&mut d, 1, 1, 1);
        dot(&mut d, 2, 2, 1);
        d.undo(drawing(&d)).unwrap(); // one to undo, one to redo
        d.set_layer_lock(id, Lock::Full).unwrap();
        let before = d.revision();
        let locked = |action| Error::LayerLocked(action, Lock::Full);
        assert_eq!(d.begin_edit(), Err(locked(LayerAction::Draw)));
        assert_eq!(
            d.begin_stroke(&round_brush(6.0), 1, 0),
            Err(locked(LayerAction::Draw))
        );
        assert_eq!(
            d.begin_stroke(&round_brush(6.0), TRANSPARENT, 0),
            Err(locked(LayerAction::Erase))
        );
        assert_eq!(d.available_steps(drawing(&d)), (0, 0));
        assert_eq!(d.undo(drawing(&d)), Err(locked(LayerAction::Undo)));
        assert_eq!(d.redo(drawing(&d)), Err(locked(LayerAction::Redo)));
        assert_eq!(
            d.undo(drawing(&d)).unwrap_err().to_string(),
            "can't undo, selected layer is locked"
        );
        assert!(!d.is_editing());
        assert_eq!(d.revision(), before);
        assert_eq!(pixel(&d, id, 1, 1), 1);
        // The layer list still works on it (renaming, here), and unlocked,
        // everything is allowed again.
        d.rename_layer(id, "ink".into()).unwrap();
        d.set_layer_lock(id, Lock::None).unwrap();
        assert!(d.redo(drawing(&d)).unwrap());
        dot(&mut d, 3, 3, 1);
        assert_eq!(pixel(&d, id, 3, 3), 1);
    }

    #[test]
    fn an_alpha_locked_layer_recolors_and_undoes_only_what_keeps_its_paint() {
        let mut d = doc();
        let id = d.active_layer();
        dot(&mut d, 1, 1, 1); // paint where there was none
        d.set_layer_lock(id, Lock::Alpha).unwrap();
        // Undoing that would remove paint: refused, and so shown as none.
        assert_eq!(d.available_steps(drawing(&d)), (0, 0));
        assert_eq!(
            d.undo(drawing(&d)),
            Err(Error::LayerLocked(LayerAction::Undo, Lock::Alpha))
        );
        // Strokes recolor the paint there and add none.
        let mut brush = round_brush(9.0);
        brush.pixel_perfect = false;
        d.begin_stroke(&brush, 2, 0).unwrap();
        d.add_samples(&[pen(1.5, 1.5)]).unwrap();
        assert!(d.end_stroke().unwrap());
        assert_eq!(pixel(&d, id, 1, 1), 2);
        assert_eq!(pixel(&d, id, 2, 1), 0);
        // Erasing is refused, and says why.
        let refused = d.begin_stroke(&brush, TRANSPARENT, 0).unwrap_err();
        assert_eq!(refused, Error::LayerLocked(LayerAction::Erase, Lock::Alpha));
        assert_eq!(
            refused.to_string(),
            "can't erase, selected layer is alpha-locked"
        );
        // The recolor undoes and redoes; the first dot still can't be undone.
        // (Under an alpha lock, only the next step is counted.)
        assert_eq!(d.available_steps(drawing(&d)), (1, 0));
        assert!(d.undo(drawing(&d)).unwrap());
        assert_eq!(pixel(&d, id, 1, 1), 1);
        assert_eq!(d.available_steps(drawing(&d)), (0, 1));
        assert_eq!(
            d.undo(drawing(&d)).unwrap_err().to_string(),
            "can't undo, it would add or remove paint on an alpha-locked layer"
        );
        assert!(d.redo(drawing(&d)).unwrap());
        assert_eq!(pixel(&d, id, 1, 1), 2);
    }

    #[test]
    fn an_alpha_lock_refuses_redoing_paint_and_erasing_pixels() {
        let mut d = doc();
        let id = d.active_layer();
        dot(&mut d, 1, 1, 1);
        d.undo(drawing(&d)).unwrap(); // the dot, waiting to be redone
        d.set_layer_lock(id, Lock::Alpha).unwrap();
        // Redoing it would add paint: refused, and so shown as none.
        assert_eq!(d.available_steps(drawing(&d)), (0, 0));
        assert_eq!(
            d.redo(drawing(&d)),
            Err(Error::LayerLocked(LayerAction::Redo, Lock::Alpha))
        );
        assert_eq!(pixel(&d, id, 1, 1), 0);
        // With the dot back, single pixels and lines can't erase it either,
        // but can still recolor it.
        d.set_layer_lock(id, Lock::None).unwrap();
        d.redo(drawing(&d)).unwrap();
        d.set_layer_lock(id, Lock::Alpha).unwrap();
        d.begin_edit().unwrap();
        let erase = || Err(Error::LayerLocked(LayerAction::Erase, Lock::Alpha));
        assert_eq!(d.set_pixel(1, 1, TRANSPARENT), erase());
        assert_eq!(d.draw_line((0, 1), (3, 1), TRANSPARENT), erase());
        d.set_pixel(1, 1, 2).unwrap();
        assert!(d.end_edit().unwrap());
        assert_eq!(pixel(&d, id, 1, 1), 2);
    }

    #[test]
    fn an_alpha_lock_counts_a_color_replaced_by_transparency_as_empty() {
        // Pixels of a color replaced by transparency keep their index but
        // show nothing: under an alpha lock they're empty (owner,
        // 2026-12-28), and that follows the palette as it changes.
        let mut d = doc();
        let id = d.active_layer();
        dot(&mut d, 3, 1, 2); // red: paint throughout
        dot(&mut d, 1, 1, 1); // ink: about to show nothing
        d.set_layer_lock(id, Lock::Alpha).unwrap();
        // Undoing the ink dot would remove paint: refused.
        assert_eq!(d.available_steps(drawing(&d)), (0, 0));

        // Ink replaced by transparency: the dot shows nothing, so undoing it
        // changes no paint and is allowed (the kept answer, worked out
        // under the old palette, is worked out again).
        d.remove_color_replacing(1, TRANSPARENT).unwrap();
        let gold = d.add_color(Rgb::new(220, 170, 40)).unwrap();
        assert_eq!(d.available_steps(drawing(&d)), (1, 0));

        // A stroke over both recolors only what shows: the red dot.
        let mut brush = round_brush(9.0);
        brush.pixel_perfect = false;
        d.begin_stroke(&brush, gold, 0).unwrap();
        d.add_samples(&[pen(2.5, 1.5)]).unwrap();
        assert!(d.end_stroke().unwrap());
        assert_eq!(pixel(&d, id, 3, 1), gold);
        assert_eq!(pixel(&d, id, 1, 1), 1, "shows nothing: left alone");
        assert_eq!(pixel(&d, id, 2, 1), 0);
        // Painting with the replaced color shows nothing: it's erasing.
        let erase = || Err(Error::LayerLocked(LayerAction::Erase, Lock::Alpha));
        assert_eq!(d.begin_stroke(&brush, 1, 0), erase());
        d.begin_edit().unwrap();
        assert_eq!(d.set_pixel(3, 1, 1), erase());
        assert!(!d.end_edit().unwrap());

        // The stroke undoes, and so does the ink dot; the red one can't.
        assert!(d.undo(drawing(&d)).unwrap());
        assert!(d.undo(drawing(&d)).unwrap());
        assert_eq!(pixel(&d, id, 1, 1), 0);
        assert_eq!(d.available_steps(drawing(&d)), (0, 1));

        // Ink back (its removal undone, on the palette's chain): redoing
        // the ink dot would add paint again, so it's refused again.
        assert!(d.undo(Chain::Palette).unwrap()); // gold's add
        assert!(d.undo(Chain::Palette).unwrap()); // ink's removal
        assert!(d.palette().slot(1).unwrap().listed);
        assert_eq!(d.available_steps(drawing(&d)), (0, 0));
    }

    #[test]
    fn an_alpha_lock_leaves_a_replaced_color_alone_in_a_tile_of_its_own() {
        // The replaced-color dot alone in its tile: undoing it compares an
        // empty tile with one that only shows nothing, and pixels and lines
        // drawn over it must leave it alone. (The test above shares a tile
        // with paint, and recolors with a stroke.)
        let mut d = doc();
        let id = d.active_layer();
        dot(&mut d, 1, 1, 1); // ink, in a tile that was empty
        d.set_layer_lock(id, Lock::Alpha).unwrap();
        d.remove_color_replacing(1, TRANSPARENT).unwrap();
        assert_eq!(d.available_steps(drawing(&d)), (1, 0));
        d.begin_edit().unwrap();
        d.set_pixel(1, 1, 2).unwrap();
        d.draw_line((0, 1), (3, 1), 2).unwrap();
        assert!(!d.end_edit().unwrap());
        assert_eq!(pixel(&d, id, 1, 1), 1, "shows nothing: left alone");
    }

    #[test]
    fn alpha_locked_pixel_perfect_strokes_recolor_just_what_they_would_unlocked() {
        // A pixel-perfect stroke takes back the corner pixels of its path
        // by writing what was there before. Under an alpha lock, that must
        // still only recolor: inside the paint the stroke ends up exactly as
        // it would unlocked, and outside it nothing is painted, corners
        // included.
        let block = |d: &mut Document| {
            d.begin_edit().unwrap();
            for y in 5..15 {
                d.draw_line((0, y), (19, y), 1).unwrap();
            }
            d.end_edit().unwrap();
        };
        let stroke = |d: &mut Document| {
            let brush = round_brush(1.0);
            assert!(brush.pixel_perfect);
            d.begin_stroke(&brush, 2, 0).unwrap();
            d.add_samples(&[pen(3.5, 3.5), pen(30.5, 20.5)]).unwrap();
            d.end_stroke().unwrap();
        };
        let (mut free, mut locked) = (doc(), doc());
        block(&mut free);
        block(&mut locked);
        locked
            .set_layer_lock(locked.active_layer(), Lock::Alpha)
            .unwrap();
        stroke(&mut free);
        stroke(&mut locked);
        let (f, l) = (free.active_layer(), locked.active_layer());
        let mut recolored = 0;
        for y in 0..30 {
            for x in 0..40 {
                let in_block = x < 20 && (5..15).contains(&y);
                let expected = if in_block { pixel(&free, f, x, y) } else { 0 };
                assert_eq!(pixel(&locked, l, x, y), expected, "({x}, {y})");
                recolored += (in_block && expected == 2) as usize;
            }
        }
        assert!(recolored > 0, "the stroke should cross the block");
        assert_ne!(pixel(&free, f, 30, 20), 0, "and leave it, unlocked");
    }

    #[test]
    fn a_hidden_locked_layer_says_it_is_hidden() {
        // Hidden is checked first: it's what the user can't see, so it's
        // the reason worth giving.
        let mut d = doc();
        let id = d.active_layer();
        dot(&mut d, 1, 1, 1);
        d.set_layer_lock(id, Lock::Full).unwrap();
        d.set_layer_visible(id, false).unwrap();
        assert_eq!(d.begin_edit(), Err(Error::LayerHidden(LayerAction::Draw)));
        assert_eq!(
            d.undo(drawing(&d)),
            Err(Error::LayerHidden(LayerAction::Undo))
        );
    }

    #[test]
    fn a_layer_drawn_on_keeps_its_lock_until_the_stroke_ends() {
        let mut d = doc();
        let id = d.active_layer();
        let other = d.add_layer().unwrap();
        d.select_layer(id).unwrap();
        d.begin_edit().unwrap();
        assert_eq!(d.set_layer_lock(id, Lock::Full), Err(Error::EditInProgress));
        d.set_layer_lock(other, Lock::Full).unwrap(); // another layer: fine
        d.end_edit().unwrap();
        let before = d.revision();
        d.set_layer_lock(id, Lock::Alpha).unwrap();
        assert_ne!(d.revision(), before, "a lock is saved, so it's a change");
        assert_eq!(d.layer(id).unwrap().lock(), Lock::Alpha);
        assert_eq!(
            d.history_lens(Chain::Layers),
            Some((1, 0)),
            "not in history"
        );
    }

    #[test]
    fn a_hidden_layer_leaves_palette_and_layer_list_undo_alone() {
        // Only the hidden layer's own history is locked: the palette and the
        // layer list are what the user sees, so their undo and redo work.
        let mut d = doc();
        let hidden = d.active_layer();
        let other = d.add_layer().unwrap();
        d.select_layer(hidden).unwrap();
        d.set_layer_visible(hidden, false).unwrap();

        d.set_color(1, RED).unwrap();
        assert_eq!(d.available_steps(Chain::Palette), (1, 0));
        assert!(d.undo(Chain::Palette).unwrap());
        assert_eq!(d.palette().color(1), Some(INK));

        d.rename_layer(other, "sky".into()).unwrap();
        assert_eq!(d.available_steps(Chain::Layers).0, 2); // the add, and the rename
        assert!(d.undo(Chain::Layers).unwrap());
        assert_eq!(d.layer(other).unwrap().name(), "Layer 2");

        // On the hidden layer's own chain, a refusal changes nothing.
        let before = d.revision();
        assert!(d.undo(Chain::Layer(hidden)).is_err());
        assert_eq!(d.revision(), before);
    }

    #[test]
    fn the_layer_being_drawn_on_cannot_be_hidden() {
        let mut d = doc();
        let bottom = d.active_layer();
        let top = d.add_layer().unwrap();
        d.begin_stroke(&round_brush(6.0), 1, 0).unwrap();
        assert_eq!(d.set_layer_visible(top, false), Err(Error::EditInProgress));
        assert!(d.layer(top).unwrap().visible());
        // Other layers can be hidden mid-stroke, and the stroke goes on.
        d.set_layer_visible(bottom, false).unwrap();
        d.add_samples(&[pen(10.0, 10.0)]).unwrap();
        assert!(d.end_stroke().unwrap());
        assert_eq!(pixel(&d, top, 10, 10), 1);
    }

    #[test]
    fn revision_moves_on_saveable_changes_only() {
        let mut d = doc();
        let r0 = d.revision();
        d.begin_edit().unwrap();
        d.set_pixel(0, 0, 1).unwrap();
        assert_eq!(d.revision(), r0); // mid-stroke: nothing to save yet
        d.end_edit().unwrap();
        let r1 = d.revision();
        assert_ne!(r1, r0);

        d.begin_edit().unwrap();
        d.set_pixel(0, 0, 1).unwrap(); // same color: a no-op stroke
        d.end_edit().unwrap();
        assert_eq!(d.revision(), r1);

        d.undo(drawing(&d)).unwrap();
        assert_ne!(d.revision(), r1);
        let r2 = d.revision();
        d.set_color(2, INK).unwrap();
        assert_ne!(d.revision(), r2);
    }

    #[test]
    fn reselecting_the_active_layer_is_not_a_change() {
        let mut d = doc();
        let id = d.active_layer();
        let r = d.revision();
        d.select_layer(id).unwrap(); // already active
        assert_eq!(d.revision(), r);
        d.rename_layer(id, "Layer 1".into()).unwrap(); // same name
        assert_eq!(d.revision(), r);
    }

    #[test]
    fn layer_names_are_length_limited() {
        let mut d = doc();
        let id = d.active_layer();
        assert!(d.rename_layer(id, "é".repeat(128)).is_ok()); // 256 bytes
        assert_eq!(d.rename_layer(id, "x".repeat(257)), Err(Error::NameTooLong));
    }

    #[test]
    fn layer_count_is_capped() {
        let mut d = Document::new(8, 8, &[INK]).unwrap();
        for _ in 1..MAX_LAYERS {
            d.add_layer().unwrap();
        }
        assert_eq!(d.add_layer(), Err(Error::TooManyLayers));
        assert_eq!(d.layers().len(), MAX_LAYERS);
    }

    #[test]
    fn layer_ids_never_wrap_around() {
        let mut d = doc();
        d.next_layer_id = u32::MAX;
        assert_eq!(d.add_layer(), Err(Error::LayerIdsExhausted));
        assert_eq!(d.layers().len(), 1); // nothing changed
    }

    fn round_brush(size: f64) -> Brush {
        Brush::from_json(&format!(
            r#"{{"tip":[{{"x":0,"y":0,"radius":0.5}}],"size":{size}}}"#
        ))
        .unwrap()
    }

    fn pen(x: f64, y: f64) -> Sample {
        Sample {
            x,
            y,
            pressure: 1.0,
            rotation: 0.0,
            time: 0.0,
        }
    }

    #[test]
    fn a_brush_stroke_is_one_undo_step() {
        let mut d = doc();
        let layer = d.active_layer();
        d.begin_stroke(&round_brush(6.0), 2, 0).unwrap();
        d.add_samples(&[pen(10.0, 10.0), pen(30.0, 12.0)]).unwrap();
        d.add_samples(&[pen(50.0, 40.0)]).unwrap();
        assert!(d.end_stroke().unwrap());
        assert_eq!(pixel(&d, layer, 30, 12), 2);
        assert_eq!(d.history_lens(Chain::Layer(layer)), Some((1, 0)));
        d.undo(Chain::Layer(layer)).unwrap();
        assert_eq!(pixel(&d, layer, 30, 12), 0);
    }

    #[test]
    fn cancelling_a_stroke_leaves_no_trace() {
        let mut d = doc();
        let layer = d.active_layer();
        d.begin_stroke(&round_brush(6.0), 1, 0).unwrap();
        d.add_samples(&[pen(10.0, 10.0), pen(40.0, 10.0)]).unwrap();
        d.cancel_stroke().unwrap();
        assert_eq!(pixel(&d, layer, 20, 10), 0);
        assert_eq!(d.history_lens(Chain::Layer(layer)), Some((0, 0)));
        assert_eq!(
            d.add_samples(&[pen(1.0, 1.0)]),
            Err(Error::NoStrokeInProgress)
        );
    }

    #[test]
    fn strokes_follow_the_edit_rules() {
        let mut d = doc();
        assert_eq!(d.end_stroke(), Err(Error::NoStrokeInProgress));
        assert_eq!(
            d.begin_stroke(&round_brush(6.0), 9, 0),
            Err(Error::NoSuchColor(9))
        );
        d.begin_stroke(&round_brush(6.0), 1, 0).unwrap();
        assert_eq!(
            d.begin_stroke(&round_brush(6.0), 1, 0),
            Err(Error::EditInProgress)
        );
        assert_eq!(d.to_bytes(), Err(Error::EditInProgress)); // no saving mid-stroke
        assert_eq!(d.end_edit(), Err(Error::StrokeInProgress)); // use end_stroke
        assert_eq!(d.set_pixel(1, 1, 1), Err(Error::StrokeInProgress));
        assert_eq!(d.draw_line((0, 0), (5, 5), 1), Err(Error::StrokeInProgress));
        // A stroke entirely off the canvas paints nothing and records nothing.
        d.add_samples(&[pen(-500.0, -500.0)]).unwrap();
        assert!(!d.end_stroke().unwrap());
        assert_eq!(d.available_steps(drawing(&d)), (0, 0));
    }

    #[test]
    fn thumbnails_sample_the_visible_picture() {
        let mut d = Document::new(300, 120, &[RED]).unwrap();
        dot(&mut d, 0, 0, 1);
        dot(&mut d, 150, 60, 1);
        // 300 wide into 128: every 3rd pixel, giving 100 × 40.
        assert_eq!(d.thumbnail_size(128), (100, 40));
        let t = d.thumbnail_rgba(128);
        assert_eq!(t.len(), 100 * 40 * 4);
        assert_eq!(&t[0..4], &[190, 50, 40, 255]); // (0, 0)
        let o = (20 * 100 + 50) * 4; // document (150, 60)
        assert_eq!(&t[o..o + 4], &[190, 50, 40, 255]);
        assert_eq!(t[7], 0); // (3, 0): unpainted, transparent
        // One-pixel lines off the sampling grid still show (any paint in a
        // 3 × 3 block shows in its thumbnail pixel).
        let mut lines = Document::new(300, 120, &[RED]).unwrap();
        lines.begin_edit().unwrap();
        lines.draw_line((0, 1), (299, 1), 1).unwrap(); // row 1: block row 0
        lines.draw_line((5, 0), (5, 119), 1).unwrap(); // column 5: block column 1
        lines.end_edit().unwrap();
        let t = lines.thumbnail_rgba(128);
        assert!(
            (0..100).all(|tx| t[tx * 4 + 3] == 255),
            "the row shows across"
        );
        assert!(
            (0..40).all(|ty| t[(ty * 100 + 1) * 4 + 3] == 255),
            "the column shows down"
        );
        // A canvas already small enough keeps its size; a hidden layer shows nothing.
        let small = Document::new(16, 8, &[RED]).unwrap();
        assert_eq!(small.thumbnail_size(128), (16, 8));
        let layer = d.active_layer();
        d.set_layer_visible(layer, false).unwrap();
        assert!(d.thumbnail_rgba(128).iter().all(|&b| b == 0));
    }

    #[test]
    fn layer_thumbnails_show_one_layer_hidden_or_not() {
        let mut d = doc(); // 100×80
        let bottom = d.active_layer();
        dot(&mut d, 0, 0, 1);
        let top = d.add_layer().unwrap();
        dot(&mut d, 99, 79, 2);
        d.set_layer_visible(bottom, false).unwrap();
        // At max side 10: a 10×8 thumbnail, each pixel a 10×10 block.
        assert_eq!(d.thumbnail_size(10), (10, 8));
        let b = d.layer_thumbnail_rgba(bottom, 10).unwrap();
        assert_eq!(
            &b[..4],
            &[34, 32, 52, 255],
            "hidden, but its own thumbnail shows it"
        );
        assert_eq!(
            &b[b.len() - 4..],
            &[0, 0, 0, 0],
            "the top layer's paint isn't in it"
        );
        let t = d.layer_thumbnail_rgba(top, 10).unwrap();
        assert_eq!(&t[..4], &[0, 0, 0, 0]);
        assert_eq!(&t[t.len() - 4..], &[190, 50, 40, 255]);
        assert_eq!(
            d.layer_thumbnail_rgba(LayerId(99), 10),
            Err(Error::NoSuchLayer(LayerId(99)))
        );
    }

    #[test]
    fn a_layers_raster_version_changes_with_its_pixels_only() {
        let mut d = doc();
        let bottom = d.active_layer();
        let top = d.add_layer().unwrap();
        let version = |d: &Document, id| d.layer(id).unwrap().raster().version();
        let (b0, t0) = (version(&d, bottom), version(&d, top));
        dot(&mut d, 1, 1, 1); // on top
        assert_ne!(version(&d, top), t0);
        assert_eq!(version(&d, bottom), b0);
        let t1 = version(&d, top);
        d.undo(Chain::Layer(top)).unwrap();
        assert_ne!(version(&d, top), t1, "undo changes pixels too");
        // Selecting, hiding or renaming isn't a pixel change.
        let t2 = version(&d, top);
        d.set_layer_visible(top, false).unwrap();
        d.rename_layer(top, "x".into()).unwrap();
        assert_eq!(version(&d, top), t2);
    }

    #[test]
    fn palette_rgba_matches_palette() {
        let d = doc();
        let t = d.palette_rgba();
        assert_eq!(&t[0..4], &[0, 0, 0, 0]); // transparent
        assert_eq!(&t[4..8], &[34, 32, 52, 255]); // INK at index 1
        assert_eq!(&t[12..16], &[0, 0, 0, 0]); // index 3 doesn't exist
    }

    #[test]
    fn composite_handles_partial_edge_tiles() {
        // 100×80 → edge tiles are only partly on the canvas
        let mut d = doc();
        dot(&mut d, 99, 79, 2);
        let rgba = d.composite_rgba();
        let o = (79 * 100 + 99) * 4;
        assert_eq!(&rgba[o..o + 4], &[190, 50, 40, 255]);
    }

    // ----- layer groups ------------------------------------------------

    /// Each entry's id and group, bottom first: the list as groups see it.
    fn shape(d: &Document) -> Vec<(LayerId, Option<LayerId>)> {
        d.layers().iter().map(|l| (l.id(), l.parent())).collect()
    }

    /// `two_layers`, with the top one in a group of its own.
    fn grouped() -> (Document, LayerId, LayerId, LayerId) {
        let (mut d, bottom, top) = two_layers();
        let g = d.group_layer(top).unwrap();
        (d, bottom, top, g)
    }

    #[test]
    fn grouping_puts_a_layer_in_a_new_group_just_above_it() {
        let (mut d, bottom, top, g) = grouped();
        assert_eq!(shape(&d), [(bottom, None), (top, Some(g)), (g, None)]);
        let group = d.layer(g).unwrap();
        assert!(group.is_group());
        assert_eq!(group.name(), format!("Group {}", g.0));
        assert_eq!(d.active_layer(), top, "the layer stays selected");
        // One step: undo takes the group away, the layer back out.
        assert!(d.undo(Chain::Layers).unwrap());
        assert_eq!(shape(&d), [(bottom, None), (top, None)]);
        assert!(d.redo(Chain::Layers).unwrap());
        assert_eq!(shape(&d), [(bottom, None), (top, Some(g)), (g, None)]);
        // One level deep.
        assert_eq!(d.group_layer(top), Err(Error::GroupInGroup));
        assert_eq!(d.group_layer(g), Err(Error::GroupInGroup));
    }

    #[test]
    fn a_groups_visibility_and_lock_apply_to_its_layers() {
        let (mut d, _, top, g) = grouped();
        assert_eq!(d.color_at(2, 2), 2);
        d.set_layer_visible(g, false).unwrap();
        assert!(!d.is_shown(top));
        assert_eq!(d.color_at(2, 2), 1, "the layer below shows through");
        assert_eq!(d.begin_edit(), Err(Error::LayerHidden(LayerAction::Draw)));
        assert_eq!(d.available_steps(Chain::Layer(top)), (0, 0));
        d.set_layer_visible(g, true).unwrap();
        d.set_layer_lock(g, Lock::Full).unwrap();
        assert_eq!(
            d.begin_edit(),
            Err(Error::LayerLocked(LayerAction::Draw, Lock::Full))
        );
        assert_eq!(d.layer(top).unwrap().lock(), Lock::None, "its own stays");
        // The stronger lock applies: the group's alpha over none.
        d.set_layer_lock(g, Lock::Alpha).unwrap();
        d.begin_edit().unwrap();
        assert_eq!(
            d.set_pixel(5, 5, TRANSPARENT),
            Err(Error::LayerLocked(LayerAction::Erase, Lock::Alpha))
        );
        // Mid-stroke, the group can't change under the layer being drawn.
        assert_eq!(d.set_layer_visible(g, false), Err(Error::EditInProgress));
        assert_eq!(d.set_layer_lock(g, Lock::None), Err(Error::EditInProgress));
        d.end_edit().unwrap();
    }

    #[test]
    fn a_groups_thumbnail_flattens_its_switched_on_layers() {
        let (mut d, bottom, top, g) = grouped();
        // Bring the bottom layer in too: both layers are in the group.
        d.move_layer(bottom, 0, Some(g)).unwrap();
        // Max side 100 on the 100×80 canvas: full size, one pixel each.
        let px = |t: &[u8], x: usize, y: usize| t[(y * 100 + x) * 4..][..4].to_vec();
        let (ink, red) = ([34, 32, 52, 255], [190, 50, 40, 255]);
        let t = d.layer_thumbnail_rgba(g, 100).unwrap();
        assert_eq!(px(&t, 1, 1), ink, "the bottom layer's paint");
        assert_eq!(px(&t, 2, 2), red, "the top layer's paint over it");
        assert_eq!(px(&t, 3, 3), red);
        // The group's own eye doesn't matter (like any layer's preview)…
        d.set_layer_visible(g, false).unwrap();
        assert_eq!(d.layer_thumbnail_rgba(g, 100).unwrap(), t);
        // …but a layer inside that's switched off adds nothing.
        d.set_layer_visible(top, false).unwrap();
        let t = d.layer_thumbnail_rgba(g, 100).unwrap();
        assert_eq!(px(&t, 2, 2), ink, "the bottom layer shows through");
        assert_eq!(px(&t, 3, 3), [0; 4]);
    }

    #[test]
    fn a_selected_group_takes_new_layers_but_not_paint() {
        let (mut d, bottom, top, g) = grouped();
        d.select_layer(g).unwrap();
        assert_eq!(d.begin_edit(), Err(Error::GroupSelected(LayerAction::Draw)));
        assert_eq!(d.set_layer_reference(g, true), Err(Error::IsGroup));
        assert_eq!(d.split_layer_by_color(g), Err(Error::IsGroup));
        // A new layer goes in at the group's top; from inside it, beside.
        let new = d.add_layer().unwrap();
        assert_eq!(
            shape(&d),
            [(bottom, None), (top, Some(g)), (new, Some(g)), (g, None)]
        );
        d.select_layer(top).unwrap();
        let beside = d.add_layer().unwrap();
        assert_eq!(d.layer(beside).unwrap().parent(), Some(g));
    }

    #[test]
    fn layers_move_in_and_out_of_groups() {
        let (mut d, a, b, g) = grouped(); // a, b in g, g
        d.select_layer(g).unwrap();
        let c = d.add_layer().unwrap(); // in g, at its top
        let steps = d.history_lens(Chain::Layers).unwrap().0;
        d.move_layer(c, 3, None).unwrap(); // out, to the top
        assert_eq!(shape(&d), [(a, None), (b, Some(g)), (g, None), (c, None)]);
        let after = d.history_lens(Chain::Layers).unwrap().0;
        assert_eq!(after, steps + 1, "one step");
        // Back in, at the group's top (the group itself one up).
        d.move_layer(c, 2, Some(g)).unwrap();
        assert_eq!(
            shape(&d),
            [(a, None), (b, Some(g)), (c, Some(g)), (g, None)]
        );
        // In where it stands: at the group's bottom, just a new group.
        d.move_layer(a, 0, Some(g)).unwrap();
        assert_eq!(d.layer(a).unwrap().parent(), Some(g));
        // Apart from its group, or a group in a group: refused.
        let before = shape(&d);
        assert_eq!(d.move_layer(b, 1, None), Err(Error::InvalidPosition(1)));
        assert_eq!(d.move_layer(c, 3, Some(g)), Err(Error::InvalidPosition(3)));
        assert_eq!(d.move_layer(a, 1, Some(b)), Err(Error::NotAGroup));
        assert_eq!(shape(&d), before);
        // Each move undoes as one step.
        d.undo(Chain::Layers).unwrap();
        assert_eq!(d.layer(a).unwrap().parent(), None);
        d.undo(Chain::Layers).unwrap();
        assert_eq!(shape(&d), [(a, None), (b, Some(g)), (g, None), (c, None)]);
    }

    #[test]
    fn a_group_moves_with_its_layers() {
        let (mut d, a, b, g) = grouped();
        d.select_layer(a).unwrap();
        let x = d.add_layer().unwrap(); // a, x, b in g, g
        let y = d.duplicate_layer(g).unwrap(); // and above, a copy
        let b2 = d.layers()[4].id();
        assert_eq!(
            shape(&d),
            [
                (a, None),
                (x, None),
                (b, Some(g)),
                (g, None),
                (b2, Some(y)),
                (y, None)
            ]
        );
        // The copy group down to the bottom: its top at 1.
        d.move_layer(y, 1, None).unwrap();
        assert_eq!(
            shape(&d),
            [
                (b2, Some(y)),
                (y, None),
                (a, None),
                (x, None),
                (b, Some(g)),
                (g, None)
            ]
        );
        // And the first group to the bottom, past it.
        d.move_layer(g, 1, None).unwrap();
        assert_eq!(d.layers()[1].id(), g);
        assert_eq!(d.layers()[3].id(), y);
        // Between another group's layers, or into a group: refused.
        assert!(d.move_layer(g, 4, None).is_ok(), "past a lone layer");
        assert_eq!(d.move_layer(g, 1, Some(y)), Err(Error::GroupInGroup));
        // A group's whole move is one step.
        d.undo(Chain::Layers).unwrap();
        d.undo(Chain::Layers).unwrap();
        d.undo(Chain::Layers).unwrap();
        assert_eq!(d.layers()[5].id(), y);
    }

    #[test]
    fn deleting_a_group_takes_its_layers_with_it() {
        let (mut d, bottom, top, g) = grouped();
        d.select_layer(g).unwrap();
        d.delete_layer(g).unwrap();
        assert_eq!(shape(&d), [(bottom, None)]);
        assert_eq!(d.active_layer(), bottom);
        d.undo(Chain::Layers).unwrap();
        assert_eq!(shape(&d), [(bottom, None), (top, Some(g)), (g, None)]);
        assert_eq!(d.history_lens(Chain::Layer(top)), Some((2, 0)));
        // Not if no layer would be left.
        d.delete_layer(bottom).unwrap();
        assert_eq!(d.delete_layer(g), Err(Error::LastLayer));
    }

    #[test]
    fn duplicating_a_group_copies_it_and_its_layers() {
        let (mut d, bottom, top, g) = grouped();
        d.rename_layer(g, "Ink".into()).unwrap();
        d.set_group_folded(g, true).unwrap();
        let copy = d.duplicate_layer(g).unwrap();
        let top2 = d.layers()[3].id();
        assert_eq!(
            shape(&d),
            [
                (bottom, None),
                (top, Some(g)),
                (g, None),
                (top2, Some(copy)),
                (copy, None)
            ]
        );
        let c = d.layer(copy).unwrap();
        assert_eq!(
            (c.name(), c.is_group(), c.folded()),
            ("Ink copy", true, true)
        );
        assert_eq!(d.layer(top2).unwrap().name(), d.layer(top).unwrap().name());
        assert_eq!(pixel(&d, top2, 3, 3), 2);
        assert_eq!(d.active_layer(), copy);
        d.undo(Chain::Layers).unwrap();
        assert_eq!(d.layers().len(), 3, "one step");
    }

    #[test]
    fn merging_a_group_flattens_its_layers() {
        let (mut d, bottom, top, g) = grouped();
        d.select_layer(top).unwrap();
        let under = d.add_layer().unwrap();
        d.move_layer(under, 1, Some(g)).unwrap(); // bottom, under, top in g, g
        dot(&mut d, 4, 4, 1);
        dot(&mut d, 3, 3, 1); // under top's 2 here
        d.rename_layer(g, "Ink".into()).unwrap();
        d.set_layer_lock(g, Lock::Alpha).unwrap();
        let merged = d.merge_layer_down(g).unwrap();
        assert_eq!(shape(&d), [(bottom, None), (merged, None)]);
        let m = d.layer(merged).unwrap();
        assert_eq!((m.name(), m.is_group()), ("Ink", false));
        assert_eq!(m.lock(), Lock::Alpha, "the group's lock holds it still");
        assert_eq!(
            [(2, 2), (3, 3), (4, 4), (1, 1)].map(|(x, y)| pixel(&d, merged, x, y)),
            [2, 2, 1, 0],
            "the group's layers as they stack, without the one below"
        );
        d.undo(Chain::Layers).unwrap();
        assert_eq!(d.layers().len(), 4, "one step");
        // Refused hidden, with a hidden layer in it, or empty.
        d.set_layer_visible(under, false).unwrap();
        assert_eq!(d.merge_layer_down(g), Err(Error::HiddenInGroup));
        d.set_layer_visible(g, false).unwrap();
        assert_eq!(
            d.merge_layer_down(g),
            Err(Error::LayerHidden(LayerAction::MergeDown))
        );
        d.set_layer_visible(g, true).unwrap();
        d.move_layer(under, 3, None).unwrap();
        d.move_layer(top, 3, None).unwrap();
        assert_eq!(d.merge_layer_down(g), Err(Error::EmptyGroup));
    }

    #[test]
    fn merging_down_stays_inside_a_group() {
        let (mut d, _, top, g) = grouped();
        // Its group's bottom layer has nothing below in the group.
        assert_eq!(d.merge_layer_down(top), Err(Error::NoLayerBelow));
        let upper = d.add_layer().unwrap();
        dot(&mut d, 4, 4, 1);
        let merged = d.merge_layer_down(upper).unwrap();
        assert_eq!(d.layer(merged).unwrap().parent(), Some(g));
        // Onto a group: refused.
        d.select_layer(g).unwrap();
        let above = d.add_layer().unwrap();
        d.move_layer(above, 3, None).unwrap();
        assert_eq!(d.merge_layer_down(above), Err(Error::LayerBelowIsGroup));
        // A group's lock applies to the layer below.
        d.set_layer_lock(g, Lock::Alpha).unwrap();
        d.select_layer(merged).unwrap();
        let x = d.add_layer().unwrap();
        assert_eq!(
            d.merge_layer_down(x),
            Err(Error::LayerBelowLocked(Lock::Alpha))
        );
    }

    #[test]
    fn ungrouping_leaves_the_layers_in_place() {
        let (mut d, bottom, top, g) = grouped();
        d.select_layer(g).unwrap();
        d.ungroup(g).unwrap();
        assert_eq!(shape(&d), [(bottom, None), (top, None)]);
        assert_eq!(d.active_layer(), top, "the group's top layer");
        d.undo(Chain::Layers).unwrap();
        assert_eq!(shape(&d), [(bottom, None), (top, Some(g)), (g, None)]);
        assert_eq!(d.ungroup(top), Err(Error::NotAGroup));
        assert_eq!(d.set_group_folded(top, true), Err(Error::NotAGroup));
    }

    #[test]
    fn colorize_preview_stays_in_the_lineart_group() {
        let (mut d, lines) = colorizing();
        d.cancel_colorize().unwrap();
        d.select_layer(lines).unwrap();
        let below = d.add_layer().unwrap();
        d.move_layer(below, 0, None).unwrap();
        let g = d.group_layer(lines).unwrap();
        d.move_layer(below, 0, Some(g)).unwrap(); // below, lines in g, g
        d.start_colorize().unwrap();
        let flats = d.layers()[1].id();
        assert_eq!(d.layer(flats).unwrap().role(), Role::Flats);
        assert_eq!(d.layer(flats).unwrap().parent(), Some(g));
        // A group holding a working layer stays: the session needs it.
        assert_eq!(d.delete_layer(g), Err(Error::WorkingLayer));
        assert_eq!(d.duplicate_layer(g), Err(Error::WorkingLayer));
        assert_eq!(d.ungroup(g), Err(Error::WorkingLayer));
        // Applying puts the result where the preview was: in the group,
        // which stays whole (and so the drawing saves and loads).
        let result = d.apply_colorize(ColorizeOptions::default()).unwrap();
        let after = shape(&d);
        assert_eq!(&after[..2], [(below, Some(g)), (result, Some(g))]);
        assert_eq!(&after[after.len() - 2..], [(lines, Some(g)), (g, None)]);
        Document::from_bytes(&d.to_bytes().unwrap()).unwrap();
        assert!(d.undo(Chain::Layers).unwrap());
        assert!(d.redo(Chain::Layers).unwrap());
        assert_eq!(shape(&d), after);
    }

    #[test]
    fn a_drawing_keeps_a_layer_of_pixels_through_colorize() {
        // The lineart alone in a group: with colorize on, deleting it would
        // leave only the group and working layers, which go on cancel.
        let (mut d, lines) = colorizing();
        let g = d.group_layer(lines).unwrap();
        assert_eq!(d.delete_layer(lines), Err(Error::LastLayer));
        d.cancel_colorize().unwrap();
        assert_eq!(shape(&d), [(lines, Some(g)), (g, None)]);
    }

    #[test]
    fn a_groups_alpha_lock_keeps_its_layers_to_recoloring() {
        let (mut d, _, top, g) = grouped(); // top has paint at (2,2) and (3,3)
        d.set_layer_lock(g, Lock::Alpha).unwrap();
        d.select_layer(top).unwrap();
        d.begin_edit().unwrap();
        d.set_pixel(2, 2, 1).unwrap(); // paint there: recolored
        d.set_pixel(10, 10, 1).unwrap(); // empty: stays empty
        d.end_edit().unwrap();
        let layer = d.layer(top).unwrap();
        assert_eq!(layer.raster().get(2, 2), 1);
        assert_eq!(layer.raster().get(10, 10), 0);
    }

    // ----- selection and transforms ---------------------------------------

    /// A document with an L of ink on Layer 1: (10, 10), (11, 10), (10, 11),
    /// and one red pixel at (40, 40) outside it.
    fn with_l() -> (Document, LayerId) {
        let mut d = doc();
        let id = d.active_layer();
        d.begin_edit().unwrap();
        for (x, y, c) in [(10, 10, 1), (11, 10, 1), (10, 11, 1), (40, 40, 2)] {
            d.set_pixel(x, y, c).unwrap();
        }
        d.end_edit().unwrap();
        (d, id)
    }

    /// The painted pixels of a layer, as (x, y, color).
    fn painted(d: &Document, id: LayerId) -> Vec<(u32, u32, u8)> {
        let mut out = Vec::new();
        for y in 0..d.height() {
            for x in 0..d.width() {
                let c = pixel(d, id, x, y);
                if c != 0 {
                    out.push((x, y, c));
                }
            }
        }
        out
    }

    fn shift(x: f64, y: f64) -> Affine {
        Affine {
            e: x,
            f: y,
            ..Affine::IDENTITY
        }
    }

    #[test]
    fn selections_combine_invert_and_are_never_empty() {
        let mut d = doc();
        assert!(d.selection().is_none());
        let v = d.selection_version();
        d.select_rect((0, 0), (4, 4), SelectMode::Replace).unwrap();
        d.select_rect((2, 2), (6, 6), SelectMode::Add).unwrap();
        assert_eq!(d.selection().unwrap().bounds(), Some((0, 0, 6, 6)));
        assert_ne!(d.selection_version(), v);
        d.select_rect((0, 0), (6, 6), SelectMode::Subtract).unwrap();
        assert!(d.selection().is_none(), "emptied: nothing selected");
        d.invert_selection().unwrap();
        assert_eq!(d.selection().unwrap().bounds(), Some((0, 0, 100, 80)));
        d.select_none().unwrap();
        d.select_polygon(&[(0.0, 0.0), (8.0, 0.0), (0.0, 8.0)], SelectMode::Replace)
            .unwrap();
        assert!(d.selection().unwrap().contains(1, 1));
        d.select_all().unwrap();
        assert_eq!(d.selection().unwrap().bounds(), Some((0, 0, 100, 80)));
        // The same again isn't a change: the version stays.
        let v = d.selection_version();
        d.select_all().unwrap();
        assert_eq!(d.selection_version(), v);
        // Not mid-edit.
        d.begin_edit().unwrap();
        assert_eq!(d.select_none(), Err(Error::EditInProgress));
    }

    #[test]
    fn a_transform_moves_whats_selected_as_one_undo_step() {
        let (mut d, id) = with_l();
        let steps = d.available_steps(drawing(&d));
        d.select_rect((10, 10), (12, 12), SelectMode::Replace)
            .unwrap();
        let rect = d.begin_transform().unwrap();
        assert_eq!(
            rect,
            Rect {
                x: 10,
                y: 10,
                width: 2,
                height: 2
            }
        );
        assert!(d.is_transforming() && d.is_editing());
        // Placed where it was: nothing changed yet.
        assert_eq!(pixel(&d, id, 10, 10), 1);
        // Moved, then moved again: the first placement doesn't linger.
        d.set_transform(shift(5.0, 0.0)).unwrap();
        d.set_transform(shift(20.0, 3.0)).unwrap();
        assert_eq!(
            painted(&d, id),
            [(30, 13, 1), (31, 13, 1), (30, 14, 1), (40, 40, 2)]
        );
        assert!(d.commit_transform().unwrap());
        assert!(!d.is_transforming() && !d.is_editing());
        // The selection went along.
        assert_eq!(d.selection().unwrap().bounds(), Some((30, 13, 2, 2)));
        // One step: undo puts the L back, and the selection with it (owner).
        assert_eq!(d.available_steps(drawing(&d)).0, steps.0 + 1);
        d.undo(drawing(&d)).unwrap();
        assert_eq!(
            painted(&d, id),
            [(10, 10, 1), (11, 10, 1), (10, 11, 1), (40, 40, 2)]
        );
        assert_eq!(d.selection().unwrap().bounds(), Some((10, 10, 2, 2)));
        // Redo moves both again, whatever was selected meanwhile.
        d.select_none().unwrap();
        d.redo(drawing(&d)).unwrap();
        assert_eq!(pixel(&d, id, 30, 13), 1);
        assert_eq!(d.selection().unwrap().bounds(), Some((30, 13, 2, 2)));
        // Other steps leave the selection alone.
        d.begin_edit().unwrap();
        d.set_pixel(0, 0, 1).unwrap();
        d.end_edit().unwrap();
        d.undo(drawing(&d)).unwrap();
        assert_eq!(d.selection().unwrap().bounds(), Some((30, 13, 2, 2)));
    }

    #[test]
    fn flips_and_quarter_turns_are_exact_and_scaling_is_nearest() {
        let (mut d, id) = with_l();
        d.select_rect((10, 10), (12, 12), SelectMode::Replace)
            .unwrap();
        d.begin_transform().unwrap();
        // Flip left to right about the box's middle (x = 11): x → 22 - x.
        let flip = Affine {
            a: -1.0,
            e: 22.0,
            ..Affine::IDENTITY
        };
        d.set_transform(flip).unwrap();
        let flipped = [(10, 10, 1), (11, 10, 1), (11, 11, 1), (40, 40, 2)];
        assert_eq!(painted(&d, id), flipped);
        // A quarter turn clockwise about (11, 11): (x, y) → (22 - y, x).
        let turn = Affine {
            a: 0.0,
            b: 1.0,
            c: -1.0,
            d: 0.0,
            e: 22.0,
            f: 0.0,
        };
        d.set_transform(turn).unwrap();
        assert_eq!(
            painted(&d, id),
            [(10, 10, 1), (11, 10, 1), (11, 11, 1), (40, 40, 2)]
        );
        // Twice the size from the box's corner: each pixel a 2×2 block, no
        // colors but the ones there were.
        let double = Affine {
            a: 2.0,
            d: 2.0,
            e: -10.0,
            f: -10.0,
            ..Affine::IDENTITY
        };
        d.set_transform(double).unwrap();
        let got = painted(&d, id);
        assert_eq!(got.len(), 4 * 3 + 1);
        assert!(got.iter().all(|&(_, _, c)| c == 1 || c == 2));
        assert_eq!(pixel(&d, id, 13, 11), 1, "(11, 10) doubled");
        assert_eq!(pixel(&d, id, 12, 12), 0, "(11, 11) was empty");
        // Cancel: all back, nothing recorded, the selection where it was.
        let steps = d.available_steps(drawing(&d));
        d.cancel_transform().unwrap();
        assert_eq!(
            painted(&d, id),
            [(10, 10, 1), (11, 10, 1), (10, 11, 1), (40, 40, 2)]
        );
        assert_eq!(d.available_steps(drawing(&d)), steps);
        assert_eq!(d.selection().unwrap().bounds(), Some((10, 10, 2, 2)));
    }

    #[test]
    fn transparent_lifted_pixels_leave_whats_under_them() {
        let (mut d, id) = with_l();
        // A box holding the L and its empty corner, moved over the red dot.
        d.select_rect((10, 10), (12, 12), SelectMode::Replace)
            .unwrap();
        d.begin_transform().unwrap();
        d.set_transform(shift(29.0, 29.0)).unwrap(); // (11, 11) → (40, 40)
        assert_eq!(pixel(&d, id, 40, 40), 2, "the empty corner didn't erase it");
        assert_eq!(pixel(&d, id, 39, 39), 1);
    }

    #[test]
    fn without_a_selection_the_whole_layer_moves() {
        let (mut d, id) = with_l();
        let rect = d.begin_transform().unwrap();
        assert_eq!(
            rect,
            Rect {
                x: 10,
                y: 10,
                width: 31,
                height: 31
            }
        );
        // Partly off the canvas: what's off is gone once committed.
        // (The red pixel at x 40 + 65 is past the 100-pixel width.)
        d.set_transform(shift(65.0, 0.0)).unwrap();
        d.commit_transform().unwrap();
        assert_eq!(painted(&d, id), [(75, 10, 1), (76, 10, 1), (75, 11, 1)]);
        assert!(d.selection().is_none(), "still nothing selected");
        // An empty layer has nothing to move.
        d.add_layer().unwrap();
        assert_eq!(d.begin_transform(), Err(Error::NothingToTransform));
    }

    #[test]
    fn transforms_refuse_locks_and_bad_maps_and_hold_off_other_edits() {
        let (mut d, id) = with_l();
        d.select_all().unwrap();
        for lock in [Lock::Full, Lock::Alpha] {
            d.set_layer_lock(id, lock).unwrap();
            assert_eq!(
                d.begin_transform(),
                Err(Error::LayerLocked(LayerAction::Transform, lock))
            );
        }
        // Unlocking keeps the selection (owner).
        d.set_layer_lock(id, Lock::None).unwrap();
        assert!(d.selection().is_some());
        assert_eq!(d.set_transform(shift(1.0, 0.0)), Err(Error::NoTransform));
        d.begin_transform().unwrap();
        let flat = Affine {
            a: 0.0,
            ..Affine::IDENTITY
        };
        assert_eq!(d.set_transform(flat), Err(Error::InvalidTransform));
        assert_eq!(d.set_pixel(0, 0, 1), Err(Error::TransformInProgress));
        assert_eq!(d.end_edit(), Err(Error::TransformInProgress));
        assert_eq!(d.select_none(), Err(Error::TransformInProgress));
        assert_eq!(d.add_layer(), Err(Error::TransformInProgress));
        assert!(d.undo(drawing(&d)).is_err());
        // Cancelling the edit cancels the transform.
        d.set_transform(shift(3.0, 3.0)).unwrap();
        d.cancel_edit().unwrap();
        assert!(!d.is_transforming());
        assert_eq!(pixel(&d, id, 10, 10), 1);
        // Moving back where it was changes nothing: no step.
        let steps = d.available_steps(drawing(&d));
        d.begin_transform().unwrap();
        d.set_transform(shift(3.0, 0.0)).unwrap();
        d.set_transform(Affine::IDENTITY).unwrap();
        assert!(!d.commit_transform().unwrap());
        assert_eq!(d.available_steps(drawing(&d)), steps);
    }
}
