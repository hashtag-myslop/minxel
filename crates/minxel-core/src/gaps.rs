//! **Closing gaps** for a fill (`FillOptions::close_gaps`; owner,
//! 2026-12-29): a lineart with a small break in it still holds a fill in,
//! instead of the fill leaking out through the break into everything
//! beyond.
//!
//! The fill's plain region (what an ordinary fill would paint) is found
//! first; this picks the part of it to paint. The idea is a *morphological
//! opening*: picture a round brush of radius `r` (half the widest gap to
//! close) that may go anywhere inside the region, but never over a line.
//! It can't squeeze through a gap narrower than itself. Starting where the
//! fill was tapped, everything that brush can reach and paint is the fill.
//! Step by step:
//!
//! 1. **Distance to the lines.** For every pixel of the region, how far it
//!    is from the nearest pixel outside it (a line, or whatever the region
//!    stops at). The canvas edge counts as a line too: the brush can't hang
//!    off the canvas, so a line stopping 4 pixels short of the edge is a
//!    4-pixel gap, closed at a setting of 4, as it would be between two
//!    lines. (Before review, the edge didn't count, and such a gap needed
//!    about twice the setting.)
//! 2. **Core.** The pixels farther than `r` from any line: where the
//!    brush's center may go. A gap narrower than `2r` has no core in it,
//!    so the core on either side of a gap is cut apart there.
//! 3. **The tapped part of the core.** Flood the core from the tapped
//!    pixel (or, tapped close to a line, from the nearest core pixel). A
//!    tapped pixel that isn't core grows back with it (step 4), so the tap
//!    itself is always painted, even inside a narrow passage.
//! 4. **Grow back to the lines.** Add every region pixel within `r` of
//!    that core, measured by paths inside the region (not straight lines,
//!    which would jump a thin line to the far side of it): the brush's
//!    reach, so the fill comes up to the lines again. The rest of the core
//!    (the far side of each closed gap) grows back at the same time, and
//!    each pixel goes to whichever side is nearer: in a closed gap the two
//!    meet halfway, so the fill ends along a line straight across the gap
//!    between the line ends, rather than bulging out into it (owner,
//!    2026-12-29).
//! 5. **Pockets.** The brush can't reach into corners sharper than it, or
//!    along thin spikes of the region (a strand of hair). Every leftover
//!    piece of the region with no core of its own is such a pocket, and is
//!    filled too. The far side of a closed gap has core of its own (it's
//!    wide), so it isn't. (A far side that is itself thinner than the
//!    brush everywhere would be filled: the one way a closed gap can still
//!    let a fill through.)
//!
//! If the region has no core at all (it's thinner than the brush
//! everywhere), there's nothing to close: the plain region is painted.
//!
//! **A limit:** the brush has to fit inside the shape being filled. Tapped
//! inside a shape narrower than the brush (an eye, a button), the shape has
//! no core, so the nearest core is found *outside* it, through its gap,
//! and the fill leaks just as a plain fill would. Keep the setting below
//! the smallest shape's width.
//!
//! **Distances** are *chamfer* distances: steps between neighboring pixels
//! cost 5 straight and 7 diagonally (about 5 × √2), so 5 units are about
//! one pixel, within a few percent of true distance in every direction,
//! using whole numbers only.
//!
//! **Cost.** All the work is in the box around the plain region, padded
//! by a pixel each side (so every pixel has 8 neighbors to look at without
//! checking for the edge). At most about 2.5 bytes per pixel of it, however
//! busy the lineart: a byte for distances, a byte for the grow-back's
//! queue (8 bitsets, see step 4), and four bits for which pixels are
//! region, core, fill and the far side's: for a whole 4096×4096 canvas,
//! about 44 MB at the peak; at 8192², 176 MB. Each step is a pass or two over the box,
//! or a flood through part of it, written so the processor can work on
//! many pixels at once where it can. Time depends on the drawing: a whole
//! empty 4096² canvas takes about 0.34 s natively, against 0.16 s for a
//! plain fill; with busy lines, up to about 4× a plain fill.

use std::collections::VecDeque;

use crate::flood::{Bits, Rect};

/// Chamfer step costs: 5 for a step up, down, left or right, 7 for a
/// diagonal one. Distances below are in these units (5 per pixel).
pub(crate) const STRAIGHT: u16 = 5;
pub(crate) const DIAGONAL: u16 = 7;

/// One bit per pixel of the padded box, by index (see `close`'s "working
/// box"). `flood::Bits` is the same idea by (x, y) in a rectangle; this one
/// works by index, so a neighbor is just an offset (±1, ±stride) and the
/// padding means no step needs an edge check.
pub(crate) struct Marks(pub(crate) Vec<u64>);

impl Marks {
    pub(crate) fn new(len: usize) -> Self {
        Marks(vec![0; len.div_ceil(64)])
    }
    pub(crate) fn get(&self, i: usize) -> bool {
        self.0[i / 64] & (1 << (i % 64)) != 0
    }
    pub(crate) fn set(&mut self, i: usize) {
        self.0[i / 64] |= 1 << (i % 64);
    }
    /// Mark or unmark index `i`.
    fn put(&mut self, i: usize, on: bool) {
        let bit = 1 << (i % 64);
        if on {
            self.0[i / 64] |= bit;
        } else {
            self.0[i / 64] &= !bit;
        }
    }
    /// Add `n` (1 to 64) marks at once, from index `i` on: bit k of `bits`
    /// is index i + k.
    pub(crate) fn add(&mut self, i: usize, bits: u64, n: usize) {
        let (word, offset) = (i / 64, i % 64);
        self.0[word] |= bits << offset;
        if offset > 0 && offset + n > 64 {
            self.0[word + 1] |= bits >> (64 - offset);
        }
    }
}

/// For each 64 bytes of `values` (as `Marks` words count indices), a word
/// with bit k set where `test` holds for byte k: so a per-pixel test over
/// the box becomes marks 64 at a time.
pub(crate) fn words_where<'a>(
    values: &'a [u8],
    test: impl Fn(u8) -> bool + 'a,
) -> impl Iterator<Item = u64> + 'a {
    values.chunks(64).map(move |chunk| {
        chunk
            .iter()
            .enumerate()
            .fold(0u64, |word, (k, &v)| word | ((test(v) as u64) << k))
    })
}

/// A brush's reach, in chamfer units, for closing gaps up to `gap` pixels
/// wide: radius r = ceil(gap / 2) whole pixels (a gap of `gap` pixels has
/// pixels at most that far from its nearer side, so a brush that size can't
/// pass), at 5 units a pixel.
pub(crate) fn reach(gap: u32) -> u16 {
    gap.div_ceil(2).max(1) as u16 * STRAIGHT
}

/// Distance to the lines, for every pixel of a padded `w` × `h` box (stride
/// `w + 2`; `in_region` marks what isn't a line): 0 outside the region (255,
/// "far", in it), then two passes, down the box and back up, each pixel
/// taking the best of its already-visited neighbors plus a step. Each row in
/// two goes: first from the row already done (above going down, below going
/// up), all of the row at once; then along the row, from the pixel beside it
/// already done (left going down, right going up). Lines stay 0 by
/// themselves (nothing is less). The padding is 0 too, a line: where the
/// box meets the canvas edge, that's the edge counting as a line (see the
/// module docs). Capped at 255 (`saturating_add`): only "farther than
/// `reach`" matters, and `reach` is at most 80.
pub(crate) fn distance_to_lines(in_region: &Marks, w: usize, h: usize) -> Vec<u8> {
    let len = (w + 2) * (h + 2);
    let stride = w + 2;
    let mut distance = vec![0u8; len];
    spread(in_region, &mut distance, u8::MAX, 0);
    let (straight_step, diagonal_step) = (STRAIGHT as u8, DIAGONAL as u8);
    // From the row already done: each pixel of `this` (unpadded) against
    // the three pixels of `next` above or below it (a window of 3).
    let from_row = |this: &mut [u8], next: &[u8]| {
        for (pixel, near) in this[1..=w].iter_mut().zip(next.windows(3)) {
            let from = near[1]
                .saturating_add(straight_step)
                .min(near[0].saturating_add(diagonal_step))
                .min(near[2].saturating_add(diagonal_step));
            *pixel = (*pixel).min(from);
        }
    };
    // Along the row, carrying the last pixel's distance on.
    fn along<'a>(pixels: impl Iterator<Item = &'a mut u8>, mut last: u8, step: u8) {
        for pixel in pixels {
            last = (*pixel).min(last.saturating_add(step));
            *pixel = last;
        }
    }
    for row in 1..=h {
        let (before, rest) = distance.split_at_mut(row * stride);
        let this = &mut rest[..stride];
        from_row(this, &before[(row - 1) * stride..row * stride]);
        let padding = this[0];
        along(this[1..=w].iter_mut(), padding, straight_step);
    }
    for row in (1..=h).rev() {
        let (upto, after) = distance.split_at_mut((row + 1) * stride);
        let this = &mut upto[row * stride..];
        from_row(this, &after[..stride]);
        let padding = this[w + 1];
        along(this[1..=w].iter_mut().rev(), padding, straight_step);
    }

    distance
}

/// The core: region pixels farther than `reach` from every line, where a
/// brush of that reach may go.
pub(crate) fn core_of(distance: &[u8], in_region: &Marks, reach: u16) -> Marks {
    let mut core = Marks::new(distance.len());
    let far = words_where(distance, |d| d as u16 > reach);
    for ((word, far), region) in core.0.iter_mut().zip(far).zip(&in_region.0) {
        *word = far & region;
    }
    core
}

/// Set each byte of `values` to `on` where `marks` has a mark, else `off`,
/// a word of 64 at a time.
pub(crate) fn spread(marks: &Marks, values: &mut [u8], on: u8, off: u8) {
    for (chunk, &bits) in values.chunks_mut(64).zip(&marks.0) {
        for (k, v) in chunk.iter_mut().enumerate() {
            *v = if bits >> k & 1 == 1 { on } else { off };
        }
    }
}

/// The pixels a fill closing gaps paints: some of the box around its
/// plain region (`close`).
pub(crate) struct Closed {
    /// The box's top left, on the canvas, and its padded width.
    x0: u32,
    y0: u32,
    stride: usize,
    fill: Marks,
}

impl Closed {
    /// Whether canvas pixel (x, y), which is in the plain region's box, is
    /// painted.
    pub fn get(&self, x: u32, y: u32) -> bool {
        let i = (y - self.y0 + 1) as usize * self.stride + (x - self.x0 + 1) as usize;
        self.fill.get(i)
    }
}

/// Which pixels of the plain `region` (found from `seed`, inside `bbox`)
/// a fill closing gaps up to `gap` pixels wide paints; `None` if the region
/// is thinner than that everywhere, so there's nothing to close and it's
/// all painted. See the module docs for the steps.
pub(crate) fn close(
    region: &Bits,
    bbox: Rect,
    canvas: Rect,
    seed: (u32, u32),
    gap: u32,
) -> Option<Closed> {
    // The brush's radius: a gap of `gap` pixels has pixels at most
    // ceil(gap / 2) from its nearer side, so a brush that size can't pass.
    let reach = reach(gap);

    // The working box: the region's box and a pixel around it (on the
    // canvas), then padded by a pixel each side. Pixel (x, y) of the canvas
    // is index (y - y0 + 1) * stride + (x - x0 + 1); padding is never
    // region. One pixel around is enough: every pixel just outside the
    // region's box is a line (not region), and any path farther out
    // crosses that ring, so nothing beyond it could change a distance.
    let x0 = bbox.x.saturating_sub(1);
    let y0 = bbox.y.saturating_sub(1);
    let x1 = (bbox.x + bbox.w + 1).min(canvas.w);
    let y1 = (bbox.y + bbox.h + 1).min(canvas.h);
    let (w, h) = ((x1 - x0) as usize, (y1 - y0) as usize);
    let stride = w + 2;
    let len = stride * (h + 2);
    let index = |x: u32, y: u32| (y - y0 + 1) as usize * stride + (x - x0 + 1) as usize;
    // Neighbor offsets: the straight ones (left, right, up, down).
    let s = stride as isize;
    let straight = [-1, 1, -s, s];
    let at = |i: usize, offset: isize| i.wrapping_add_signed(offset);

    // The region's marks, copied in 64 pixels at a time.
    let mut in_region = Marks::new(len);
    for y in y0..y1 {
        let mut x = x0;
        while x < x1 {
            let n = (x1 - x).min(64);
            in_region.add(index(x, y), region.row_bits(x, y, n), n as usize);
            x += n;
        }
    }

    // 1. Distance to the lines (`distance_to_lines`). In this box, the ring
    // around the region's box is lines already, so the padding counting as
    // a line only matters where the box meets the canvas edge.
    let mut distance = distance_to_lines(&in_region, w, h);

    // 2. Core: farther than `reach` from every line (`core_of`).
    let core = core_of(&distance, &in_region, reach);

    // 3. The tapped part of the core: flooded from the tapped pixel, or
    // the nearest core pixel to it through the region.
    let start = nearest_core(&in_region, &core, index(seed.0, seed.1), &straight, len)?;
    let mut fill = Marks::new(len);
    flood(start, &mut fill, stride, |i| core.get(i));

    // 4. Grow back to the lines: the region pixels within `reach` of that
    // core along paths inside the region. All the *other* core grows back
    // too, at the same time (the far side of each closed gap), and each
    // pixel goes to whichever reaches it first (`theirs` marks the other
    // core's; a tie goes to the fill): so in a closed gap the two meet
    // halfway, along a line straight across it between the line ends, and
    // the fill ends there rather than bulging out through the gap (owner,
    // 2026-12-29: "a straight edge is a reasonable default"). A tapped
    // pixel that isn't core grows back with the fill's own, so the tap is
    // always painted.
    //
    // Nearest first, a distance at a time (Dial's algorithm). The distance
    // buffer is reused, now as distance from the nearest core: 0 in it,
    // unknown (255) elsewhere. What waits at each distance is a bitset, not
    // a list: a step costs 5 or 7, so while distance d is worked through,
    // only d + 1 to d + 7 can be waiting, and 8 bitsets, reused round and
    // round (`d % 8`), hold everything. That's one byte a pixel whatever the
    // drawing: a list of indices could reach 10 bytes a pixel in dense
    // hatching (review, 2026-12-29), where nearly every pixel is near a
    // line and is queued, some twice.
    let seed = index(seed.0, seed.1);
    let mut theirs = Marks::new(len);
    for ((word, &core), &ours) in theirs.0.iter_mut().zip(&core.0).zip(&fill.0) {
        *word = core & !ours;
    }
    let mut waiting: Vec<Marks> = (0..8).map(|_| Marks::new(len)).collect();
    // Distance 0: only the cores' edges can reach anything, so just core
    // pixels within a diagonal step of a non-core one (near enough a line),
    // and the tap.
    let edge = words_where(&distance, |d| d as u16 <= reach + DIAGONAL);
    for ((word, edge), &core) in waiting[0].0.iter_mut().zip(edge).zip(&core.0) {
        *word = edge & core;
    }
    waiting[0].set(seed);
    spread(&core, &mut distance, 0, u8::MAX);
    distance[seed] = 0;
    let reached = &mut distance;
    for d in 0..=reach {
        // Take the bitset for d out to read it while queuing into others
        // (never itself: steps cost at least 5); it comes back empty.
        let slot = d as usize % 8;
        let mut now = std::mem::replace(&mut waiting[slot], Marks(Vec::new()));
        for (word, bits) in now.0.iter_mut().enumerate() {
            while *bits != 0 {
                let i = word * 64 + bits.trailing_zeros() as usize;
                *bits &= *bits - 1;
                if reached[i] as u16 != d {
                    continue; // queued, then reached sooner another way
                }
                let ours = !theirs.get(i);
                // Through the region only; and a diagonal step only past
                // region on both sides of the corner (the straight
                // neighbors it passes between), so it can't slip between
                // the pixels of a one-pixel diagonal line.
                for (dx, dy) in [
                    (-1, 0),
                    (1, 0),
                    (0, -1),
                    (0, 1),
                    (-1, -1),
                    (1, -1),
                    (-1, 1),
                    (1, 1),
                ] {
                    let n = at(i, dy * s + dx);
                    if !in_region.get(n) {
                        continue;
                    }
                    let diagonal = dx != 0 && dy != 0;
                    if diagonal && !(in_region.get(at(i, dx)) && in_region.get(at(i, dy * s))) {
                        continue;
                    }
                    let nd = d + if diagonal { DIAGONAL } else { STRAIGHT };
                    if nd > reach {
                        continue;
                    }
                    let was = reached[n] as u16;
                    if nd < was {
                        reached[n] = nd as u8;
                        theirs.put(n, !ours); // the same side as its way here
                        waiting[nd as usize % 8].set(n);
                    } else if nd == was && ours && theirs.get(n) {
                        // A tie: the fill's. (Already waiting at nd.)
                        theirs.put(n, false);
                    }
                }
            }
        }
        waiting[slot] = now;
    }
    drop(waiting);
    // The fill's: reached, and not by the other core.
    let near = words_where(reached, |d| d as u16 <= reach);
    for ((word, near), &theirs) in fill.0.iter_mut().zip(near).zip(&theirs.0) {
        *word |= near & !theirs;
    }
    drop(distance);
    drop(theirs);

    // 5. Pockets: each leftover piece of the region with no core of its
    // own. Looked at once each (`looked`), then, if a pocket, flooded into
    // the fill. Whole words of 64 pixels with nothing left are skipped.
    let mut looked = Marks::new(len);
    for word in 0..in_region.0.len() {
        let mut left = in_region.0[word] & !fill.0[word] & !looked.0[word];
        while left != 0 {
            let i = word * 64 + left.trailing_zeros() as usize;
            left &= left - 1;
            if looked.get(i) || fill.get(i) {
                continue; // taken by a piece found since this word was read
            }
            let mut has_core = core.get(i);
            flood(i, &mut looked, stride, |n| {
                let inside = in_region.get(n) && !fill.get(n);
                has_core |= inside && core.get(n);
                inside
            });
            if !has_core {
                // Flooding with the fill as the visited set adds the piece
                // to it: the piece is what's region and not yet fill.
                flood(i, &mut fill, stride, |n| in_region.get(n));
            }
        }
    }
    Some(Closed {
        x0,
        y0,
        stride,
        fill,
    })
}

/// Flood from `start` by steps up, down, left or right through pixels
/// `inside` says are in, marking each in `visited`; pixels already marked
/// count as out. A scanline flood like `flood::scan`, over the padded
/// box's indices (`stride` apart row to row): padding is never inside, so
/// no step needs an edge check.
fn flood(start: usize, visited: &mut Marks, stride: usize, mut inside: impl FnMut(usize) -> bool) {
    let mut is_in = |visited: &Marks, i: usize| !visited.get(i) && inside(i);
    let mut seeds = VecDeque::from([start]);
    while let Some(i) = seeds.pop_front() {
        // A seed may have been covered by a span found since it was pushed.
        if !is_in(visited, i) {
            continue;
        }
        // Widen it into its span along the row (right exclusive).
        let (mut left, mut right) = (i, i + 1);
        while is_in(visited, left - 1) {
            left -= 1;
        }
        while is_in(visited, right) {
            right += 1;
        }
        for i in left..right {
            visited.set(i);
        }
        // Seed each run touching the span from the rows above and below.
        for row_start in [left - stride, left + stride] {
            let row_end = row_start + (right - left);
            let mut j = row_start;
            while j < row_end {
                if is_in(visited, j) {
                    seeds.push_back(j);
                    while j < row_end && is_in(visited, j) {
                        j += 1;
                    }
                } else {
                    j += 1;
                }
            }
        }
    }
}

/// The tapped pixel if it's core, else the nearest core pixel to it by
/// steps up, down, left or right through the region; `None` if the region
/// has no core.
fn nearest_core(
    in_region: &Marks,
    core: &Marks,
    seed: usize,
    straight: &[isize; 4],
    len: usize,
) -> Option<usize> {
    let mut looked = Marks::new(len);
    let mut queue = VecDeque::from([seed]);
    looked.set(seed);
    while let Some(i) = queue.pop_front() {
        if core.get(i) {
            return Some(i);
        }
        for &offset in straight {
            let n = i.wrapping_add_signed(offset);
            if in_region.get(n) && !looked.get(n) {
                looked.set(n);
                queue.push_back(n);
            }
        }
    }
    None
}
