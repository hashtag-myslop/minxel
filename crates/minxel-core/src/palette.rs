//! The document's palette: up to 255 colors, addressed by index.
//!
//! Index 0 is reserved for transparency and has no color. Indices 1..=255 are
//! **slots**. A slot is created when a color is added and is never destroyed,
//! because pixels (or history entries) anywhere in the document may still refer
//! to it. Removing a color *unlists* it: it leaves the palette UI but keeps its
//! color, so anything that still uses it keeps rendering correctly. See
//! docs/architecture.md, "History chains".
//!
//! A removed color can also be **replaced**: its slot then points at another
//! slot (or at transparency), and every pixel using it shows that instead.
//! The pixels themselves are untouched; only the palette changed. That keeps
//! the whole replacement one palette-chain entry, so a single undo brings the
//! color and its pixels back, and no layer's history is involved.

use crate::history::Revert;

/// The palette index that means "transparent / nothing here".
pub const TRANSPARENT: u8 = 0;

/// Maximum number of slots, including the reserved index 0.
pub const MAX_SLOTS: usize = 256;

/// An opaque color. (Transparency is index 0, not a color property.)
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rgb {
    pub r: u8,
    pub g: u8,
    pub b: u8,
}

impl Rgb {
    pub const fn new(r: u8, g: u8, b: u8) -> Self {
        Self { r, g, b }
    }

    /// From a packed `0xRRGGBB` number, the form JavaScript and CSS use.
    pub const fn from_hex(hex: u32) -> Self {
        // `>>` shifts the bits right and `as u8` keeps the lowest 8 bits.
        Self::new((hex >> 16) as u8, (hex >> 8) as u8, hex as u8)
    }

    /// To a packed `0xRRGGBB` number.
    pub const fn to_hex(self) -> u32 {
        (self.r as u32) << 16 | (self.g as u32) << 8 | self.b as u32
    }
}

/// One palette slot.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Slot {
    pub color: Rgb,
    /// Whether the slot appears in the palette UI. Unlisted slots still render.
    pub listed: bool,
    /// Set when the color was removed *and replaced*: pixels using this slot
    /// show the slot named here instead (`Some(TRANSPARENT)`: nothing). Only
    /// unlisted slots are replaced. See `Palette::resolve`.
    pub replaced_by: Option<u8>,
}

impl Slot {
    /// A slot with no replacement.
    pub const fn new(color: Rgb, listed: bool) -> Self {
        Self {
            color,
            listed,
            replaced_by: None,
        }
    }
}

/// The set of palette indices whose pixels show paint (`Palette::paint_mask`).
/// 256 bits, one per index: bit `i` of the whole is bit `i % 64` of word
/// `i / 64`. Small and `Copy`, so an edit or a history entry can keep the one
/// it was worked out with, and tell when the palette has changed it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct PaintMask([u64; 4]);

impl PaintMask {
    /// Every index but 0: the mask of a palette with no color replaced by
    /// transparency. (For tests of layers, which have no palette.)
    #[cfg(test)]
    pub(crate) const ALL_BUT_TRANSPARENT: PaintMask = PaintMask([!1, !0, !0, !0]);

    /// Whether a pixel holding `index` shows paint.
    pub(crate) fn shows(&self, index: u8) -> bool {
        self.0[index as usize / 64] >> (index % 64) & 1 == 1
    }
}

/// The palette itself.
#[derive(Clone, Debug)]
pub struct Palette {
    /// `slots[i]` is palette index `i`. `slots[0]` is a placeholder for the
    /// reserved transparent index, so indices and positions line up.
    slots: Vec<Slot>,
}

impl Default for Palette {
    fn default() -> Self {
        Self {
            slots: vec![Slot::new(Rgb::new(0, 0, 0), false)],
        }
    }
}

impl Palette {
    /// Number of slots, including the reserved index 0. Valid indices are
    /// `0..len()`.
    pub fn len(&self) -> usize {
        self.slots.len()
    }

    /// True when no colors have ever been added.
    pub fn is_empty(&self) -> bool {
        self.slots.len() <= 1
    }

    /// The slot at `index`, or `None` for index 0 or an index past the end.
    pub fn slot(&self, index: u8) -> Option<&Slot> {
        if index == TRANSPARENT {
            return None;
        }
        self.slots.get(index as usize)
    }

    /// The color at `index`, listed or not. `None` for transparent or unknown.
    pub fn color(&self, index: u8) -> Option<Rgb> {
        self.slot(index).map(|s| s.color)
    }

    /// The listed colors, in index order, as `(index, color)` pairs.
    pub fn listed(&self) -> impl Iterator<Item = (u8, Rgb)> + '_ {
        self.slots
            .iter()
            .enumerate()
            .skip(1)
            .filter(|(_, s)| s.listed)
            .map(|(i, s)| (i as u8, s.color))
    }

    /// The index whose color pixels painted with `index` actually show:
    /// `index` itself, unless its color was replaced, in which case the
    /// replacement's (followed again if that was replaced too). Returns
    /// `TRANSPARENT` for transparency, and for unknown indices.
    ///
    /// Replacements made through `Document` can't form a loop (a slot is only
    /// ever replaced by a listed one, which has no replacement itself), but a
    /// crafted file could write one. So the walk stops after `MAX_SLOTS`
    /// steps and treats a loop as transparent rather than hanging.
    pub fn resolve(&self, mut index: u8) -> u8 {
        for _ in 0..MAX_SLOTS {
            match self.slot(index) {
                None => return TRANSPARENT,
                Some(Slot {
                    replaced_by: Some(next),
                    ..
                }) => index = *next,
                Some(_) => return index,
            }
        }
        TRANSPARENT
    }

    /// `resolve` for every index at once: entry `i` is `resolve(i)`. For
    /// loops over many pixels, where one table lookup per pixel beats walking
    /// replacements each time.
    pub fn resolve_table(&self) -> [u8; MAX_SLOTS] {
        std::array::from_fn(|i| self.resolve(i as u8))
    }

    /// Which indices show paint (anything but nothing), as resolved now:
    /// not 0, and not a color replaced by transparency (owner, 2026-12-28:
    /// a pixel that shows nothing counts as empty). What an alpha lock
    /// protects (`layer::Lock::Alpha`).
    pub(crate) fn paint_mask(&self) -> PaintMask {
        let mut bits = [0u64; 4];
        for i in 0..MAX_SLOTS {
            if self.resolve(i as u8) != TRANSPARENT {
                bits[i / 64] |= 1 << (i % 64);
            }
        }
        PaintMask(bits)
    }

    /// Whether pixels may use `index`: transparency or any existing slot.
    pub fn is_valid_index(&self, index: u8) -> bool {
        (index as usize) < self.slots.len()
    }

    /// All slots, index 0 (the reserved placeholder) first.
    pub(crate) fn slots(&self) -> &[Slot] {
        &self.slots
    }

    /// Append a new slot and return its index, or `None` if the palette is full.
    /// Not recorded in history by itself. See `Document::add_color`.
    pub(crate) fn push(&mut self, slot: Slot) -> Option<u8> {
        if self.slots.len() >= MAX_SLOTS {
            return None;
        }
        self.slots.push(slot);
        Some((self.slots.len() - 1) as u8)
    }

    fn swap_slot(&mut self, index: u8, slot: &mut Slot) {
        std::mem::swap(&mut self.slots[index as usize], slot);
    }
}

/// One slot's part of a palette edit: "slot `index` contained `slot`".
/// Applying it swaps `slot` into the palette, keeping the replaced value for
/// the way back. See the `history` module for how this becomes undo and redo.
#[derive(Clone, Debug)]
pub(crate) struct SlotChange {
    pub index: u8,
    pub slot: Slot,
}

/// A palette-chain history entry: one or more slot changes, undone and
/// redone as one step. Most edits change one slot (a color added, changed
/// or removed); a palette swap changes many at once (owner, 2026-12-31: one
/// undo step). The slots are all different (`new` checks), so applying the
/// changes in any order gives the same palette: no order to keep straight
/// between undo and redo.
#[derive(Debug)]
pub(crate) struct PaletteEdit {
    changes: Vec<SlotChange>,
}

impl PaletteEdit {
    /// An edit of these slot changes: at least one, each slot at most once
    /// (`None` otherwise: a bug, or a damaged file).
    pub(crate) fn new(changes: Vec<SlotChange>) -> Option<PaletteEdit> {
        let mut seen = [false; MAX_SLOTS];
        for c in &changes {
            if std::mem::replace(&mut seen[c.index as usize], true) {
                return None;
            }
        }
        (!changes.is_empty()).then_some(PaletteEdit { changes })
    }

    /// An edit of one slot.
    pub(crate) fn one(index: u8, slot: Slot) -> PaletteEdit {
        PaletteEdit {
            changes: vec![SlotChange { index, slot }],
        }
    }

    pub(crate) fn changes(&self) -> &[SlotChange] {
        &self.changes
    }
}

impl Revert<Palette> for PaletteEdit {
    fn revert(&mut self, palette: &mut Palette) {
        for change in &mut self.changes {
            palette.swap_slot(change.index, &mut change.slot);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_round_trip() {
        let c = Rgb::from_hex(0xBE3228);
        assert_eq!(c, Rgb::new(0xBE, 0x32, 0x28));
        assert_eq!(c.to_hex(), 0xBE3228);
    }

    #[test]
    fn index_zero_is_reserved() {
        let p = Palette::default();
        assert!(p.slot(0).is_none());
        assert!(p.is_valid_index(0));
        assert!(!p.is_valid_index(1));
        assert!(p.is_empty());
    }

    #[test]
    fn palette_fills_up_at_255_colors() {
        let mut p = Palette::default();
        let slot = Slot::new(Rgb::new(1, 2, 3), true);
        for expected in 1..=255u8 {
            assert_eq!(p.push(slot), Some(expected));
        }
        assert_eq!(p.push(slot), None);
    }

    #[test]
    fn listed_skips_unlisted_slots() {
        let mut p = Palette::default();
        let red = Rgb::new(255, 0, 0);
        let blue = Rgb::new(0, 0, 255);
        p.push(Slot::new(red, true));
        p.push(Slot::new(blue, false));
        assert_eq!(p.listed().collect::<Vec<_>>(), vec![(1, red)]);
        // Unlisted slots still have their color.
        assert_eq!(p.color(2), Some(blue));
    }

    #[test]
    fn resolve_follows_replacements() {
        let mut p = Palette::default();
        let (a, b, c) = (Rgb::new(1, 0, 0), Rgb::new(2, 0, 0), Rgb::new(3, 0, 0));
        p.push(Slot::new(a, true)); // 1: plain
        p.push(Slot {
            replaced_by: Some(1),
            ..Slot::new(b, false)
        }); // 2 → 1
        p.push(Slot {
            replaced_by: Some(2),
            ..Slot::new(c, false)
        }); // 3 → 2 → 1
        p.push(Slot {
            replaced_by: Some(TRANSPARENT),
            ..Slot::new(c, false)
        }); // 4 → nothing
        assert_eq!(p.resolve(0), TRANSPARENT);
        assert_eq!(p.resolve(1), 1);
        assert_eq!(p.resolve(2), 1);
        assert_eq!(p.resolve(3), 1);
        assert_eq!(p.resolve(4), TRANSPARENT);
        assert_eq!(p.resolve(9), TRANSPARENT, "unknown index");
        let table = p.resolve_table();
        assert_eq!(&table[..6], &[0, 1, 1, 1, 0, 0]);
    }

    #[test]
    fn edits_change_distinct_slots_together() {
        let (a, b) = (Rgb::new(1, 0, 0), Rgb::new(2, 0, 0));
        let mut p = Palette::default();
        p.push(Slot::new(a, true));
        p.push(Slot::new(b, true));
        let change = |index, color| SlotChange {
            index,
            slot: Slot::new(color, false),
        };
        // The same slot twice, or nothing: not an edit.
        assert!(PaletteEdit::new(vec![change(1, a), change(1, b)]).is_none());
        assert!(PaletteEdit::new(vec![]).is_none());
        // Both slots unlisted, then both back, in one go each way.
        let mut edit = PaletteEdit::new(vec![change(1, a), change(2, b)]).unwrap();
        edit.revert(&mut p);
        assert_eq!(p.listed().count(), 0);
        edit.revert(&mut p);
        assert_eq!(p.listed().count(), 2);
    }

    #[test]
    fn a_replacement_loop_resolves_to_transparent() {
        // Only a crafted file can do this; it must not hang.
        let mut p = Palette::default();
        let c = Rgb::new(1, 2, 3);
        p.push(Slot {
            replaced_by: Some(2),
            ..Slot::new(c, false)
        });
        p.push(Slot {
            replaced_by: Some(1),
            ..Slot::new(c, false)
        });
        assert_eq!(p.resolve(1), TRANSPARENT);
    }
}
