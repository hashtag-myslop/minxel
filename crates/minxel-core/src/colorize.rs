//! **Colorize** (owner, 2026-12-29): flat colors behind lineart, all at
//! once, something like Krita's Colorize mask. The user marks lineart as
//! reference layers, scribbles a little color into the areas they want
//! (*hints*), and may draw *blockers*, temporary lines that close gaps the
//! lineart leaves. This works out a whole layer of flats from that:
//!
//! 1. **Walls and areas.** The walls are the lineart (the visible reference
//!    layers' paint) and the blockers. Everything else splits into
//!    **areas**: the pieces the walls enclose, found as a fill finds its
//!    region (steps up, down, left or right). With gaps closed (as the fill
//!    tool closes them, `gaps.rs`), an area is where a round brush can go
//!    without crossing a wall or squeezing through a gap narrower than it,
//!    grown back to the walls; two areas meeting in a closed gap meet
//!    halfway, straight across it. Corners and strands the brush can't
//!    reach join the area they open into; a piece the brush fits nowhere
//!    (smaller than it) is an area of its own.
//!    An area with hints of several colors is shared out among them:
//!    each of its pixels goes to the nearest hint, by steps through the
//!    area's own open pixels (so a line inside it, open at one end, keeps
//!    its sides apart), each share an area of its own from then on.
//! 2. **Specks.** An area smaller than the speck size, with no hint in it,
//!    isn't worth a color of its own (the gaps between hatching, say): it's
//!    left to the next step, like a wall, and so merges into its neighbors.
//! 3. **Under the walls.** Every pixel not in an area (walls, specks) takes
//!    the nearest area's color, by straight distance: so the flats meet in
//!    the middle of each line, under it, and **no pixel is left empty**.
//! 4. **Colors.** An area with a hint takes its color. An area with no
//!    hint gets a palette color (never a new one, owner): not one the
//!    lineart uses, preferably not one the hints use, and different from
//!    every area it touches where the palette has enough colors. Which one
//!    is picked from those as if at random, by where the area starts: the
//!    same every time for the same drawing, so previews don't flicker, and
//!    kept when areas elsewhere come and go (unless its neighbors' colors
//!    change).
//!
//! **Cost.** All the work is over the whole canvas, padded by a pixel each
//! side (as in `gaps.rs`, so no step needs an edge check): a 4-byte area
//! label per pixel, a byte of distance, a byte of output, and a few bits
//! (walls, core, the grow-back's queue: 8 bitsets): about 6 bytes a pixel,
//! some 100 MB at the peak for a 4096² canvas. Areas cost too, about 10
//! bytes each and 8 a pair that touch: nothing for lineart, but a dithered
//! one with specks 0 (an area of every other pixel, the most there can be)
//! peaks near 31 bytes a pixel. Time is a few passes over the canvas plus
//! the floods: measured natively on lineart of 80 long lines, about 0.5 s
//! at 4096² (0.7 s closing gaps of 8), 0.14 s at 2048². A first pass
//! (2026-12-29): there's room to make it leaner (labels by tile, say) if
//! big canvases need it.

use std::collections::{HashMap, HashSet, VecDeque};

use crate::gaps::{self, DIAGONAL, Marks, STRAIGHT};

/// The largest speck size (`ColorizeOptions::specks`), in pixels: past
/// that, a "speck" is a shape worth its own color.
pub const MAX_SPECK: u32 = 1024;

/// Colorize's choices (`Document::colorize_preview`, `apply_colorize`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Default)]
pub struct ColorizeOptions {
    /// Close gaps in the walls up to this many pixels wide (0: don't), as
    /// the fill tool does (`FillOptions::close_gaps`); at most
    /// `MAX_FILL_GAP`.
    pub close_gaps: u32,
    /// Areas with no hint smaller than this many pixels merge into their
    /// neighbors (0: none do); at most `MAX_SPECK`.
    pub specks: u32,
}

/// The flats for a `width` × `height` canvas: a palette index for every
/// pixel, row by row, none of them 0. `wall(x, y)` says whether a pixel is
/// a wall (lineart or blocker); `hint(x, y)` is the hint color painted
/// there (as it shows), or 0. `colors` are the palette colors an area with
/// no hint may take, best first: the caller leaves out the lineart's and
/// puts the hints' last (see `AutoColors`). They must not all be empty.
pub(crate) fn colorize(
    width: usize,
    height: usize,
    wall: impl Fn(usize, usize) -> bool,
    hint: impl Fn(usize, usize) -> u8,
    colors: &AutoColors,
    options: ColorizeOptions,
) -> Vec<u8> {
    let (w, h) = (width, height);
    let stride = w + 2;
    let len = stride * (h + 2);
    // Canvas pixel (x, y) is index (y + 1) * stride + (x + 1); the padding
    // around is a wall, never in an area.
    let index = |x: usize, y: usize| (y + 1) * stride + x + 1;

    // The pixels that aren't walls.
    let mut open = Marks::new(len);
    for y in 0..h {
        for x in 0..w {
            if !wall(x, y) {
                open.set(index(x, y));
            }
        }
    }

    // 1. Areas: a label per pixel, 1 on (0: none yet).
    let mut label = vec![0u32; len];
    let mut areas: u32 = 0;
    // A label for each new area, flooded from `start` through `inside`.
    let mut new_area = |label: &mut [u32], start: usize, inside: &dyn Fn(usize) -> bool| {
        areas += 1;
        flood_label(label, start, areas, stride, inside);
    };
    // Reused as distance, if gaps are closed, and for step 3.
    let mut distance;
    if options.close_gaps == 0 {
        for i in 0..len {
            if open.get(i) && label[i] == 0 {
                new_area(&mut label, i, &|n| open.get(n));
            }
        }
        distance = vec![0u8; len];
    } else {
        // Where the brush may go (the core), as for a fill closing gaps;
        // each piece of it is an area, grown back to the walls, the areas
        // all at once (so they meet halfway in a closed gap).
        let reach = gaps::reach(options.close_gaps);
        distance = gaps::distance_to_lines(&open, w, h);
        let core = gaps::core_of(&distance, &open, reach);
        for i in 0..len {
            if core.get(i) && label[i] == 0 {
                new_area(&mut label, i, &|n| core.get(n));
            }
        }
        grow_back(&mut label, &mut distance, &open, &core, reach, stride);
        drop(core);
        // Corners and strands the brush can't reach: into the area they
        // open into (the nearest, through the open pixels).
        join_pockets(&mut label, &open, stride);
        // What's left is open pixels the brush fits nowhere in, touching
        // no area: each such piece is an area of its own.
        for i in 0..len {
            if open.get(i) && label[i] == 0 {
                new_area(&mut label, i, &|n| open.get(n));
            }
        }
    }
    let areas = areas as usize + 1; // (labels 1..areas; 0 unused)

    // Each area's size, where it starts (its first pixel, row by row: what
    // its color is picked by, so it doesn't change when an area elsewhere
    // comes or goes), and its hint color, `first`; `mixed`, the few areas
    // with hints of several colors. (Hints on walls don't count.)
    let mut size = vec![0u32; areas];
    let mut start = vec![0u32; areas];
    let mut first = vec![0u8; areas];
    let mut mixed: HashSet<u32> = HashSet::new();
    for y in 0..h {
        for x in 0..w {
            let l = label[index(x, y)] as usize;
            if l == 0 {
                continue;
            }
            if size[l] == 0 {
                start[l] = (y * w + x) as u32;
            }
            size[l] += 1;
            let c = hint(x, y);
            if c != 0 && first[l] == 0 {
                first[l] = c;
            } else if c != 0 && c != first[l] {
                mixed.insert(l as u32);
            }
        }
    }

    // An area with hints of several colors is shared out among them: each
    // of its pixels goes to the nearest hint, by steps through the area's
    // own open pixels (so a line inside it, open at one end, keeps the two
    // sides apart; owner: hints go where the user put them). A flood from
    // all the hints at once; each (area, color) a new area of its own, the
    // first color keeping the area's label (and what the flood can't reach,
    // a part joined only diagonally).
    if !mixed.is_empty() {
        let mut part: HashMap<(u32, u8), u32> = HashMap::new();
        let mut reached = Marks::new(len);
        let mut queue: VecDeque<(u32, u32)> = VecDeque::new(); // (pixel, area)
        for y in 0..h {
            for x in 0..w {
                let i = index(x, y);
                let (l, c) = (label[i], hint(x, y));
                if c == 0 || !mixed.contains(&l) {
                    continue;
                }
                let sub = *part.entry((l, c)).or_insert_with(|| {
                    if c == first[l as usize] {
                        l
                    } else {
                        first.push(c);
                        (first.len() - 1) as u32
                    }
                });
                label[i] = sub;
                reached.set(i);
                queue.push_back((i as u32, l));
            }
        }
        while let Some((i, area)) = queue.pop_front() {
            let i = i as usize;
            for n in [i - 1, i + 1, i - stride, i + stride] {
                // Still the area's label: one of its open pixels not reached
                // yet (padding and walls have none).
                if !reached.get(n) && label[n] == area {
                    label[n] = label[i];
                    reached.set(n);
                    queue.push_back((n as u32, area));
                }
            }
        }
    }
    let areas = first.len(); // (with the shares, which have hints)

    // 2. Specks: small areas with no hint lose their label, to be merged
    // into their neighbors with the walls.
    let speck: Vec<bool> = (0..areas)
        .map(|l| l > 0 && first[l] == 0 && size.get(l).is_some_and(|&n| n < options.specks))
        .collect();
    drop(size);
    for l in label.iter_mut() {
        if speck[*l as usize] {
            *l = 0;
        }
    }
    let any_area = (1..areas).any(|l| !speck[l]);

    // 3. Under the walls (and the specks): the nearest area's, by chamfer
    // distance (5 a step, 7 diagonally), in two passes over the canvas, as
    // `gaps::distance_to_lines` measures, each pixel taking the label of
    // its nearest already-visited neighbor. Capped at 255: past 51 pixels
    // from every area (inside a big solid shape of lineart), a pixel takes
    // whichever area the pass reaches it from, which is still a neighbor.
    if any_area {
        for (d, &l) in distance.iter_mut().zip(&label) {
            *d = if l == 0 { u8::MAX } else { 0 };
        }
        let s = stride as isize;
        let near = |label: &mut [u32], distance: &mut [u8], i: usize, from: [(isize, u8); 4]| {
            for (offset, step) in from {
                let n = i.wrapping_add_signed(offset);
                if label[n] == 0 {
                    continue; // padding, or not reached yet
                }
                let d = distance[n].saturating_add(step);
                if label[i] == 0 || d < distance[i] {
                    distance[i] = d;
                    label[i] = label[n];
                }
            }
        };
        let (a, b) = (STRAIGHT as u8, DIAGONAL as u8);
        for y in 0..h {
            for x in 0..w {
                let i = index(x, y);
                near(
                    &mut label,
                    &mut distance,
                    i,
                    [(-1, a), (-s - 1, b), (-s, a), (-s + 1, b)],
                );
            }
        }
        for y in (0..h).rev() {
            for x in (0..w).rev() {
                let i = index(x, y);
                near(
                    &mut label,
                    &mut distance,
                    i,
                    [(1, a), (s + 1, b), (s, a), (s - 1, b)],
                );
            }
        }
    }
    drop(distance);

    // 4. Colors. Hinted areas have theirs; the rest are picked in label
    // order, each avoiding what its neighbors already have (`pick`): the
    // hinted ones, and those picked before it (lower labels). So each area
    // needs only that list of neighbors: which areas touch (side by side,
    // once every pixel has one), as pairs (area to pick for, neighbor) in
    // one sorted list of u64s, area in the high half: 8 bytes a pair, with
    // no list per area (a dithered lineart can make an area of nearly every
    // other pixel). Repeats are dropped as they come (the same pair along a
    // border) and by sorting now and then, so the list stays near its
    // final size.
    let hinted = |l: u32| first[l as usize] != 0;
    let mut pairs: Vec<u64> = Vec::new();
    let mut tidy_at = 1 << 16;
    let mut push = |pairs: &mut Vec<u64>, pick_for: u32, neighbor: u32| {
        let pair = (pick_for as u64) << 32 | neighbor as u64;
        if pairs.last() != Some(&pair) {
            pairs.push(pair);
        }
        if pairs.len() >= tidy_at {
            pairs.sort_unstable();
            pairs.dedup();
            tidy_at = (2 * pairs.len()).max(1 << 16);
        }
    };
    for y in 0..h {
        for x in 0..w {
            let (i, l) = (index(x, y), label[index(x, y)]);
            for n in [i + 1, i + stride] {
                let m = label[n];
                if m == 0 || m == l {
                    continue; // padding, or the same area
                }
                let (low, high) = (l.min(m), l.max(m));
                if !hinted(high) {
                    push(&mut pairs, high, low); // `low` has its color first
                } else if !hinted(low) {
                    push(&mut pairs, low, high); // `high` has one from the start
                }
            }
        }
    }
    pairs.sort_unstable();
    pairs.dedup();
    let mut color = first;
    let mut taken = Vec::new();
    let mut next = 0; // into `pairs`, which are in label order
    for l in 1..areas {
        taken.clear();
        // (Every key is a real area, 1 on, so none is skipped over.)
        debug_assert!(
            pairs
                .get(next)
                .is_none_or(|&pair| (pair >> 32) as usize >= l)
        );
        while let Some(&pair) = pairs.get(next)
            && (pair >> 32) as usize == l
        {
            taken.push(color[(pair & 0xffff_ffff) as usize]);
            next += 1;
        }
        if color[l] == 0 && !speck[l] {
            color[l] = colors.pick(start[l], &taken);
        }
    }
    drop(pairs);

    // The flats: each pixel its area's color, row by row, without the
    // padding. With no area at all (every pixel a wall or a speck), one
    // color for the lot.
    let fallback = colors.pick(0, &[]);
    let mut out = Vec::with_capacity(w * h);
    for y in 0..h {
        out.extend(
            label[index(0, y)..index(0, y) + w]
                .iter()
                .map(|&l| if l == 0 { fallback } else { color[l as usize] }),
        );
    }
    out
}

/// The palette colors an area with no hint may take, and how to pick one.
pub(crate) struct AutoColors {
    /// Best first: not the lineart's, not the hints'.
    pub preferred: Vec<u8>,
    /// Then these (the hints' colors, if nothing else is free).
    pub fallback: Vec<u8>,
}

impl AutoColors {
    /// A color for an area, avoiding `taken` (its neighbors'): from the
    /// preferred colors if any is free, else the fallback ones, else any
    /// (no palette is big enough). Among the free ones, one chosen as if
    /// at random, by a hash of `seed` (where the area starts): the same
    /// area gets the same color each time, and neighbors don't all get the
    /// first color in the list.
    pub fn pick(&self, seed: u32, taken: &[u8]) -> u8 {
        let all = || self.preferred.iter().chain(&self.fallback).copied();
        let free = |list: &[u8]| -> Vec<u8> {
            list.iter()
                .copied()
                .filter(|c| !taken.contains(c))
                .collect()
        };
        debug_assert!(!self.preferred.is_empty() || !self.fallback.is_empty());
        let choose = |list: &[u8]| list[(mix(seed) % list.len() as u64) as usize];
        let preferred = free(&self.preferred);
        if !preferred.is_empty() {
            return choose(&preferred);
        }
        let fallback = free(&self.fallback);
        if !fallback.is_empty() {
            return choose(&fallback);
        }
        let any: Vec<u8> = all().collect();
        choose(&any)
    }
}

/// A well-mixed hash of `x` (SplitMix64's finisher): neighboring numbers
/// give unrelated results.
fn mix(x: u32) -> u64 {
    let mut z = (x as u64).wrapping_add(0x9e37_79b9_7f4a_7c15);
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    z ^ (z >> 31)
}

/// Give `area` to every pixel connected to `start` by steps up, down, left
/// or right through pixels `inside` says are in and that have no area yet.
/// A scanline flood, as `gaps::flood`, over padded indices (padding is
/// never inside).
fn flood_label(
    label: &mut [u32],
    start: usize,
    area: u32,
    stride: usize,
    inside: &dyn Fn(usize) -> bool,
) {
    let is_in = |label: &[u32], i: usize| label[i] == 0 && inside(i);
    let mut seeds = VecDeque::from([start]);
    while let Some(i) = seeds.pop_front() {
        if !is_in(label, i) {
            continue; // covered by a span found since it was queued
        }
        let (mut left, mut right) = (i, i + 1);
        while is_in(label, left - 1) {
            left -= 1;
        }
        while is_in(label, right) {
            right += 1;
        }
        label[left..right].fill(area);
        for row_start in [left - stride, left + stride] {
            let row_end = row_start + (right - left);
            let mut j = row_start;
            while j < row_end {
                if is_in(label, j) {
                    seeds.push_back(j);
                    while j < row_end && is_in(label, j) {
                        j += 1;
                    }
                } else {
                    j += 1;
                }
            }
        }
    }
}

/// Grow every area (labelled core) back to the walls: each open pixel
/// within `reach` of some core, by paths through open pixels, takes the
/// nearest core's area. `gaps::close` step 4 with many sides instead of
/// two: nearest first, a distance at a time, what's waiting at each
/// distance in 8 reused bitsets. `distance` comes in as distance to the
/// walls, and is reused as distance from the nearest core.
fn grow_back(
    label: &mut [u32],
    distance: &mut [u8],
    open: &Marks,
    core: &Marks,
    reach: u16,
    stride: usize,
) {
    let len = label.len();
    let s = stride as isize;
    let at = |i: usize, offset: isize| i.wrapping_add_signed(offset);
    let mut waiting: Vec<Marks> = (0..8).map(|_| Marks::new(len)).collect();
    // Distance 0: core pixels near enough a wall to reach anything.
    let edge = gaps::words_where(distance, |d| d as u16 <= reach + DIAGONAL);
    for ((word, edge), &core) in waiting[0].0.iter_mut().zip(edge).zip(&core.0) {
        *word = edge & core;
    }
    gaps::spread(core, distance, 0, u8::MAX);
    for d in 0..=reach {
        let slot = d as usize % 8;
        let mut now = std::mem::replace(&mut waiting[slot], Marks(Vec::new()));
        for (word, bits) in now.0.iter_mut().enumerate() {
            while *bits != 0 {
                let i = word * 64 + bits.trailing_zeros() as usize;
                *bits &= *bits - 1;
                if distance[i] as u16 != d {
                    continue; // queued, then reached sooner another way
                }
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
                    if !open.get(n) {
                        continue;
                    }
                    // Diagonally only past open pixels on both sides of
                    // the corner (as in `gaps.rs`).
                    let diagonal = dx != 0 && dy != 0;
                    if diagonal && !(open.get(at(i, dx)) && open.get(at(i, dy * s))) {
                        continue;
                    }
                    let nd = d + if diagonal { DIAGONAL } else { STRAIGHT };
                    if nd <= reach && nd < distance[n] as u16 {
                        distance[n] = nd as u8;
                        label[n] = label[i];
                        waiting[nd as usize % 8].set(n);
                    }
                }
            }
        }
        waiting[slot] = now;
    }
}

/// Open pixels with no area yet that touch one (by steps up, down, left or
/// right through open pixels) join the nearest: a flood from every area's
/// edge at once.
fn join_pockets(label: &mut [u32], open: &Marks, stride: usize) {
    let mut queue: VecDeque<u32> = VecDeque::new();
    let pocket = |label: &[u32], n: usize| open.get(n) && label[n] == 0;
    for i in 0..label.len() {
        if label[i] != 0
            && [i - 1, i + 1, i - stride, i + stride]
                .iter()
                .any(|&n| pocket(label, n))
        {
            queue.push_back(i as u32);
        }
    }
    while let Some(i) = queue.pop_front() {
        let i = i as usize;
        for n in [i - 1, i + 1, i - stride, i + stride] {
            if pocket(label, n) {
                label[n] = label[i];
                queue.push_back(n as u32);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Run colorize on a picture drawn in text: `#` a wall, a digit a hint
    /// of that color on an open pixel, `.` open. Returns the flats as text,
    /// one digit per pixel.
    fn run(picture: &[&str], colors: AutoColors, options: ColorizeOptions) -> Vec<String> {
        let rows: Vec<&[u8]> = picture.iter().map(|r| r.as_bytes()).collect();
        let (w, h) = (rows[0].len(), rows.len());
        let flats = colorize(
            w,
            h,
            |x, y| rows[y][x] == b'#',
            |x, y| rows[y][x].wrapping_sub(b'0').min(10) % 10,
            &colors,
            options,
        );
        flats
            .chunks(w)
            .map(|row| row.iter().map(|&c| char::from(b'0' + c)).collect())
            .collect()
    }

    fn palette(preferred: &[u8]) -> AutoColors {
        AutoColors {
            preferred: preferred.to_vec(),
            fallback: Vec::new(),
        }
    }

    #[test]
    fn hinted_areas_take_their_color_and_meet_under_the_line() {
        // Two areas split by a line 4 wide; hints 1 and 2. Every pixel gets
        // a color, and the line is shared down its middle.
        let flats = run(
            &["....####....", ".1..####..2.", "....####...."],
            palette(&[7]),
            ColorizeOptions::default(),
        );
        assert_eq!(flats, ["111111222222"; 3].map(String::from));
    }

    #[test]
    fn an_area_with_several_hints_is_shared_out_by_the_nearest() {
        let flats = run(&["1........2"], palette(&[7]), ColorizeOptions::default());
        assert_eq!(flats, ["1111122222"]);
    }

    #[test]
    fn hints_sharing_an_area_go_around_a_line_inside_it() {
        // One area (the line is open below), hint 1 left of the line, 2
        // far right. The right of the line is nearer 1 straight across, but
        // through the area it's around the line's end: it goes to 2.
        let picture = [
            "1..#.....",
            "...#.....",
            "...#.....",
            "...#.....",
            ".........",
            "........2",
        ];
        let flats = run(&picture, palette(&[7]), ColorizeOptions::default());
        for row in &flats[..3] {
            assert_eq!(&row[..3], "111", "{flats:#?}");
            assert_eq!(&row[4..], "22222", "{flats:#?}");
        }
    }

    #[test]
    fn an_unhinted_area_keeps_its_color_when_another_comes_before_it() {
        // Colors are picked by where an area starts, not by its number. A
        // blocker splitting the top area makes one more area before the
        // bottom one (renumbering it), but the bottom one starts where it
        // did and touches only the hinted middle: it keeps its color.
        let colors = || palette(&[2, 3, 4, 5, 6, 7, 8, 9]);
        let before = ["........", "########", "...1....", "########", "........"];
        let after = ["...#....", "########", "...1....", "########", "........"];
        for seed in 0..4 {
            // (Several layouts, so it isn't one lucky hash.)
            let shift = |p: &[&str]| -> Vec<String> {
                p.iter()
                    .map(|r| format!("{}{r}", ".".repeat(seed)))
                    .collect()
            };
            let (b, a) = (shift(&before), shift(&after));
            let b: Vec<&str> = b.iter().map(String::as_str).collect();
            let a: Vec<&str> = a.iter().map(String::as_str).collect();
            let b = run(&b, colors(), ColorizeOptions::default());
            let a = run(&a, colors(), ColorizeOptions::default());
            assert_eq!(b[4], a[4], "{b:#?} {a:#?}");
        }
    }

    #[test]
    fn a_dithered_lineart_stays_within_its_memory() {
        // A checkerboard of walls (50% dither): every open pixel an area of
        // its own, with specks 0, the most areas a canvas can have. Areas
        // cost by the area, so bound them: well under 40 bytes a pixel.
        let (w, h) = (512, 512);
        let colors = palette(&[2, 3, 4, 5]);
        let (flats, peak) = crate::test_alloc::peak_during(|| {
            colorize(
                w,
                h,
                |x, y| (x + y) % 2 == 0,
                |_, _| 0,
                &colors,
                ColorizeOptions::default(),
            )
        });
        assert!(flats.iter().all(|&c| c != 0));
        let per_pixel = peak / (w * h);
        assert!(per_pixel < 40, "{per_pixel} bytes a pixel");
    }

    #[test]
    fn unhinted_areas_get_palette_colors_that_differ_from_their_neighbors() {
        // Three areas in a row: the middle one hinted 1; the outer two
        // unhinted, each touching only the middle. With colors 1 (a hint's)
        // and 3, 4 to pick from, the outer two avoid 1.
        let colors = AutoColors {
            preferred: vec![3, 4],
            fallback: vec![1],
        };
        let flats = run(&["...#.1.#..."], colors, ColorizeOptions::default());
        let row = flats[0].as_bytes();
        assert!(row[0] != b'1' && row[10] != b'1', "{flats:?}");
        assert_eq!(&flats[0][4..7], "111");
        // And two unhinted areas side by side differ, where they can.
        let flats = run(&["....#...."], palette(&[3, 4]), ColorizeOptions::default());
        let row = flats[0].as_bytes();
        assert_ne!(row[0], row[8], "{flats:?}");
    }

    #[test]
    fn specks_merge_into_their_neighbors() {
        // A 1×1 open pixel boxed in by walls, inside a hinted area: a
        // speck, merged into it; with specks 0 it keeps its own (unhinted)
        // color.
        let picture = [".......", "..###..", "1.#.#..", "..###..", "......."];
        let merged = run(
            &picture,
            palette(&[5]),
            ColorizeOptions {
                specks: 4,
                close_gaps: 0,
            },
        );
        assert!(
            merged.iter().all(|r| r.chars().all(|c| c == '1')),
            "{merged:?}"
        );
        let kept = run(&picture, palette(&[5]), ColorizeOptions::default());
        assert_eq!(&kept[2][3..4], "5", "{kept:?}");
    }

    #[test]
    fn closing_gaps_keeps_a_broken_outline_apart() {
        // A box with a 2-pixel gap in its right side, hinted inside (1)
        // and outside (2): without closing, one area shared by nearest
        // hint; closing gaps of 4, the inside is all 1 and the outside 2.
        let mut picture = vec!["....................".to_string()];
        picture.push("..#########.........".into());
        for y in 0..8 {
            let side = if y == 3 || y == 4 { '.' } else { '#' };
            let hint = if y == 2 { '1' } else { '.' };
            picture.push(format!("..#..{hint}....{side}........2"));
        }
        picture.push("..#########.........".into());
        picture.push("....................".into());
        let picture: Vec<&str> = picture.iter().map(String::as_str).collect();
        let closed = run(
            &picture,
            palette(&[7]),
            ColorizeOptions {
                close_gaps: 4,
                specks: 0,
            },
        );
        for row in &closed[2..10] {
            assert_eq!(&row[3..10], "1111111", "{closed:#?}");
            assert_eq!(&row[11..], "222222222", "{closed:#?}");
        }
    }

    #[test]
    fn with_no_area_at_all_every_pixel_still_gets_a_color() {
        let flats = run(&["###", "###"], palette(&[6]), ColorizeOptions::default());
        assert_eq!(flats, ["666", "666"]);
    }

    #[test]
    fn the_same_drawing_gets_the_same_colors() {
        let picture = ["..#..#..#..", "..#..#..#.."];
        let colors = || palette(&[2, 3, 4, 5, 6]);
        let a = run(&picture, colors(), ColorizeOptions::default());
        let b = run(&picture, colors(), ColorizeOptions::default());
        assert_eq!(a, b);
    }
}
