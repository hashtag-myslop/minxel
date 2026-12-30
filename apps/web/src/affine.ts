/**
 * Affine maps of the canvas, for transforms (`TransformSession`): the six
 * numbers `@minxel/core`'s `setTransform` takes, (x, y) → (a·x + c·y + e,
 * b·x + d·y + f), and the few ways of building and combining them a
 * transform needs. Plain functions on plain objects: easy to test, and
 * the engine gets exactly what's computed here.
 *
 * Exactness matters for pixel art: the engine maps each pixel's center
 * back through the inverse, so a flip or quarter turn that's exact keeps
 * every pixel whole. `Math.cos(Math.PI / 2)` isn't 0 (it's 6e-17), so
 * `rotationAbout` gives quarter turns exact 0s and ±1s.
 */
import type { Affine, Point } from "@minxel/core";

export const IDENTITY: Affine = { a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 };

/** Where `m` takes `p`. */
export function apply(m: Affine, p: Point): Point {
  return { x: m.a * p.x + m.c * p.y + m.e, y: m.b * p.x + m.d * p.y + m.f };
}

/**
 * `m` after `n`: the map that does `n` first, then `m` (as matrices,
 * m × n). `compose(translation(5, 0), m)` is "m, then 5 pixels right".
 * (Not named `then`: a module exporting `then` is "thenable", and
 * `await import()` of it would call it as a promise's and never finish.)
 */
export function compose(m: Affine, n: Affine): Affine {
  return {
    a: m.a * n.a + m.c * n.b,
    b: m.b * n.a + m.d * n.b,
    c: m.a * n.c + m.c * n.d,
    d: m.b * n.c + m.d * n.d,
    e: m.a * n.e + m.c * n.f + m.e,
    f: m.b * n.e + m.d * n.f + m.f,
  };
}

export function translation(dx: number, dy: number): Affine {
  return { ...IDENTITY, e: dx, f: dy };
}

/** Scaling by `sx`, `sy`, holding `center` still (negative: a flip too). */
export function scalingAbout(sx: number, sy: number, center: Point): Affine {
  return { a: sx, b: 0, c: 0, d: sy, e: center.x * (1 - sx), f: center.y * (1 - sy) };
}

/**
 * Turning by `angle` radians clockwise on screen (y points down), about
 * `center`. Whole quarter turns come out exact (see the module docs).
 */
export function rotationAbout(angle: number, center: Point): Affine {
  let cos = Math.cos(angle);
  let sin = Math.sin(angle);
  const quarters = angle / (Math.PI / 2);
  if (Math.abs(quarters - Math.round(quarters)) < 1e-9) {
    // Exactly 1, 0, −1, 0 for 0, 1, 2, 3 quarter turns.
    const q = ((Math.round(quarters) % 4) + 4) % 4;
    cos = [1, 0, -1, 0][q] ?? 1;
    sin = [0, 1, 0, -1][q] ?? 0;
  }
  return {
    a: cos,
    b: sin,
    c: -sin,
    d: cos,
    e: center.x - cos * center.x + sin * center.y,
    f: center.y - sin * center.x - cos * center.y,
  };
}
