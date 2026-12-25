//! Geometry for brush tips: points, transforms, and turning a tip's outline
//! (with rounded corners) into a plain polygon that stamps can fill quickly.
//!
//! All coordinates are `f64`. Basic arithmetic on floating-point numbers is
//! identical on every platform, including WebAssembly; only functions like
//! sine and cosine can differ between system math libraries. So those come
//! from the pure-Rust `libm` crate, which computes the same bits everywhere.
//! That keeps brush output deterministic (see docs/brush-engine.md §7).

use std::f64::consts::TAU;

use super::TipPoint;

/// A 2D point or vector.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Vec2 {
    pub x: f64,
    pub y: f64,
}

impl Vec2 {
    pub const fn new(x: f64, y: f64) -> Self {
        Self { x, y }
    }

    pub fn add(self, o: Vec2) -> Vec2 {
        Vec2::new(self.x + o.x, self.y + o.y)
    }

    pub fn sub(self, o: Vec2) -> Vec2 {
        Vec2::new(self.x - o.x, self.y - o.y)
    }

    pub fn scale(self, k: f64) -> Vec2 {
        Vec2::new(self.x * k, self.y * k)
    }

    pub fn dot(self, o: Vec2) -> f64 {
        self.x * o.x + self.y * o.y
    }

    /// The z part of the 3D cross product: positive if `o` turns
    /// counter-clockwise from `self` (in math axes).
    pub fn cross(self, o: Vec2) -> f64 {
        self.x * o.y - self.y * o.x
    }

    pub fn length(self) -> f64 {
        libm::sqrt(self.dot(self))
    }

    /// Unit-length copy, or `None` for a (near-)zero vector.
    pub fn normalized(self) -> Option<Vec2> {
        let len = self.length();
        (len > 1e-12).then(|| self.scale(1.0 / len))
    }
}

/// An affine transform: `p ↦ (a·x + b·y + tx, c·x + d·y + ty)`. Rotation,
/// scaling and translation, composed into one matrix so each tip vertex is
/// transformed with a handful of multiplications.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Affine {
    a: f64,
    b: f64,
    c: f64,
    d: f64,
    tx: f64,
    ty: f64,
}

impl Affine {
    pub const IDENTITY: Affine = Affine {
        a: 1.0,
        b: 0.0,
        c: 0.0,
        d: 1.0,
        tx: 0.0,
        ty: 0.0,
    };

    /// Rotation by `degrees` (clockwise on screen, where y points down).
    pub fn rotation(degrees: f64) -> Affine {
        let r = degrees.to_radians();
        let (s, c) = (libm::sin(r), libm::cos(r));
        Affine {
            a: c,
            b: -s,
            c: s,
            d: c,
            ..Affine::IDENTITY
        }
    }

    pub fn scaling(sx: f64, sy: f64) -> Affine {
        Affine {
            a: sx,
            d: sy,
            ..Affine::IDENTITY
        }
    }

    pub fn translation(t: Vec2) -> Affine {
        Affine {
            tx: t.x,
            ty: t.y,
            ..Affine::IDENTITY
        }
    }

    /// The transform that applies `first`, then `self`:
    /// `self.after(first).apply(p) == self.apply(first.apply(p))`.
    pub fn after(self, first: Affine) -> Affine {
        Affine {
            a: self.a * first.a + self.b * first.c,
            b: self.a * first.b + self.b * first.d,
            c: self.c * first.a + self.d * first.c,
            d: self.c * first.b + self.d * first.d,
            tx: self.a * first.tx + self.b * first.ty + self.tx,
            ty: self.c * first.tx + self.d * first.ty + self.ty,
        }
    }

    pub fn apply(self, p: Vec2) -> Vec2 {
        Vec2::new(
            self.a * p.x + self.b * p.y + self.tx,
            self.c * p.x + self.d * p.y + self.ty,
        )
    }
}

/// Largest distance, in pixels, a curve's polygon may stray from the true
/// curve. A quarter pixel is invisible with hard pixels.
const CURVE_TOLERANCE_PX: f64 = 0.25;
/// Longest angle one segment may span, whatever the tolerance allows: 45°,
/// so even a tiny circle is at least an octagon. (With the tolerance alone,
/// a 1-pixel circle would be a triangle, whose footprint would change as
/// the brush rotates.)
const MAX_SEGMENT_ANGLE: f64 = std::f64::consts::FRAC_PI_4;
/// Most segments per arc. Enough to hold the tolerance on a full circle of
/// radius 1 tip unit at `MAX_TIP_BOX_PX` (about 200 segments); the limit
/// only guards against runaway numbers.
const MAX_ARC_SEGMENTS: usize = 256;

/// Turn tip points (with corner radii) into a polygon, in tip units.
///
/// `px_per_unit` is the most screen pixels one tip unit will cover in this
/// stroke: curves get enough segments to look smooth at that size.
///
/// - one point: a circle of its radius;
/// - two points: the outline around two circles (a line, capsule or
///   teardrop); with zero radii, a zero-area line (drawn one pixel wide);
/// - three or more points: the polygon through them, each corner rounded by
///   its radius (a "fillet": an arc tangent to both edges). A radius on an
///   outward corner rounds it off; on an inward (concave) corner it fills
///   the notch with a curve.
///
/// Repeated points (the same point twice in a row, or the last point
/// repeating the first) are merged first, keeping the bigger radius. So a
/// tip like [A, A, B] is the two-point tip [A, B], not a polygon with an
/// empty edge.
pub(crate) fn flatten(points: &[TipPoint], px_per_unit: f64) -> Vec<Vec2> {
    let points = merge_repeats(points);
    let pts: Vec<Vec2> = points.iter().map(|p| Vec2::new(p.x, p.y)).collect();
    match points.len() {
        0 => Vec::new(),
        1 => circle(pts[0], points[0].radius, px_per_unit),
        2 => two_circles(
            pts[0],
            points[0].radius,
            pts[1],
            points[1].radius,
            px_per_unit,
        ),
        _ => rounded_polygon(&pts, &points, px_per_unit),
    }
}

/// Merge consecutive identical points (the outline is closed, so the last
/// and first count as consecutive), keeping the bigger radius.
pub(crate) fn merge_repeats(points: &[TipPoint]) -> Vec<TipPoint> {
    let same = |a: &TipPoint, b: &TipPoint| a.x == b.x && a.y == b.y;
    let mut out: Vec<TipPoint> = Vec::with_capacity(points.len());
    for &p in points {
        match out.last_mut() {
            Some(last) if same(last, &p) => last.radius = last.radius.max(p.radius),
            _ => out.push(p),
        }
    }
    if out.len() > 1 && same(&out[0], &out[out.len() - 1]) {
        let last = out.pop().expect("more than one point");
        out[0].radius = out[0].radius.max(last.radius);
    }
    out
}

/// How many straight segments an arc of `sweep` radians and radius
/// `radius_px` needs to stay within `CURVE_TOLERANCE_PX` of the true curve.
fn arc_segments(sweep: f64, radius_px: f64) -> usize {
    // A chord spanning angle θ deviates from its arc by r·(1 − cos(θ/2)).
    // Solve for the largest θ within tolerance. (Arcs smaller than the
    // tolerance could be a single chord; the angle limit still applies.)
    let step = if radius_px > CURVE_TOLERANCE_PX {
        2.0 * libm::acos(1.0 - CURVE_TOLERANCE_PX / radius_px)
    } else {
        MAX_SEGMENT_ANGLE
    };
    let n = libm::ceil(sweep.abs() / step.min(MAX_SEGMENT_ANGLE)) as usize;
    n.clamp(1, MAX_ARC_SEGMENTS)
}

/// Points along an arc around `center` from `start` (an absolute angle)
/// sweeping `sweep` radians, both ends included.
fn arc(center: Vec2, radius: f64, start: f64, sweep: f64, px_per_unit: f64) -> Vec<Vec2> {
    let n = arc_segments(sweep, radius * px_per_unit);
    (0..=n)
        .map(|i| {
            let angle = start + sweep * (i as f64 / n as f64);
            center.add(Vec2::new(libm::cos(angle), libm::sin(angle)).scale(radius))
        })
        .collect()
}

/// A circle as a polygon, symmetric about both axes: its segment count is a
/// multiple of 4, and its vertices sit half a step off the axes, so it has
/// edges facing straight up, down, left and right. Squashed into an
/// ellipse, its narrowest band then runs exactly along the ellipse's axis
/// (with a vertex on each axis instead, a thin squashed nib would draw its
/// line a few degrees tilted).
fn circle(center: Vec2, radius: f64, px_per_unit: f64) -> Vec<Vec2> {
    if radius <= 0.0 {
        return vec![center];
    }
    let n = arc_segments(TAU, radius * px_per_unit).next_multiple_of(4);
    let step = TAU / n as f64;
    (0..n)
        .map(|i| {
            let angle = (i as f64 + 0.5) * step;
            center.add(Vec2::new(libm::cos(angle), libm::sin(angle)).scale(radius))
        })
        .collect()
}

/// The convex outline around two circles (possibly of different sizes):
/// each circle's points, then the convex hull of them all.
fn two_circles(a: Vec2, ra: f64, b: Vec2, rb: f64, px_per_unit: f64) -> Vec<Vec2> {
    if ra <= 0.0 && rb <= 0.0 {
        return vec![a, b]; // a plain line
    }
    let mut points = circle(a, ra, px_per_unit);
    points.extend(circle(b, rb, px_per_unit));
    convex_hull(points)
}

/// The polygon through `pts`, with each corner rounded by its radius.
fn rounded_polygon(pts: &[Vec2], tip: &[TipPoint], px_per_unit: f64) -> Vec<Vec2> {
    let n = pts.len();
    let mut out = Vec::new();
    for i in 0..n {
        let (prev, here, next) = (pts[(i + n - 1) % n], pts[i], pts[(i + 1) % n]);
        let radius = tip[i].radius;
        let to_prev = prev.sub(here);
        let to_next = next.sub(here);
        let (Some(u), Some(w)) = (to_prev.normalized(), to_next.normalized()) else {
            out.push(here); // a (nearly) repeated point: nothing to round
            continue;
        };
        // φ is the angle between the two edges at this corner (0..π).
        let cos_phi = u.dot(w).clamp(-1.0, 1.0);
        if radius <= 0.0 || cos_phi > 1.0 - 1e-9 || cos_phi < -1.0 + 1e-9 {
            out.push(here); // sharp, or a straight line / spike: no fillet
            continue;
        }
        let half_sin = libm::sqrt((1.0 - cos_phi) / 2.0); // sin(φ/2)
        let half_cos = libm::sqrt((1.0 + cos_phi) / 2.0); // cos(φ/2)
        // The fillet touches each edge at distance d from the corner:
        // d = r / tan(φ/2). It can use at most half of each edge, so a
        // neighbouring corner has room for its own fillet.
        let max_d = (to_prev.length().min(to_next.length())) / 2.0;
        let d = (radius * half_cos / half_sin).min(max_d);
        let r = d * half_sin / half_cos; // the radius that fits
        let bisector = u.add(w).normalized().expect("edges aren't opposite");
        let center = here.add(bisector.scale(r / half_sin));
        let t1 = here.add(u.scale(d));
        let t2 = here.add(w.scale(d));
        // Sweep from t1 to t2 around the center, the short way (the arc's
        // angle is π − φ, always under π).
        let a1 = t1.sub(center);
        let a2 = t2.sub(center);
        let start = libm::atan2(a1.y, a1.x);
        let sweep = libm::atan2(a1.cross(a2), a1.dot(a2));
        out.extend(arc(center, r, start, sweep, px_per_unit));
    }
    out
}

/// Hull points closer than this (in tip units, after the cage: about a
/// billionth of the tip box) are treated as one.
const MERGE_DISTANCE: f64 = 1e-9;

/// The narrowest band (strip between two parallel lines) a shape fits in.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) struct Band {
    /// The band's width: the shape's narrowest width. Across a capsule, its
    /// thickness; across a circle, its diameter. Zero for a line or a point.
    pub width: f64,
    /// The band's center line, over the shape's whole extent along it: the
    /// line a shape too thin for pixels is drawn as.
    pub from: Vec2,
    pub to: Vec2,
}

/// The narrowest band holding `points` (which must not be empty).
///
/// "Rotating calipers": the narrowest band always has one side along one of
/// the convex hull's edges, and as we walk the edges in order, the hull
/// point farthest from the current edge only ever moves forward. So one lap
/// around the hull checks every candidate.
pub(crate) fn narrowest_band(points: &[Vec2]) -> Band {
    let mut hull = convex_hull(points.to_vec());
    // Merge hull points a rounding error apart (where two rounded corners
    // meet, one corner's arc end and the next one's start are computed
    // differently). An edge that short has no meaningful direction, and
    // the calipers below would measure distances from it in a random one.
    let near = |p: &Vec2, q: &Vec2| p.sub(*q).length() < MERGE_DISTANCE;
    hull.dedup_by(|p, q| near(p, q));
    while hull.len() > 1 && near(&hull[0], &hull[hull.len() - 1]) {
        hull.pop();
    }
    let n = hull.len();
    if n < 3 {
        // A point or a line: no width, and the "band" is the line itself.
        return Band {
            width: 0.0,
            from: hull[0],
            to: hull[n - 1],
        };
    }
    let mut far = 1; // index of the hull point farthest from the current edge
    let mut best = (f64::INFINITY, 0); // (width, edge index)
    for i in 0..n {
        let (a, b) = (hull[i], hull[(i + 1) % n]);
        let edge = b.sub(a);
        // Distance from the edge's line (positive inside: the hull is
        // counter-clockwise, so the inside is to the edge's left).
        let distance = |p: Vec2| edge.cross(p.sub(a)) / edge.length();
        while distance(hull[(far + 1) % n]) > distance(hull[far]) {
            far = (far + 1) % n;
        }
        if distance(hull[far]) < best.0 {
            best = (distance(hull[far]), i);
        }
    }
    // The band runs along the best edge: direction `along`, and `across`
    // pointing inside. Its center line is half the width in from the edge,
    // spanning the hull's extent along the edge.
    let (width, i) = best;
    let width = width.max(0.0); // rounding can dip a hair below 0 for flat shapes
    let a = hull[i];
    let along = hull[(i + 1) % n]
        .sub(a)
        .normalized()
        .expect("hull points closer than MERGE_DISTANCE were merged");
    let across = Vec2::new(-along.y, along.x);
    let (mut lo, mut hi) = (f64::INFINITY, f64::NEG_INFINITY);
    for p in &hull {
        let t = p.sub(a).dot(along);
        (lo, hi) = (lo.min(t), hi.max(t));
    }
    let middle = a.add(across.scale(width / 2.0));
    Band {
        width,
        from: middle.add(along.scale(lo)),
        to: middle.add(along.scale(hi)),
    }
}

/// Convex hull (Andrew's monotone chain), counter-clockwise in math axes.
fn convex_hull(mut points: Vec<Vec2>) -> Vec<Vec2> {
    points.sort_by(|p, q| p.x.total_cmp(&q.x).then(p.y.total_cmp(&q.y)));
    points.dedup();
    if points.len() < 3 {
        return points;
    }
    let mut hull: Vec<Vec2> = Vec::with_capacity(points.len() * 2);
    // Lower hull, then upper hull. Each keeps only left turns.
    for pass in 0..2 {
        let start = hull.len();
        let iter: Box<dyn Iterator<Item = &Vec2>> = if pass == 0 {
            Box::new(points.iter())
        } else {
            Box::new(points.iter().rev())
        };
        for &p in iter {
            while hull.len() >= start + 2 {
                let (a, b) = (hull[hull.len() - 2], hull[hull.len() - 1]);
                if b.sub(a).cross(p.sub(b)) > 0.0 {
                    break;
                }
                hull.pop();
            }
            hull.push(p);
        }
        hull.pop(); // each pass's last point starts the other pass
    }
    hull
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tp(x: f64, y: f64, radius: f64) -> TipPoint {
        TipPoint { x, y, radius }
    }

    fn close(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-9
    }

    /// Twice the signed area of a polygon (shoelace formula).
    fn doubled_area(points: &[Vec2]) -> f64 {
        let n = points.len();
        (0..n).map(|i| points[i].cross(points[(i + 1) % n])).sum()
    }

    #[test]
    fn transforms_compose_in_order() {
        // Rotate 90° then translate: (1, 0) → (0, 1) → (10, 1).
        let t = Affine::translation(Vec2::new(10.0, 0.0)).after(Affine::rotation(90.0));
        let p = t.apply(Vec2::new(1.0, 0.0));
        assert!(close(p.x, 10.0) && close(p.y, 1.0), "{p:?}");
    }

    #[test]
    fn a_circle_has_enough_segments_for_its_size() {
        let small = flatten(&[tp(0.0, 0.0, 0.5)], 4.0).len();
        let big = flatten(&[tp(0.0, 0.0, 0.5)], 400.0).len();
        assert!(small >= 8 && big > small, "{small} {big}"); // at least an octagon
        // Every point lies on the circle.
        for p in flatten(&[tp(0.0, 0.0, 0.5)], 100.0) {
            assert!(close(p.length(), 0.5));
        }
    }

    #[test]
    fn two_zero_radius_points_are_a_line() {
        let o = flatten(&[tp(-0.5, 0.0, 0.0), tp(0.5, 0.0, 0.0)], 50.0);
        assert_eq!(o.len(), 2);
        assert_eq!(doubled_area(&o), 0.0);
    }

    #[test]
    fn a_capsule_is_convex_and_spans_both_circles() {
        let o = flatten(&[tp(-0.4, 0.0, 0.1), tp(0.4, 0.0, 0.1)], 100.0);
        // The ends reach 0.5 (the circles' vertices sit half a step off the
        // axis, so within the curve tolerance of it).
        let max_x = o.iter().map(|p| p.x).fold(f64::MIN, f64::max);
        assert!(max_x <= 0.5 && max_x > 0.5 - 0.25 / 100.0, "{max_x}");
        assert!(doubled_area(&o).abs() > 0.0);
    }

    #[test]
    fn sharp_polygons_keep_their_corners() {
        let square = [
            tp(-0.5, -0.5, 0.0),
            tp(0.5, -0.5, 0.0),
            tp(0.5, 0.5, 0.0),
            tp(-0.5, 0.5, 0.0),
        ];
        let o = flatten(&square, 100.0);
        assert_eq!(o.len(), 4);
        assert!(close(doubled_area(&o).abs(), 2.0)); // area 1
    }

    #[test]
    fn rounding_an_outward_corner_removes_area() {
        let sharp = [
            tp(-0.5, -0.5, 0.0),
            tp(0.5, -0.5, 0.0),
            tp(0.5, 0.5, 0.0),
            tp(-0.5, 0.5, 0.0),
        ];
        let mut round = sharp;
        round[2].radius = 0.2;
        let a_sharp = doubled_area(&flatten(&sharp, 100.0)).abs();
        let a_round = doubled_area(&flatten(&round, 100.0)).abs();
        // A fillet of radius r removes (1 − π/4)·r² from a right-angle corner.
        let expected = a_sharp - 2.0 * (1.0 - std::f64::consts::FRAC_PI_4) * 0.04;
        assert!((a_round - expected).abs() < 0.01, "{a_round} vs {expected}");
    }

    #[test]
    fn rounding_an_inward_corner_adds_area() {
        // A "V" notch: the corner at (0, 0) points inward.
        let v = [
            tp(-0.5, -0.5, 0.0),
            tp(0.0, 0.0, 0.0),
            tp(0.5, -0.5, 0.0),
            tp(0.5, 0.5, 0.0),
            tp(-0.5, 0.5, 0.0),
        ];
        let mut filled = v;
        filled[1].radius = 0.2;
        let a_v = doubled_area(&flatten(&v, 100.0)).abs();
        let a_filled = doubled_area(&flatten(&filled, 100.0)).abs();
        assert!(a_filled > a_v, "{a_filled} should exceed {a_v}");
    }

    #[test]
    fn an_oversized_radius_is_limited_by_the_edges() {
        // A radius far bigger than the shape still yields a sane outline.
        let tri = [tp(0.0, -0.5, 5.0), tp(0.5, 0.5, 5.0), tp(-0.5, 0.5, 5.0)];
        let o = flatten(&tri, 100.0);
        for p in &o {
            assert!(p.x.abs() <= 0.5 + 1e-9 && p.y.abs() <= 0.5 + 1e-9, "{p:?}");
        }
        assert!(doubled_area(&o).abs() > 0.0);
    }

    #[test]
    fn repeated_points_are_merged() {
        // [A, A, B] is the capsule [A, B], with A's bigger radius.
        let repeated = flatten(
            &[tp(-0.4, 0.0, 0.0), tp(-0.4, 0.0, 0.1), tp(0.4, 0.0, 0.1)],
            100.0,
        );
        let capsule = flatten(&[tp(-0.4, 0.0, 0.1), tp(0.4, 0.0, 0.1)], 100.0);
        assert_eq!(repeated, capsule);
        // A closing point that repeats the first is dropped too.
        let closed = flatten(
            &[
                tp(0.0, 0.0, 0.0),
                tp(1.0, 0.0, 0.0),
                tp(0.0, 1.0, 0.0),
                tp(0.0, 0.0, 0.0),
            ],
            100.0,
        );
        assert_eq!(closed.len(), 3);
    }

    #[test]
    fn the_biggest_circle_still_meets_the_tolerance() {
        // Radius 1 (the largest a tip point allows) at the largest tip box:
        // the segment cap must not be what limits the detail.
        let radius_px = crate::brush::MAX_TIP_BOX_PX;
        let n = flatten(&[tp(0.0, 0.0, 1.0)], radius_px).len();
        assert!(n < MAX_ARC_SEGMENTS, "{n}");
    }

    #[test]
    fn the_narrowest_band_fits_the_shape() {
        let v = Vec2::new;
        // A 4 × 1 rectangle, turned 30°: a band 1 wide, its center line the
        // rectangle's long middle line (not its diagonal).
        let turn = Affine::rotation(30.0);
        let rect: Vec<Vec2> = [v(-2.0, -0.5), v(2.0, -0.5), v(2.0, 0.5), v(-2.0, 0.5)]
            .iter()
            .map(|&p| turn.apply(p))
            .collect();
        let band = narrowest_band(&rect);
        assert!(close(band.width, 1.0));
        let (a, b) = (turn.apply(v(-2.0, 0.0)), turn.apply(v(2.0, 0.0)));
        let same = |p: Vec2, q: Vec2| p.sub(q).length() < 1e-9;
        assert!(
            (same(band.from, a) && same(band.to, b)) || (same(band.from, b) && same(band.to, a)),
            "{band:?}"
        );
        // A circle's band is about its diameter; a line's is the line.
        // (Within the curve tolerance on each side: ¼ px of 400 px.)
        let circle = flatten(&[tp(0.0, 0.0, 0.5)], 400.0);
        let width = narrowest_band(&circle).width;
        assert!(width <= 1.0 && width > 1.0 - 2.0 * 0.25 / 400.0, "{width}");
        let line = narrowest_band(&[v(0.0, 0.0), v(3.0, 1.0)]);
        assert_eq!(line.width, 0.0);
        assert_eq!((line.from, line.to), (v(0.0, 0.0), v(3.0, 1.0)));
        // Collinear points are a line too.
        let flat = narrowest_band(&[v(0.0, 0.0), v(1.0, 1.0), v(2.0, 2.0)]);
        assert_eq!(flat.width, 0.0);
    }

    #[test]
    fn circles_are_symmetric_about_both_axes() {
        for px in [2.0, 6.0, 37.0, 400.0] {
            let c = flatten(&[tp(0.0, 0.0, 0.5)], px);
            assert_eq!(c.len() % 4, 0, "{px}");
            // A squashed circle's band runs exactly along its long axis.
            let ellipse: Vec<Vec2> = c.iter().map(|p| Vec2::new(p.x, p.y * 0.2)).collect();
            let band = narrowest_band(&ellipse);
            assert!(close(band.from.y, 0.0) && close(band.to.y, 0.0), "{band:?}");
        }
    }

    #[test]
    fn specks_and_near_duplicates_never_break_the_band() {
        // Rounded corners whose fillets meet leave hull points a rounding
        // error apart; tiny tips are all such points.
        let soft = |r: f64| [tp(0.0, -0.5, r), tp(0.5, 0.45, r), tp(-0.5, 0.45, r)];
        for r in [0.45, 0.5, 0.6, 0.8, 1.0] {
            for px in [1.0, 3.0, 20.0] {
                let squashed: Vec<Vec2> = flatten(&soft(r), px)
                    .iter()
                    .map(|p| Vec2::new(p.x, p.y * 0.2))
                    .collect();
                assert!(narrowest_band(&squashed).width > 0.0);
            }
        }
        let speck = [
            Vec2::new(0.0, 0.0),
            Vec2::new(1e-13, 0.0),
            Vec2::new(0.0, 1e-13),
        ];
        assert_eq!(narrowest_band(&speck).width, 0.0);
    }

    #[test]
    fn convex_hull_drops_interior_points() {
        let pts = vec![
            Vec2::new(0.0, 0.0),
            Vec2::new(1.0, 0.0),
            Vec2::new(1.0, 1.0),
            Vec2::new(0.0, 1.0),
            Vec2::new(0.5, 0.5),
        ];
        assert_eq!(convex_hull(pts).len(), 4);
    }
}
