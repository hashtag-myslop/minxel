//! Transforms: moving, scaling, rotating or flipping part of a layer.
//!
//! The selected pixels of the active layer are *lifted* into a floating
//! copy (`Floating`), leaving transparency behind, and then *placed* back
//! through an affine map (`Affine`) as many times as the user moves them.
//! The whole transform is one edit of the layer (its `pending` edit), so
//! committing it is one step on the layer's chain and cancelling it puts
//! every pixel back (owner, 2026-12-30: "once a transform is finalized, it
//! is a single undo step in the layer history"; the working steps while it
//! moves around are the host's, a list of maps it can step through).
//!
//! ## Resampling
//!
//! Palette pixels can't be blended: a pixel between red and blue has no
//! color of its own. So each placed pixel takes the value of exactly one
//! lifted pixel, the one under its center mapped back through the inverse
//! map (nearest neighbor). No new colors are ever made, and flips, 90°
//! turns and whole-pixel moves come out exact, as each pixel center maps
//! onto a pixel center. (Smoother pixel-art rotation, RotSprite-style, can
//! come later as another sampler.)
//!
//! ## Placing
//!
//! A placement stamps the lifted pixels that show (index 0, nothing, leaves
//! what's under it alone) over the layer as it was just after the lift.
//! Each placement first puts back the tiles the previous one covered,
//! which it kept (`stamped`), so moving around never smears.

use std::collections::BTreeMap;

use crate::layer::Layer;
use crate::raster::{TILE_SIZE, TileSlot};
use crate::selection::Selection;

/// A map of the plane: (x, y) → (a·x + c·y + e, b·x + d·y + f), in canvas
/// pixels. The same six numbers, in the same order, as a 2D canvas or
/// `DOMMatrix` transform, so hosts can build them with those.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Affine {
    pub a: f64,
    pub b: f64,
    pub c: f64,
    pub d: f64,
    pub e: f64,
    pub f: f64,
}

impl Affine {
    /// The map that leaves everything where it is.
    pub const IDENTITY: Affine = Affine {
        a: 1.0,
        b: 0.0,
        c: 0.0,
        d: 1.0,
        e: 0.0,
        f: 0.0,
    };

    pub fn apply(&self, (x, y): (f64, f64)) -> (f64, f64) {
        (
            self.a * x + self.c * y + self.e,
            self.b * x + self.d * y + self.f,
        )
    }

    /// The map that undoes this one, or `None` if there isn't one: a
    /// number that isn't finite, or a map that squashes the plane flat
    /// (scaled to nothing along some direction).
    pub fn inverse(&self) -> Option<Affine> {
        let Affine { a, b, c, d, e, f } = *self;
        let det = a * d - b * c;
        if ![a, b, c, d, e, f].iter().all(|v| v.is_finite()) || det.abs() < 1e-9 {
            return None;
        }
        // The textbook 2×2 inverse, plus undoing the translation.
        let (ia, ib, ic, id) = (d / det, -b / det, -c / det, a / det);
        Some(Affine {
            a: ia,
            b: ib,
            c: ic,
            d: id,
            e: -(ia * e + ic * f),
            f: -(ib * e + id * f),
        })
    }
}

/// A rectangle of canvas pixels: `x..x + width` × `y..y + height`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Rect {
    pub x: u32,
    pub y: u32,
    pub width: u32,
    pub height: u32,
}

impl Rect {
    fn contains(&self, x: u32, y: u32) -> bool {
        x >= self.x && y >= self.y && x - self.x < self.width && y - self.y < self.height
    }

    /// The canvas pixels the rectangle could land on when mapped by `m`:
    /// the box around its four mapped corners, clipped to the canvas
    /// (`width` × `height`). `None` if that's nothing.
    fn mapped(&self, m: &Affine, width: u32, height: u32) -> Option<Rect> {
        let (x0, y0) = (self.x as f64, self.y as f64);
        let (x1, y1) = (x0 + self.width as f64, y0 + self.height as f64);
        let corners = [(x0, y0), (x1, y0), (x0, y1), (x1, y1)].map(|p| m.apply(p));
        let (mut left, mut top) = (f64::INFINITY, f64::INFINITY);
        let (mut right, mut bottom) = (f64::NEG_INFINITY, f64::NEG_INFINITY);
        for (x, y) in corners {
            (left, right) = (left.min(x), right.max(x));
            (top, bottom) = (top.min(y), bottom.max(y));
        }
        // `as u32` saturates (negative → 0), and `min` keeps to the canvas.
        let clip = |v: f64, max: u32| (v.max(0.0) as u32).min(max);
        let (l, r) = (clip(left.floor(), width), clip(right.ceil(), width));
        let (t, b) = (clip(top.floor(), height), clip(bottom.ceil(), height));
        (l < r && t < b).then_some(Rect {
            x: l,
            y: t,
            width: r - l,
            height: b - t,
        })
    }
}

/// The lifted pixels of a transform in progress (see the module docs).
#[derive(Debug)]
pub(crate) struct Floating {
    /// Where they were lifted from.
    pub(crate) rect: Rect,
    /// Their palette indices, row by row (`rect.width` per row); 0 where
    /// nothing was lifted (unselected, or transparent already).
    pixels: Vec<u8>,
    /// The selection the pixels were lifted by, `None` for the whole layer.
    /// Moved along when the transform is committed (`moved_selection`).
    selection: Option<Selection>,
    /// The current map (the identity until `place` is called).
    pub(crate) matrix: Affine,
    /// The layer's tiles the current placement wrote over, as they were
    /// before it (just after the lift), to put back before the next one.
    stamped: BTreeMap<usize, TileSlot>,
}

impl Floating {
    /// Lift the pixels of `layer` within `rect` that `selection` holds
    /// (every one, for `None`), leaving transparency in their place, and
    /// place them back where they were. The layer must be mid-edit (its
    /// `pending` edit records every tile changed, for commit or cancel).
    pub(crate) fn lift(layer: &mut Layer, rect: Rect, selection: Option<Selection>) -> Floating {
        let mut pixels = vec![0u8; rect.width as usize * rect.height as usize];
        for tile in tiles_under(layer.raster().tiles_x(), rect) {
            layer.edit_tile(tile, None, |x, y, value| {
                let taken = value != 0
                    && rect.contains(x, y)
                    && selection
                        .as_ref()
                        .is_none_or(|s| s.contains(x as i64, y as i64));
                if !taken {
                    return None;
                }
                let i = (y - rect.y) as usize * rect.width as usize + (x - rect.x) as usize;
                pixels[i] = value;
                Some(0)
            });
        }
        let mut floating = Floating {
            rect,
            pixels,
            selection,
            matrix: Affine::IDENTITY,
            stamped: BTreeMap::new(),
        };
        floating.place(layer, Affine::IDENTITY);
        floating
    }

    /// Place the lifted pixels mapped by `matrix` (which must have an
    /// inverse: the caller checks), in place of the last placement.
    pub(crate) fn place(&mut self, layer: &mut Layer, matrix: Affine) {
        let inverse = matrix.inverse().expect("caller checks the map");
        // Back to just after the lift.
        layer.put_back(&mut self.stamped);
        self.matrix = matrix;
        let (width, height) = (layer.raster().width(), layer.raster().height());
        let Some(target) = self.rect.mapped(&matrix, width, height) else {
            return; // all off the canvas
        };
        // (Borrowed field by field: `stamped` is written while `rect` and
        // `pixels` are read.)
        let Floating {
            rect,
            pixels,
            stamped,
            ..
        } = self;
        for tile in tiles_under(layer.raster().tiles_x(), target) {
            layer.edit_tile(tile, Some(stamped), |x, y, _| {
                if !target.contains(x, y) {
                    return None;
                }
                let (sx, sy) = source(&inverse, rect, x, y)?;
                let value = pixels[sy * rect.width as usize + sx];
                (value != 0).then_some(value)
            });
        }
    }

    /// Whether committing moves the selection: there was one, and the map
    /// isn't the identity (which would leave it exactly as it is).
    pub(crate) fn selection_moves(&self) -> bool {
        self.selection.is_some() && self.matrix != Affine::IDENTITY
    }

    /// The selection the transform began with (`None`: the whole layer).
    pub(crate) fn selection(&self) -> Option<&Selection> {
        self.selection.as_ref()
    }

    /// The selection as the current map leaves it: each canvas pixel
    /// selected if the pixel it came from was, by the same nearest-neighbor
    /// rule as the pixels, so the two stay in step. `None` if the transform
    /// had no selection (the whole layer).
    pub(crate) fn moved_selection(&self) -> Option<Selection> {
        let selection = self.selection.as_ref()?;
        let (width, height) = (selection.width(), selection.height());
        let mut moved = Selection::empty(width, height);
        let inverse = self.matrix.inverse().expect("placed maps have inverses");
        if let Some(target) = self.rect.mapped(&self.matrix, width, height) {
            for y in target.y..target.y + target.height {
                for x in target.x..target.x + target.width {
                    let Some((sx, sy)) = source(&inverse, &self.rect, x, y) else {
                        continue;
                    };
                    let (sx, sy) = (self.rect.x as usize + sx, self.rect.y as usize + sy);
                    if selection.contains(sx as i64, sy as i64) {
                        moved.set(x as usize, y as usize, true);
                    }
                }
            }
        }
        Some(moved)
    }
}

/// Which pixel of `rect` canvas pixel (x, y) shows when placed by the map
/// `inverse` undoes, as (column, row) within `rect`, if any: the one under
/// its center, mapped back (nearest neighbor; see the module docs).
fn source(inverse: &Affine, rect: &Rect, x: u32, y: u32) -> Option<(usize, usize)> {
    let (sx, sy) = inverse.apply((x as f64 + 0.5, y as f64 + 0.5));
    let (fx, fy) = (sx.floor() - rect.x as f64, sy.floor() - rect.y as f64);
    // (A NaN fails both `contains`: never trusted.)
    let inside = (0.0..rect.width as f64).contains(&fx) && (0.0..rect.height as f64).contains(&fy);
    inside.then_some((fx as usize, fy as usize))
}

/// The indices of the tiles `rect` overlaps, in a raster `tiles_x` tiles
/// across.
fn tiles_under(tiles_x: u32, rect: Rect) -> impl Iterator<Item = usize> {
    let tiles_x = tiles_x as usize;
    let size = TILE_SIZE;
    let (tx0, tx1) = (rect.x / size, (rect.x + rect.width).div_ceil(size));
    let (ty0, ty1) = (rect.y / size, (rect.y + rect.height).div_ceil(size));
    (ty0..ty1).flat_map(move |ty| (tx0..tx1).map(move |tx| ty as usize * tiles_x + tx as usize))
}

/// The smallest rectangle holding every pixel of `layer` that isn't 0, or
/// `None` for an empty layer: what a transform with no selection lifts.
pub(crate) fn content_bounds(layer: &Layer) -> Option<Rect> {
    let raster = layer.raster();
    let (width, height) = (raster.width(), raster.height());
    let tiles_x = raster.tiles_x();
    let (mut left, mut top, mut right, mut bottom) = (u32::MAX, u32::MAX, 0, 0);
    let mut any = false;
    for index in 0..raster.tile_count() {
        let Some(tile) = raster.tile(index) else {
            continue; // an empty tile
        };
        let (ox, oy) = (
            (index as u32 % tiles_x) * TILE_SIZE,
            (index as u32 / tiles_x) * TILE_SIZE,
        );
        for (offset, &value) in tile.iter().enumerate() {
            let (x, y) = (
                ox + offset as u32 % TILE_SIZE,
                oy + offset as u32 / TILE_SIZE,
            );
            if value != 0 && x < width && y < height {
                any = true;
                (left, right) = (left.min(x), right.max(x));
                (top, bottom) = (top.min(y), bottom.max(y));
            }
        }
    }
    any.then(|| Rect {
        x: left,
        y: top,
        width: right - left + 1,
        height: bottom - top + 1,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn inverses_undo_and_flat_maps_have_none() {
        let m = Affine {
            a: 2.0,
            b: 1.0,
            c: -1.0,
            d: 3.0,
            e: 5.0,
            f: -7.0,
        };
        let inv = m.inverse().unwrap();
        let (x, y) = inv.apply(m.apply((3.5, -2.25)));
        assert!((x - 3.5).abs() < 1e-12 && (y + 2.25).abs() < 1e-12);
        let flat = Affine {
            a: 1.0,
            b: 2.0,
            c: 2.0,
            d: 4.0,
            ..Affine::IDENTITY
        };
        assert_eq!(flat.inverse(), None);
        let nan = Affine {
            e: f64::NAN,
            ..Affine::IDENTITY
        };
        assert_eq!(nan.inverse(), None);
    }

    #[test]
    fn mapped_boxes_cover_the_corners_and_clip() {
        let r = Rect {
            x: 2,
            y: 2,
            width: 4,
            height: 2,
        };
        let shift = Affine {
            e: 1.5,
            f: -3.0,
            ..Affine::IDENTITY
        };
        // x 3.5..7.5 → 3..8; y -1..1 → 0..1 (clipped).
        assert_eq!(
            r.mapped(&shift, 10, 10),
            Some(Rect {
                x: 3,
                y: 0,
                width: 5,
                height: 1
            })
        );
        let away = Affine {
            e: 100.0,
            ..Affine::IDENTITY
        };
        assert_eq!(r.mapped(&away, 10, 10), None);
    }
}
