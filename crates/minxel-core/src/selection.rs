//! Selections: which pixels of the canvas are selected.
//!
//! A selection is one bit per canvas pixel, set where it's selected (owner,
//! 2026-12-30: "typical crawling ants, with a thin dark overlay on unselected
//! items", drawn by the renderer from these bits). It belongs to the
//! document, not to a layer: it stays put while the selected layer changes,
//! is locked or unlocked, or is hidden (owner: unlocking a layer mustn't
//! lose the selection), and a transform moves whatever the selected layer
//! has inside it.
//!
//! It's how the user is working, like the view: not history, not saved.
//!
//! Bits, not bytes: 8192² canvas pixels are 8 MiB as bits (64 MiB as
//! bytes). Rows are padded to whole `u64` words so a row's bits start a
//! new word, which keeps row operations simple.
//!
//! Shapes: a rectangle, or a polygon (a lasso's path) filled by the
//! even-odd rule, a pixel being inside when its center is. Each combines
//! with what's selected by a `SelectMode`.

/// How a new shape combines with the selection there was.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SelectMode {
    /// The shape alone.
    Replace,
    /// The selection and the shape.
    Add,
    /// The selection without the shape.
    Subtract,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Selection {
    width: u32,
    height: u32,
    /// `u64` words per row (`width` bits, rounded up).
    stride: usize,
    bits: Vec<u64>,
}

impl Selection {
    /// Nothing selected.
    pub fn empty(width: u32, height: u32) -> Self {
        let stride = (width as usize).div_ceil(64);
        Self {
            width,
            height,
            stride,
            bits: vec![0; stride * height as usize],
        }
    }

    /// Every pixel.
    pub fn all(width: u32, height: u32) -> Self {
        let mut s = Self::empty(width, height);
        for y in 0..height as usize {
            s.set_run(y, 0, width as usize, true);
        }
        s
    }

    /// The pixels of a rectangle, `x0..x1` × `y0..y1` (ends excluded), clipped
    /// to the canvas. Corners may come in either order.
    pub fn rect(width: u32, height: u32, (x0, y0): (i64, i64), (x1, y1): (i64, i64)) -> Self {
        let mut s = Self::empty(width, height);
        let clip = |v: i64, max: u32| v.clamp(0, max as i64) as usize;
        let (left, right) = (clip(x0.min(x1), width), clip(x0.max(x1), width));
        let (top, bottom) = (clip(y0.min(y1), height), clip(y0.max(y1), height));
        for y in top..bottom {
            s.set_run(y, left, right, true);
        }
        s
    }

    /// The pixels whose centers are inside a polygon (canvas coordinates,
    /// pixel (x, y) covering x..x+1), by the even-odd rule: a path that
    /// crosses itself leaves the crossed-twice parts out, as everywhere.
    /// Closed from the last point back to the first. Fewer than three
    /// points select nothing. Non-finite points are ignored.
    pub fn polygon(width: u32, height: u32, points: &[(f64, f64)]) -> Self {
        let mut s = Self::empty(width, height);
        let points: Vec<(f64, f64)> = points
            .iter()
            .copied()
            .filter(|(x, y)| x.is_finite() && y.is_finite())
            .collect();
        if points.len() < 3 {
            return s;
        }
        // Rows the polygon reaches (pixel centers y + 0.5 inside its span).
        let (min_y, max_y) = points
            .iter()
            .fold((f64::INFINITY, f64::NEG_INFINITY), |(lo, hi), p| {
                (lo.min(p.1), hi.max(p.1))
            });
        let first = (min_y - 0.5).ceil().max(0.0) as usize;
        let last = ((max_y - 0.5).floor()).min(height as f64 - 1.0);
        if last < 0.0 {
            return s;
        }
        let mut crossings: Vec<f64> = Vec::new();
        for y in first..=last as usize {
            let cy = y as f64 + 0.5;
            // Where each edge crosses this row's centerline. An edge counts
            // from its lower end up to (not including) its upper end, so a
            // vertex on the line is counted once, never twice.
            crossings.clear();
            for (i, &(ax, ay)) in points.iter().enumerate() {
                let (bx, by) = points[(i + 1) % points.len()];
                if (ay <= cy) != (by <= cy) {
                    crossings.push(ax + (cy - ay) / (by - ay) * (bx - ax));
                }
            }
            crossings.sort_by(f64::total_cmp);
            // Inside between each pair: pixels whose center x + 0.5 is in
            // [enter, exit).
            for [enter, exit] in crossings.as_chunks::<2>().0 {
                let from = (enter - 0.5).ceil().clamp(0.0, width as f64) as usize;
                let to = (exit - 0.5).ceil().clamp(0.0, width as f64) as usize;
                if from < to {
                    s.set_run(y, from, to, true);
                }
            }
        }
        s
    }

    pub fn width(&self) -> u32 {
        self.width
    }

    pub fn height(&self) -> u32 {
        self.height
    }

    /// Whether pixel (x, y) is selected (off the canvas: no).
    pub fn contains(&self, x: i64, y: i64) -> bool {
        if x < 0 || y < 0 || x >= self.width as i64 || y >= self.height as i64 {
            return false;
        }
        let (x, y) = (x as usize, y as usize);
        self.bits[y * self.stride + x / 64] >> (x % 64) & 1 == 1
    }

    /// Select or unselect pixel (x, y), which must be on the canvas.
    pub(crate) fn set(&mut self, x: usize, y: usize, on: bool) {
        let word = &mut self.bits[y * self.stride + x / 64];
        let bit = 1u64 << (x % 64);
        if on {
            *word |= bit;
        } else {
            *word &= !bit;
        }
    }

    /// Select or unselect pixels `x0..x1` of row `y` (within the canvas).
    fn set_run(&mut self, y: usize, x0: usize, x1: usize, on: bool) {
        // Whole words at a time where the run covers them; bit by bit at
        // its ragged ends.
        let mut x = x0;
        while x < x1 {
            if x % 64 == 0 && x + 64 <= x1 {
                self.bits[y * self.stride + x / 64] = if on { u64::MAX } else { 0 };
                x += 64;
            } else {
                self.set(x, y, on);
                x += 1;
            }
        }
    }

    /// Whether nothing is selected.
    pub fn is_empty(&self) -> bool {
        self.bits.iter().all(|&w| w == 0)
    }

    /// The smallest rectangle holding every selected pixel, as
    /// `(x, y, width, height)`, or `None` if nothing is selected.
    pub fn bounds(&self) -> Option<(u32, u32, u32, u32)> {
        let rows: Vec<usize> = (0..self.height as usize)
            .filter(|&y| self.row(y).iter().any(|&w| w != 0))
            .collect();
        let (&top, &bottom) = (rows.first()?, rows.last()?);
        let (mut left, mut right) = (usize::MAX, 0);
        for &y in &rows {
            for (i, &w) in self.row(y).iter().enumerate() {
                if w != 0 {
                    left = left.min(i * 64 + w.trailing_zeros() as usize);
                    right = right.max(i * 64 + 63 - w.leading_zeros() as usize);
                }
            }
        }
        Some((
            left as u32,
            top as u32,
            (right - left + 1) as u32,
            (bottom - top + 1) as u32,
        ))
    }

    fn row(&self, y: usize) -> &[u64] {
        &self.bits[y * self.stride..(y + 1) * self.stride]
    }

    /// Select what wasn't, and unselect what was.
    pub fn invert(&mut self) {
        for word in &mut self.bits {
            *word = !*word;
        }
        self.clear_padding();
    }

    /// Combine `shape` into this selection by `mode` (same size).
    pub fn combine(&mut self, shape: &Selection, mode: SelectMode) {
        debug_assert_eq!((self.width, self.height), (shape.width, shape.height));
        for (word, &other) in self.bits.iter_mut().zip(&shape.bits) {
            *word = match mode {
                SelectMode::Replace => other,
                SelectMode::Add => *word | other,
                SelectMode::Subtract => *word & !other,
            };
        }
    }

    /// The bits past `width` in each row's last word stay 0, so whole-word
    /// checks (`is_empty`, `bounds`) never see pixels off the canvas.
    fn clear_padding(&mut self) {
        let spare = self.stride * 64 - self.width as usize;
        if spare == 0 || self.stride == 0 {
            return;
        }
        let keep = u64::MAX >> spare;
        for y in 0..self.height as usize {
            self.bits[y * self.stride + self.stride - 1] &= keep;
        }
    }

    /// One byte per pixel, rows top to bottom: 255 selected, 0 not. For the
    /// renderer, which keeps the selection as a texture.
    pub fn to_bytes(&self) -> Vec<u8> {
        let (w, h) = (self.width as usize, self.height as usize);
        let mut out = vec![0u8; w * h];
        for y in 0..h {
            let row = self.row(y);
            for x in 0..w {
                if row[x / 64] >> (x % 64) & 1 == 1 {
                    out[y * w + x] = 255;
                }
            }
        }
        out
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn picked(s: &Selection) -> Vec<(i64, i64)> {
        let mut out = Vec::new();
        for y in 0..s.height() as i64 {
            for x in 0..s.width() as i64 {
                if s.contains(x, y) {
                    out.push((x, y));
                }
            }
        }
        out
    }

    #[test]
    fn rectangles_clip_and_take_corners_in_any_order() {
        let s = Selection::rect(10, 8, (4, 3), (2, 1));
        assert_eq!(picked(&s), [(2, 1), (3, 1), (2, 2), (3, 2)]);
        assert_eq!(s.bounds(), Some((2, 1, 2, 2)));
        let off = Selection::rect(10, 8, (-5, -5), (3, 2));
        assert_eq!(off.bounds(), Some((0, 0, 3, 2)));
        assert!(
            Selection::rect(10, 8, (3, 3), (3, 6)).is_empty(),
            "no width"
        );
        assert!(
            Selection::rect(10, 8, (20, 0), (30, 5)).is_empty(),
            "off canvas"
        );
    }

    #[test]
    fn polygons_take_pixels_whose_centers_are_inside() {
        // A right triangle: (0,0), (4,0), (0,4). Centers inside: x + y + 1 < 4.
        let s = Selection::polygon(6, 6, &[(0.0, 0.0), (4.0, 0.0), (0.0, 4.0)]);
        assert_eq!(picked(&s), [(0, 0), (1, 0), (2, 0), (0, 1), (1, 1), (0, 2)]);
        // A square on pixel edges is exactly its pixels.
        let sq = Selection::polygon(6, 6, &[(1.0, 1.0), (3.0, 1.0), (3.0, 3.0), (1.0, 3.0)]);
        assert_eq!(sq, Selection::rect(6, 6, (1, 1), (3, 3)));
        // Too few points, or off the canvas: nothing.
        assert!(Selection::polygon(6, 6, &[(0.0, 0.0), (5.0, 5.0)]).is_empty());
        let far = [(10.0, 10.0), (20.0, 10.0), (20.0, 20.0)];
        assert!(Selection::polygon(6, 6, &far).is_empty());
        // NaN points are dropped, not trusted.
        let nan = [(0.0, 0.0), (f64::NAN, 1.0), (4.0, 0.0), (0.0, 4.0)];
        assert_eq!(Selection::polygon(6, 6, &nan).bounds(), s.bounds());
    }

    #[test]
    fn a_figure_eight_leaves_out_what_it_crosses_twice() {
        // A bow tie, crossing at (4, 4): the diagonals and the left and
        // right sides, so two triangles, left and right, each selected.
        let s = Selection::polygon(8, 8, &[(0.0, 0.0), (8.0, 8.0), (8.0, 0.0), (0.0, 8.0)]);
        assert!(s.contains(1, 4), "left triangle");
        assert!(s.contains(6, 4), "right triangle");
        assert!(
            !s.contains(4, 1) && !s.contains(4, 6),
            "above and below the crossing"
        );
    }

    #[test]
    fn combining_inverting_and_bounds_across_words() {
        // 70 wide: rows take two words; the padding must stay clear.
        let mut s = Selection::rect(70, 3, (60, 0), (70, 1));
        assert_eq!(s.bounds(), Some((60, 0, 10, 1)));
        s.combine(&Selection::rect(70, 3, (0, 2), (2, 3)), SelectMode::Add);
        assert_eq!(s.bounds(), Some((0, 0, 70, 3)));
        s.combine(
            &Selection::rect(70, 3, (0, 0), (70, 1)),
            SelectMode::Subtract,
        );
        assert_eq!(s.bounds(), Some((0, 2, 2, 1)));
        s.invert();
        assert!(!s.contains(0, 2) && s.contains(69, 2) && s.contains(5, 0));
        assert_eq!(s.bounds(), Some((0, 0, 70, 3)), "padding bits stay off");
        s.invert();
        assert_eq!(s.bounds(), Some((0, 2, 2, 1)));
        assert_eq!(Selection::all(70, 3).bounds(), Some((0, 0, 70, 3)));
        let bytes = Selection::rect(3, 2, (1, 0), (2, 2)).to_bytes();
        assert_eq!(bytes, [0, 255, 0, 0, 255, 0]);
    }
}
