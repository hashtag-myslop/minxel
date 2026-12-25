//! Turning a stamp's polygon into pixels.
//!
//! **Scanline filling.** For each pixel row the polygon covers, find where
//! the polygon's edges cross the row's center line, sort those crossings left
//! to right, and paint the runs that are inside. That's one pass over the
//! edges per row, much cheaper than testing every pixel against every edge,
//! and it hands the layer whole row spans to write.
//!
//! **Which pixels count.** A pixel is painted when its *center* is inside the
//! shape: one exact rule, so the same polygon always paints the same pixels.
//! (Shapes too thin to cover any center are the caller's to handle; see
//! `pixel_line`.)
//!
//! **Inside, for self-crossing outlines: the nonzero rule.** Walking along a
//! row, each edge crossing adds +1 or −1 depending on the edge's direction;
//! wherever the running total isn't zero, we're inside. A star drawn as one
//! self-crossing outline therefore fills completely, as people expect.
//!
//! **Active edges.** Big round stamps have hundreds of edges, but any one row
//! crosses only a few. Edges are sorted by their top once per stamp; walking
//! down the rows, an edge joins the "active" list when the rows reach its
//! top and leaves it past its bottom, so each row only looks at the edges
//! that can cross it.

use std::ops::Range;

use super::geometry::Vec2;
use crate::error::Error;

/// Called with `(row, first column, end column)`, end excluded.
pub(crate) type SpanSink<'a> = dyn FnMut(i32, i32, i32) -> Result<(), Error> + 'a;

/// One polygon edge that crosses at least one row center line.
struct Edge {
    /// The edge's ends, always stored top end first (whatever the polygon's
    /// direction), so the same edge walked either way computes bit-identical
    /// crossings. (Otherwise a zero-area shape, whose edges come in reversed
    /// pairs, could get a sliver one rounding error wide that "covers" a
    /// pixel center.) It covers row centers `c` with `top.y <= c <
    /// bottom.y`: half-open, so a row passing exactly through a vertex
    /// counts it once.
    top: Vec2,
    bottom: Vec2,
    /// +1 for edges going down in the polygon's direction, −1 going up.
    winding: i32,
}

/// Reusable working memory, so filling allocates nothing per stamp.
#[derive(Default)]
pub(crate) struct Filler {
    edges: Vec<Edge>,
    /// Indices into `edges` of those crossing the current row.
    active: Vec<usize>,
    crossings: Vec<(f64, i32)>,
}

impl Filler {
    /// Fill `polygon` (pixel coordinates), painting only rows within `rows`
    /// (typically the canvas).
    ///
    /// Returns whether the polygon covers any pixel center *at all*, on
    /// those rows or off them. "No" means the shape is too thin to fill
    /// (callers then draw it as a one-pixel line). Rows off the canvas are only
    /// examined when the visible ones painted nothing, and only until one
    /// covers a center.
    pub fn fill(
        &mut self,
        polygon: &[Vec2],
        rows: Range<i32>,
        sink: &mut SpanSink,
    ) -> Result<bool, Error> {
        self.edges.clear();
        for i in 0..polygon.len() {
            let (from, to) = (polygon[i], polygon[(i + 1) % polygon.len()]);
            if from.y == to.y {
                continue; // horizontal edges never cross a row's center line
            }
            let (top, bottom, winding) = if to.y > from.y {
                (from, to, 1)
            } else {
                (to, from, -1)
            };
            self.edges.push(Edge {
                top,
                bottom,
                winding,
            });
        }
        if self.edges.is_empty() {
            return Ok(false);
        }
        self.edges.sort_by(|a, b| a.top.y.total_cmp(&b.top.y));
        let top = self.edges[0].top.y;
        let bottom = self.edges.iter().map(|e| e.bottom.y).fold(top, f64::max);
        // Rows whose centers (y + 0.5) lie in [top, bottom).
        let all = libm::ceil(top - 0.5) as i32..libm::ceil(bottom - 0.5) as i32;
        let visible = all.start.max(rows.start)..all.end.min(rows.end);
        if self.scan(visible, Some(sink))? {
            return Ok(true);
        }
        let above = all.start..all.end.min(rows.start);
        let below = all.start.max(rows.end)..all.end;
        Ok(self.scan(above, None)? || self.scan(below, None)?)
    }

    /// Scan `rows` top to bottom. With a sink, paint every inside run and
    /// return whether there was one; without, return at the first one.
    fn scan(&mut self, rows: Range<i32>, mut sink: Option<&mut SpanSink>) -> Result<bool, Error> {
        let mut covered = false;
        let mut next = 0; // the next edge (by top) to join the active list
        self.active.clear();
        for y in rows {
            let center = y as f64 + 0.5;
            while next < self.edges.len() && self.edges[next].top.y <= center {
                self.active.push(next);
                next += 1;
            }
            let edges = &self.edges;
            self.active.retain(|&e| edges[e].bottom.y > center);

            self.crossings.clear();
            for &e in &self.active {
                let Edge {
                    top,
                    bottom,
                    winding,
                } = edges[e];
                let x = top.x + (center - top.y) * (bottom.x - top.x) / (bottom.y - top.y);
                self.crossings.push((x, winding));
            }
            // Sort by position. Ties are broken by winding so the order,
            // and therefore the result, never depends on edge order.
            self.crossings
                .sort_by(|a, b| a.0.total_cmp(&b.0).then(a.1.cmp(&b.1)));
            let mut total = 0;
            let mut start = 0.0;
            for &(x, winding) in &self.crossings {
                let before = total;
                total += winding;
                if before == 0 && total != 0 {
                    start = x;
                } else if before != 0 && total == 0 {
                    // Pixels whose centers fall in [start, x).
                    let x0 = libm::ceil(start - 0.5) as i32;
                    let x1 = libm::ceil(x - 0.5) as i32;
                    if x1 > x0 {
                        covered = true;
                        match sink.as_mut() {
                            Some(sink) => sink(y, x0, x1)?,
                            None => return Ok(true),
                        }
                    }
                }
            }
        }
        Ok(covered)
    }
}

/// Draw a one-pixel-wide line from `from` to `to` (pixel coordinates):
/// Bresenham's algorithm between the pixels the two ends belong to, integer
/// steps only. Equal ends paint one pixel.
///
/// **Which pixel a point belongs to** follows the fill rule, which counts a
/// shape's left and top edges as inside: a point exactly on a pixel edge
/// belongs to the pixel left of (or above) it. So pixel `i` owns
/// `(i, i + 1]`, and a tiny round stamp centered on a pixel edge paints the
/// same pixel whether it's just big enough to be filled or drawn this way.
///
/// The result doesn't depend on which end is `from`: the ends are put in a
/// fixed order first (Bresenham breaks ties differently in each direction,
/// and a line tip turned 180° is the same shape).
pub(crate) fn pixel_line(from: Vec2, to: Vec2, sink: &mut SpanSink) -> Result<(), Error> {
    let row_first = |p: Vec2| {
        let (x, y) = pixel_of(p);
        (y, x) // (row, column): sorts by row
    };
    let (a, b) = (row_first(from), row_first(to));
    let ((y0, x0), (y1, x1)) = (a.min(b), a.max(b));
    bresenham(x0, y0, x1, y1, sink)
}

/// The pixel `(x, y)` a point belongs to (see `pixel_line`): pixel `i` owns
/// `(i, i + 1]`.
pub(crate) fn pixel_of(p: Vec2) -> (i32, i32) {
    let owner = |v: f64| libm::ceil(v) as i32 - 1;
    (owner(p.x), owner(p.y))
}

fn bresenham(x0: i32, y0: i32, x1: i32, y1: i32, sink: &mut SpanSink) -> Result<(), Error> {
    let (dx, dy) = ((x1 - x0).abs(), -(y1 - y0).abs());
    let (sx, sy) = (if x0 < x1 { 1 } else { -1 }, if y0 < y1 { 1 } else { -1 });
    let (mut x, mut y, mut err) = (x0, y0, dx + dy);
    loop {
        sink(y, x, x + 1)?;
        if x == x1 && y == y1 {
            return Ok(());
        }
        let e2 = 2 * err;
        if e2 >= dy {
            err += dy;
            x += sx;
        }
        if e2 <= dx {
            err += dx;
            y += sy;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Fill into a small grid and return it as text rows ('#' painted).
    fn draw(polygon: &[Vec2], w: i32, h: i32) -> Vec<String> {
        let mut grid = vec![vec!['.'; w as usize]; h as usize];
        let mut sink = |y: i32, x0: i32, x1: i32| {
            for x in x0.max(0)..x1.min(w) {
                grid[y as usize][x as usize] = '#';
            }
            Ok(())
        };
        Filler::default().fill(polygon, 0..h, &mut sink).unwrap();
        grid.into_iter().map(|r| r.into_iter().collect()).collect()
    }

    fn v(x: f64, y: f64) -> Vec2 {
        Vec2::new(x, y)
    }

    #[test]
    fn a_square_covers_exactly_the_pixel_centers_inside() {
        let square = [v(1.0, 1.0), v(4.0, 1.0), v(4.0, 3.0), v(1.0, 3.0)];
        assert_eq!(
            draw(&square, 6, 4),
            ["......", ".###..", ".###..", "......"]
        );
    }

    #[test]
    fn concave_shapes_leave_their_notch_empty() {
        // A "U": the notch between x=2..4, y=0..3 stays empty.
        let u = [
            v(0.0, 0.0),
            v(2.0, 0.0),
            v(2.0, 3.0),
            v(4.0, 3.0),
            v(4.0, 0.0),
            v(6.0, 0.0),
            v(6.0, 5.0),
            v(0.0, 5.0),
        ];
        assert_eq!(
            draw(&u, 6, 5),
            ["##..##", "##..##", "##..##", "######", "######"]
        );
    }

    #[test]
    fn a_self_crossing_star_fills_its_center_with_the_nonzero_rule() {
        // A pentagram drawn as one crossing path: even-odd would leave the
        // middle hollow; nonzero fills it.
        let star: Vec<Vec2> = (0..5)
            .map(|i| {
                let a = (i as f64 * 144.0 - 90.0).to_radians();
                v(10.0 + 9.0 * libm::cos(a), 10.0 + 9.0 * libm::sin(a))
            })
            .collect();
        let rows = draw(&star, 20, 20);
        assert_eq!(rows[10].as_bytes()[10], b'#');
    }

    #[test]
    fn edge_and_vertex_rows_are_counted_once() {
        // A diamond with vertices exactly on pixel-center rows.
        let diamond = [v(4.0, 0.5), v(7.5, 4.0), v(4.0, 7.5), v(0.5, 4.0)];
        let rows = draw(&diamond, 8, 8);
        // Symmetric top/bottom, and the top vertex row paints at most a sliver.
        assert_eq!(rows[1], rows[6]);
        assert_eq!(rows[2], rows[5]);
    }

    #[test]
    fn rows_outside_the_range_are_skipped() {
        let tall = [v(0.0, -100.0), v(2.0, -100.0), v(2.0, 100.0), v(0.0, 100.0)];
        let mut rows_seen = Vec::new();
        let mut sink = |y: i32, _: i32, _: i32| {
            rows_seen.push(y);
            Ok(())
        };
        Filler::default().fill(&tall, 0..3, &mut sink).unwrap();
        assert_eq!(rows_seen, vec![0, 1, 2]);
    }

    #[test]
    fn coverage_off_the_visible_rows_still_counts() {
        // A shape that only covers centers above row 0 paints nothing, but
        // does cover pixels, so the caller mustn't treat it as too thin.
        let above = [v(0.0, -10.0), v(4.0, -10.0), v(4.0, 0.3), v(0.0, 0.3)];
        let mut painted = false;
        let mut sink = |_: i32, _: i32, _: i32| {
            painted = true;
            Ok(())
        };
        assert!(Filler::default().fill(&above, 0..8, &mut sink).unwrap());
        assert!(!painted);
        // A sliver between row centers covers nothing anywhere.
        let sliver = [v(0.0, 2.6), v(9.0, 2.6), v(9.0, 3.4), v(0.0, 3.4)];
        let mut sink = |_: i32, _: i32, _: i32| Ok(());
        assert!(!Filler::default().fill(&sliver, 0..8, &mut sink).unwrap());
    }

    #[test]
    fn pixel_lines_connect_their_ends() {
        let mut pixels = Vec::new();
        let mut sink = |y: i32, x0: i32, x1: i32| {
            pixels.extend((x0..x1).map(|x| (x, y)));
            Ok(())
        };
        pixel_line(v(0.5, 0.5), v(3.5, 3.5), &mut sink).unwrap();
        assert_eq!(pixels, vec![(0, 0), (1, 1), (2, 2), (3, 3)]);
    }
}
