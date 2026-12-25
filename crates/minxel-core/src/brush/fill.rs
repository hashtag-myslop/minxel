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
//!
//! **Inside, for self-crossing outlines: the nonzero rule.** Walking along a
//! row, each edge crossing adds +1 or −1 depending on the edge's direction;
//! wherever the running total isn't zero, we're inside. A star drawn as one
//! self-crossing outline therefore fills completely, as people expect.

use super::geometry::Vec2;
use crate::error::Error;

/// Called with `(row, first column, end column)`, end excluded.
pub(crate) type SpanSink<'a> = dyn FnMut(i32, i32, i32) -> Result<(), Error> + 'a;

/// Reusable working memory, so filling allocates nothing per stamp.
#[derive(Default)]
pub(crate) struct Filler {
    crossings: Vec<(f64, i32)>,
}

impl Filler {
    /// Fill `polygon` (pixel coordinates), visiting only rows within `rows`
    /// (typically the canvas). Returns whether any pixel was painted.
    pub fn fill(
        &mut self,
        polygon: &[Vec2],
        rows: std::ops::Range<i32>,
        sink: &mut SpanSink,
    ) -> Result<bool, Error> {
        if polygon.len() < 3 {
            return Ok(false);
        }
        let min_y = polygon.iter().map(|p| p.y).fold(f64::INFINITY, f64::min);
        let max_y = polygon
            .iter()
            .map(|p| p.y)
            .fold(f64::NEG_INFINITY, f64::max);
        // Rows whose centers (y + 0.5) lie within [min_y, max_y].
        let first = (libm::ceil(min_y - 0.5) as i32).max(rows.start);
        let last = (libm::floor(max_y - 0.5) as i32).min(rows.end - 1);
        let mut painted = false;
        for y in first..=last {
            let center = y as f64 + 0.5;
            self.crossings.clear();
            for i in 0..polygon.len() {
                let (p, q) = (polygon[i], polygon[(i + 1) % polygon.len()]);
                // Half-open test (`<=` at one end, `<` at the other), so a
                // row passing exactly through a vertex counts it once.
                let winding = if p.y <= center && q.y > center {
                    1
                } else if q.y <= center && p.y > center {
                    -1
                } else {
                    continue;
                };
                let x = p.x + (center - p.y) * (q.x - p.x) / (q.y - p.y);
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
                        sink(y, x0, x1)?;
                        painted = true;
                    }
                }
            }
        }
        Ok(painted)
    }
}

/// Draw a one-pixel line through the polygon's points in order (for tips
/// with no area, such as a two-point line). Uses Bresenham's algorithm on
/// the pixels containing the points: integer steps only.
pub(crate) fn hairline(points: &[Vec2], sink: &mut SpanSink) -> Result<(), Error> {
    let pixel = |p: Vec2| (libm::floor(p.x) as i32, libm::floor(p.y) as i32);
    match points {
        [] => Ok(()),
        [p] => {
            let (x, y) = pixel(*p);
            sink(y, x, x + 1)
        }
        _ => {
            for pair in points.windows(2) {
                let (x0, y0) = pixel(pair[0]);
                let (x1, y1) = pixel(pair[1]);
                bresenham(x0, y0, x1, y1, sink)?;
            }
            Ok(())
        }
    }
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
    fn hairlines_connect_their_points() {
        let mut pixels = Vec::new();
        let mut sink = |y: i32, x0: i32, x1: i32| {
            pixels.extend((x0..x1).map(|x| (x, y)));
            Ok(())
        };
        hairline(&[v(0.5, 0.5), v(3.5, 3.5)], &mut sink).unwrap();
        assert_eq!(pixels, vec![(0, 0), (1, 1), (2, 2), (3, 3)]);
    }
}
