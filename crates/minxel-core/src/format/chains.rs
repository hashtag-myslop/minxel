//! Encoding of the history chains: the `history.bin` entry of a `.minxel` file.
//!
//! Layout (integers are LEB128 varints; see `codec`). docs/file-format.md has
//! the same description for people writing other readers:
//!
//! ```text
//! history.bin  = palette chain, layers chain, layer count, one tile chain per live layer
//! chain        = undo stack, redo stack     (each: count, then entries in push
//!                                            order; the LAST entry is the one
//!                                            undo/redo applies next)
//! palette entry= count (1 to 255), then that many slot changes, each slot
//!                at most once (format version 7 on: before, one slot
//!                change and no count)
//! slot change  = slot index, r, g, b, listed, replacement
//!                (single bytes; replacement = 0 for none, or 1 then the
//!                 replacing index, 0 meaning transparent. Format version 2
//!                 on: version 1 changes end after `listed`)
//! layers entry = tag byte, then:
//!                  0 Insert: position, layer blob
//!                  1 Remove: position
//!                  2 Move:   from, to
//!                  3 Rename: position, name
//!                  4 Group:  count (1 or more), then that many entries,
//!                            each one of the above but a Group (never
//!                            nested). Format version 4 on.
//! tile entry   = count, (tile index, tile slot)…    (tile indices strictly increasing)
//! tile slot    = 0 (empty)  |  1 followed by 4096 palette-index bytes
//! layer blob   = id, name, visible, lock, flags, raster, tile chain
//!                (lock: a byte, 0 none, 1 alpha, 2 full. Format version 3
//!                 on: earlier blobs have none, and are unlocked)
//!                (flags: a byte, bit 0 a reference layer, bits 1-2 a
//!                 colorize role: 0 none, 1 hints, 2 blockers, 3 flats;
//!                 other bits are refused. Format version 5 on: earlier
//!                 blobs have none)
//! raster       = count, (tile index, 4096 bytes)…   (non-empty tiles only, increasing)
//! ```
//!
//! Entries are stored exactly as the engine keeps them in memory: each one
//! describes the change that undoing (or redoing) would apply, as explained in
//! the `history` module. Live layers' current pixels are not stored here; they
//! are the PNGs. Deleted layers have no PNG, so their pixels travel inside
//! their layer blob.
//!
//! Decoding charges its allocations to the load's memory `Budget` at their
//! real size before making them: lists as they actually grow (`push_charged`),
//! tiles, deleted layers' structs and tile tables, and names. It never
//! pre-allocates based on a count it hasn't verified.

use std::io::Write;
use std::mem::size_of;

use super::budget::Budget;
use super::codec::{Reader, Writer};
use crate::document::{Document, LayerOp, MAX_NAME_BYTES};
use crate::error::Error;
use crate::history::History;
use crate::layer::{Layer, LayerId, Lock, Role, TileEdit};
use crate::palette::{MAX_SLOTS, PaletteEdit, Rgb, Slot, SlotChange};
use crate::raster::{Raster, TILE_AREA, TILE_SIZE, Tile, TileSlot};

/// What the decoder needs to bound and validate what it reads.
pub(crate) struct Bounds {
    pub width: u32,
    pub height: u32,
    /// Tiles per row (canvas width / 64, rounded up).
    pub tiles_x: u32,
    /// Tiles per layer.
    pub tile_count: usize,
    /// Palette slots, including index 0. Every stored pixel must be below this.
    pub palette_len: usize,
    /// The file's format version, for entries whose layout has changed.
    pub version: u32,
}

impl Bounds {
    /// What one layer's tile table costs in memory: a slot per tile plus a
    /// dirty flag (see `Raster`).
    pub fn tile_table_bytes(&self) -> usize {
        self.tile_count * (size_of::<TileSlot>() + size_of::<bool>())
    }
}

/// The decoded chains, ready to be put into a `Document`.
pub(crate) struct Chains {
    pub palette: History<PaletteEdit>,
    pub layers: History<LayerOp>,
    /// One per live layer, in the manifest's (bottom-first) order.
    pub layer_histories: Vec<History<TileEdit>>,
}

const INSERT: u8 = 0;
const REMOVE: u8 = 1;
const MOVE: u8 = 2;
const RENAME: u8 = 3;
const BATCH: u8 = 4;
const SET_PARENT: u8 = 5;

/// A layer blob's flags byte (format version 5 on): bit 0, a reference
/// layer; bits 1 and 2, its colorize role (`Role::code`); from version 6,
/// bit 3 a layer group, bit 4 a group shown folded. The other bits are
/// kept for later marks and refused for now.
const REFERENCE: u8 = 1;
const ROLE_SHIFT: u8 = 1;
const GROUP: u8 = 1 << 3;
const FOLDED: u8 = 1 << 4;

/// The flags a file of `version` may set.
fn known_flags(version: u32) -> u8 {
    if version >= 6 { 0b1_1111 } else { 0b111 }
}

fn layer_flags(layer: &Layer) -> u8 {
    let mark = |on: bool, bit: u8| if on { bit } else { 0 };
    mark(layer.reference(), REFERENCE)
        | layer.role().code() << ROLE_SHIFT
        | mark(layer.is_group(), GROUP)
        | mark(layer.folded(), FOLDED)
}

/// A layer's group, as written: its id, or 0 for none (ids are positive).
fn parent_code(parent: Option<LayerId>) -> u64 {
    parent.map_or(0, |p| u64::from(p.0))
}

// ----- encoding ---------------------------------------------------------------
// Generic over `W: Write`, so the same code can write into a Vec (tests) or
// straight into a zip entry (saving).

/// Write `history.bin`: the palette chain, the layers chain, then each
/// layer's chain, in the layout described above.
///
/// With `keep_history` false, every chain is written empty: the same layout,
/// so files saved without history need nothing special to read.
pub(crate) fn encode<W: Write>(doc: &Document, out: W, keep_history: bool) -> std::io::Result<()> {
    let mut w = Writer::new(out);
    write_chain(
        &mut w,
        &doc.palette_history,
        keep_history,
        write_palette_edit,
    );
    write_chain(&mut w, &doc.layers_history, keep_history, write_layer_op);
    w.len(doc.layers.len());
    for layer in &doc.layers {
        write_chain(&mut w, layer.history(), keep_history, write_tile_edit);
    }
    w.finish().map(|_| ())
}

/// A chain is its undo stack then its redo stack. `entry` writes one entry.
/// (`impl Fn` means "any function or closure with this signature".) Without
/// `keep`, both stacks are written empty.
fn write_chain<W: Write, E>(
    w: &mut Writer<W>,
    history: &History<E>,
    keep: bool,
    entry: impl Fn(&mut Writer<W>, &E),
) {
    if !keep {
        w.len(0);
        w.len(0);
        return;
    }
    let (undo, redo) = history.stacks();
    for stack in [undo, redo] {
        w.len(stack.len());
        for e in stack {
            entry(w, e);
        }
    }
}

/// A palette entry: how many slot changes (version 7 on), then each.
fn write_palette_edit<W: Write>(w: &mut Writer<W>, edit: &PaletteEdit) {
    w.len(edit.changes().len());
    for change in edit.changes() {
        write_slot_change(w, change);
    }
}

fn write_slot_change<W: Write>(w: &mut Writer<W>, change: &SlotChange) {
    let Slot {
        color,
        listed,
        replaced_by,
    } = change.slot;
    for byte in [change.index, color.r, color.g, color.b] {
        w.u8(byte);
    }
    w.bool(listed);
    w.bool(replaced_by.is_some());
    if let Some(target) = replaced_by {
        w.u8(target);
    }
}

fn write_layer_op<W: Write>(w: &mut Writer<W>, op: &LayerOp) {
    match op {
        LayerOp::Insert { index, layer } => {
            w.u8(INSERT);
            w.len(*index);
            write_layer_blob(w, layer);
        }
        LayerOp::Remove { index } => {
            w.u8(REMOVE);
            w.len(*index);
        }
        LayerOp::Move { from, to } => {
            w.u8(MOVE);
            w.len(*from);
            w.len(*to);
        }
        LayerOp::Rename { index, name } => {
            w.u8(RENAME);
            w.len(*index);
            w.str(name);
        }
        LayerOp::SetParent { index, parent } => {
            w.u8(SET_PARENT);
            w.len(*index);
            w.varint(parent_code(*parent));
        }
        LayerOp::Batch(ops) => {
            w.u8(BATCH);
            w.len(ops.len());
            for op in ops {
                write_layer_op(w, op);
            }
        }
    }
}

fn write_tile_edit<W: Write>(w: &mut Writer<W>, edit: &TileEdit) {
    w.len(edit.tiles.len());
    for (index, slot) in &edit.tiles {
        w.len(*index);
        match slot {
            None => w.u8(0),
            Some(tile) => {
                w.u8(1);
                w.raw(&tile[..]);
            }
        }
    }
}

/// A whole layer (a deleted one, held by the layers chain).
fn write_layer_blob<W: Write>(w: &mut Writer<W>, layer: &Layer) {
    w.varint(layer.id().0 as u64);
    w.str(layer.name());
    w.bool(layer.visible());
    w.u8(layer.lock().code());
    w.u8(layer_flags(layer));
    w.varint(parent_code(layer.parent()));
    let raster = layer.raster();
    let painted: Vec<usize> = (0..raster.tile_count())
        .filter(|&i| raster.tile(i).is_some())
        .collect();
    w.len(painted.len());
    for i in painted {
        w.len(i);
        // `filter` above guarantees the tile exists.
        w.raw(&raster.tile(i).expect("painted tile")[..]);
    }
    // Only reached when history is kept (a deleted layer lives in history).
    write_chain(w, layer.history(), true, write_tile_edit);
}

// ----- decoding ---------------------------------------------------------------

pub(crate) fn decode(
    bytes: &[u8],
    bounds: &Bounds,
    live_layers: usize,
    budget: &mut Budget,
) -> Result<Chains, Error> {
    let mut r = Reader::new(bytes);
    let palette = read_chain(&mut r, budget, |r, b| read_palette_edit(r, bounds, b))?;
    let layers = read_chain(&mut r, budget, |r, b| read_layer_op(r, bounds, b))?;
    let count = r.len(usize::MAX)?;
    if count != live_layers {
        return Err(Error::InvalidFile(format!(
            "history has {count} layer chains, but the manifest lists {live_layers} layers"
        )));
    }
    let mut layer_histories = Vec::new();
    for _ in 0..count {
        let chain = read_chain(&mut r, budget, |r, b| read_tile_edit(r, bounds, b))?;
        push_charged(&mut layer_histories, chain, budget)?;
    }
    r.finish()?;
    Ok(Chains {
        palette,
        layers,
        layer_histories,
    })
}

/// Read a chain's two stacks. The budget is passed into `entry` (rather than
/// captured by it) so both this function and the entry reader can charge it.
fn read_chain<E>(
    r: &mut Reader,
    budget: &mut Budget,
    mut entry: impl FnMut(&mut Reader, &mut Budget) -> Result<E, Error>,
) -> Result<History<E>, Error> {
    let mut stacks = [Vec::new(), Vec::new()];
    for stack in &mut stacks {
        // Each entry takes at least one byte, which caps the count. But no
        // space is reserved up front from it: a forged count could still ask
        // for far more memory than the entries really need. The Vec grows as
        // entries are actually read, and each one is charged first.
        let count = r.len(r.remaining())?;
        for _ in 0..count {
            let e = entry(r, budget)?;
            push_charged(stack, e, budget)?;
        }
    }
    let [undo, redo] = stacks;
    Ok(History::from_stacks(undo, redo))
}

/// Push onto a list, charging the budget whenever the list has to grow, for
/// exactly the room added. (Letting `Vec` grow on its own would double its
/// capacity behind the budget's back.)
///
/// Growing copies the list into a new, bigger block of memory, and both
/// blocks exist during the copy. So the whole new block is charged first, and
/// the old block's charge is released once it's gone. The budget then covers
/// that brief overlap too.
fn push_charged<T>(list: &mut Vec<T>, item: T, budget: &mut Budget) -> Result<(), Error> {
    if list.len() == list.capacity() {
        let old = list.capacity();
        let extra = old.max(4); // double, starting at 4
        budget.charge((old + extra) * size_of::<T>(), "history")?;
        list.reserve_exact(extra);
        budget.release(old * size_of::<T>());
    }
    list.push(item);
    Ok(())
}

/// A string, with its bytes charged to the budget. They were already part of
/// the (charged) input, so the copy is bounded; charging it keeps the budget
/// honest once the input buffer is released.
fn read_name(r: &mut Reader, budget: &mut Budget) -> Result<String, Error> {
    // The length limit is checked before the name is copied out.
    let name = r.str(MAX_NAME_BYTES)?;
    budget.charge(name.len(), "history")?;
    Ok(name)
}

/// A palette entry: one slot change before version 7; from 7, a count
/// (1 to 255) and that many, each slot at most once.
fn read_palette_edit(
    r: &mut Reader,
    bounds: &Bounds,
    budget: &mut Budget,
) -> Result<PaletteEdit, Error> {
    let count = if bounds.version >= 7 {
        r.len(MAX_SLOTS - 1)?
    } else {
        1
    };
    let mut changes = Vec::new();
    for _ in 0..count {
        let change = read_slot_change(r, bounds)?;
        push_charged(&mut changes, change, budget)?;
    }
    PaletteEdit::new(changes).ok_or_else(|| {
        Error::InvalidFile("history: a palette entry changes no slot, or one twice".into())
    })
}

fn read_slot_change(r: &mut Reader, bounds: &Bounds) -> Result<SlotChange, Error> {
    let index = r.u8()?;
    if index == 0 || index as usize >= bounds.palette_len {
        return Err(Error::InvalidFile(format!(
            "history: palette entry for missing slot {index}"
        )));
    }
    let color = Rgb::new(r.u8()?, r.u8()?, r.u8()?);
    let listed = r.bool()?;
    // Version 1 had no replacements.
    let replaced_by = if bounds.version >= 2 && r.bool()? {
        Some(r.u8()?)
    } else {
        None
    };
    if let Some(why) = super::replacement_problem(index, listed, replaced_by, bounds.palette_len) {
        return Err(Error::InvalidFile(format!("history: palette entry: {why}")));
    }
    Ok(SlotChange {
        index,
        slot: Slot {
            color,
            listed,
            replaced_by,
        },
    })
}

fn read_layer_op(r: &mut Reader, bounds: &Bounds, budget: &mut Budget) -> Result<LayerOp, Error> {
    read_layer_op_in(r, bounds, budget, false)
}

/// One layers-chain entry; `in_batch` when it's inside a batch, where
/// another batch is refused (batches are never nested, so reading one is
/// never deeper than this).
fn read_layer_op_in(
    r: &mut Reader,
    bounds: &Bounds,
    budget: &mut Budget,
    in_batch: bool,
) -> Result<LayerOp, Error> {
    // Positions are range-checked later by replaying the whole chain (see
    // `validate_layers_chain` in the parent module).
    Ok(match r.u8()? {
        BATCH if !in_batch && bounds.version >= 4 => {
            // Each entry takes at least a byte, which caps the count; the
            // list grows only as entries are really read (`read_chain`).
            let count = r.len(r.remaining())?;
            if count == 0 {
                return Err(Error::InvalidFile("history: empty layer batch".into()));
            }
            let mut ops = Vec::new();
            for _ in 0..count {
                let op = read_layer_op_in(r, bounds, budget, true)?;
                push_charged(&mut ops, op, budget)?;
            }
            LayerOp::Batch(ops)
        }
        INSERT => {
            let index = r.len(usize::MAX)?;
            budget.charge(size_of::<Layer>(), "deleted layers")?;
            LayerOp::Insert {
                index,
                layer: Box::new(read_layer_blob(r, bounds, budget)?),
            }
        }
        REMOVE => LayerOp::Remove {
            index: r.len(usize::MAX)?,
        },
        MOVE => LayerOp::Move {
            from: r.len(usize::MAX)?,
            to: r.len(usize::MAX)?,
        },
        RENAME => LayerOp::Rename {
            index: r.len(usize::MAX)?,
            name: read_name(r, budget)?,
        },
        SET_PARENT if bounds.version >= 6 => LayerOp::SetParent {
            index: r.len(usize::MAX)?,
            parent: read_parent(r)?,
        },
        BATCH if in_batch => {
            return Err(Error::InvalidFile(
                "history: a layer batch inside a batch".into(),
            ));
        }
        tag => {
            return Err(Error::InvalidFile(format!(
                "history: unknown layer operation {tag}"
            )));
        }
    })
}

fn read_tile_edit(r: &mut Reader, bounds: &Bounds, budget: &mut Budget) -> Result<TileEdit, Error> {
    let count = r.len(bounds.tile_count)?;
    let mut tiles = Vec::new();
    let mut previous: Option<usize> = None;
    for _ in 0..count {
        let index = read_tile_index(r, bounds, previous)?;
        previous = Some(index);
        let slot = match r.u8()? {
            0 => None,
            1 => Some(read_tile(r, bounds, index, budget)?),
            _ => return Err(Error::InvalidFile("history: invalid tile marker".into())),
        };
        push_charged(&mut tiles, (index, slot), budget)?;
    }
    Ok(TileEdit::new(tiles))
}

/// A tile index: below the tile count, and above the previous one. The
/// engine always writes them in increasing order, and requiring it rules
/// out duplicates, which would corrupt undo.
fn read_tile_index(
    r: &mut Reader,
    bounds: &Bounds,
    previous: Option<usize>,
) -> Result<usize, Error> {
    let index = r.len(bounds.tile_count.saturating_sub(1))?;
    if previous.is_some_and(|p| index <= p) {
        return Err(Error::InvalidFile("history: tiles out of order".into()));
    }
    Ok(index)
}

/// 4096 palette indices for tile `index`, each checked against the palette.
///
/// Edge tiles hang off the canvas, and the parts outside it ("padding") are
/// meaningless. Writers set them to 0. Whatever a file says, they're zeroed
/// here, so they can't carry stray data through later saves.
fn read_tile(
    r: &mut Reader,
    bounds: &Bounds,
    index: usize,
    budget: &mut Budget,
) -> Result<Box<Tile>, Error> {
    let bytes = r.raw(TILE_AREA)?;
    if bytes.iter().any(|&v| v as usize >= bounds.palette_len) {
        return Err(Error::InvalidFile(
            "history: pixel uses a missing palette slot".into(),
        ));
    }
    budget.charge(TILE_AREA, "history tiles")?;
    let mut tile = Box::new([0u8; TILE_AREA]);
    let size = TILE_SIZE as usize;
    let x0 = (index % bounds.tiles_x as usize) * size;
    let y0 = (index / bounds.tiles_x as usize) * size;
    let w = size.min(bounds.width as usize - x0); // on-canvas columns
    let h = size.min(bounds.height as usize - y0); // on-canvas rows
    for row in 0..h {
        let start = row * size;
        tile[start..start + w].copy_from_slice(&bytes[start..start + w]);
    }
    Ok(tile)
}

fn read_layer_blob(r: &mut Reader, bounds: &Bounds, budget: &mut Budget) -> Result<Layer, Error> {
    let id = r.len(u32::MAX as usize)? as u32;
    let name = read_name(r, budget)?;
    let visible = r.bool()?;
    let lock = if bounds.version >= 3 {
        Lock::from_code(r.u8()?)
            .ok_or_else(|| Error::InvalidFile("history: invalid layer lock".into()))?
    } else {
        Lock::None
    };
    let flags = if bounds.version >= 5 { r.u8()? } else { 0 };
    if flags & !known_flags(bounds.version) != 0 {
        return Err(Error::InvalidFile("history: unknown layer flags".into()));
    }
    let role =
        Role::from_code(flags >> ROLE_SHIFT & 0b11).expect("two bits: every value is a role");
    let parent = if bounds.version >= 6 {
        read_parent(r)?
    } else {
        None
    };
    let (group, folded) = (flags & GROUP != 0, flags & FOLDED != 0);
    // What only a layer has, or only a group (see `group_marks_fit`).
    let mark_flags = flags & (REFERENCE | 0b110);
    if !super::group_marks_fit(group, folded, mark_flags != 0, parent.is_some()) {
        return Err(Error::InvalidFile(
            "history: a deleted layer's group marks don't fit together".into(),
        ));
    }
    // A deleted layer needs a full tile table, even if it's empty: charge it.
    budget.charge(bounds.tile_table_bytes(), "deleted layers")?;
    let mut raster = Raster::new(bounds.width, bounds.height);
    let painted = r.len(bounds.tile_count)?;
    let mut previous = None;
    for _ in 0..painted {
        let index = read_tile_index(r, bounds, previous)?;
        previous = Some(index);
        raster.set_tile(index, Some(read_tile(r, bounds, index, budget)?));
    }
    raster.take_dirty();
    let history = read_chain(r, budget, |r, b| read_tile_edit(r, bounds, b))?;
    // A group has no pixels, so nothing to undo either.
    let (undo, redo) = history.stacks();
    if group && (painted > 0 || !undo.is_empty() || !redo.is_empty()) {
        return Err(Error::InvalidFile(
            "history: a deleted group has pixels or history".into(),
        ));
    }
    let mut layer = Layer::restore(LayerId(id), name, visible, lock, raster, history);
    layer.set_reference(flags & REFERENCE != 0);
    layer.set_role(role);
    if group {
        layer.make_group();
        layer.set_folded(folded);
    }
    layer.set_parent(parent);
    Ok(layer)
}

/// A layer's group as `parent_code` wrote it.
fn read_parent(r: &mut Reader) -> Result<Option<LayerId>, Error> {
    let code = r.len(u32::MAX as usize)? as u32;
    Ok((code != 0).then_some(LayerId(code)))
}
