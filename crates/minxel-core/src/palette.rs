//! The document's palette: up to 255 colors, addressed by index.
//!
//! Index 0 is reserved for transparency and has no color. Indices 1..=255 are
//! **slots**. A slot is created when a color is added and is never destroyed,
//! because pixels (or history entries) anywhere in the document may still refer
//! to it. Removing a color *unlists* it: it leaves the palette UI but keeps its
//! color, so anything that still uses it keeps rendering correctly. See
//! docs/architecture.md, "History chains".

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
            slots: vec![Slot {
                color: Rgb::new(0, 0, 0),
                listed: false,
            }],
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

/// A palette-chain history entry: "slot `index` contained `slot`".
/// Applying it swaps `slot` into the palette, keeping the replaced value for
/// the way back. See the `history` module for how this becomes undo and redo.
#[derive(Debug)]
pub(crate) struct SlotChange {
    pub index: u8,
    pub slot: Slot,
}

impl Revert<Palette> for SlotChange {
    fn revert(&mut self, palette: &mut Palette) {
        palette.swap_slot(self.index, &mut self.slot);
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
        let slot = Slot {
            color: Rgb::new(1, 2, 3),
            listed: true,
        };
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
        p.push(Slot {
            color: red,
            listed: true,
        });
        p.push(Slot {
            color: blue,
            listed: false,
        });
        assert_eq!(p.listed().collect::<Vec<_>>(), vec![(1, red)]);
        // Unlisted slots still have their color.
        assert_eq!(p.color(2), Some(blue));
    }
}
