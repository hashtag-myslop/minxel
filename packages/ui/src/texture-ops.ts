/**
 * Operations on texture bitmaps, for `<mx-texture-editor>`: plain functions
 * on plain data (a width, a height, one byte a texel, row by row from the
 * top-left), so they're easy to test and never touch the page.
 *
 * Every operation returns a new bitmap and leaves its input alone: the
 * editor keeps old bitmaps as its undo history.
 */

export interface Bitmap {
  readonly width: number;
  readonly height: number;
  readonly texels: Uint8Array;
}

/** A quarter turn clockwise: the width and height swap. */
export function rotateQuarter(b: Bitmap): Bitmap {
  const { width: w, height: h } = b;
  const texels = new Uint8Array(w * h);
  // Texel (x, y) moves to (h − 1 − y, x) in the turned bitmap, whose rows
  // are h long.
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) texels[x * h + (h - 1 - y)] = b.texels[y * w + x] ?? 0;
  }
  return { width: h, height: w, texels };
}

/** Paint where there was none, and none where there was paint. */
export function invert(b: Bitmap): Bitmap {
  return { ...b, texels: b.texels.map((t) => (t === 0 ? 1 : 0)) };
}

/** No paint anywhere, at the same size. */
export function cleared(b: Bitmap): Bitmap {
  return { ...b, texels: new Uint8Array(b.width * b.height) };
}

/**
 * The bitmap at a new size, its top-left corner where it was: texels past
 * the new edges are cut off, new ones are empty.
 */
export function resized(b: Bitmap, width: number, height: number): Bitmap {
  const texels = new Uint8Array(width * height);
  const keepW = Math.min(width, b.width);
  for (let y = 0; y < Math.min(height, b.height); y++) {
    texels.set(b.texels.subarray(y * b.width, y * b.width + keepW), y * width);
  }
  return { width, height, texels };
}

/**
 * Paint `value` along the line from texel `from` to `to` (both ends
 * included), with a square pen `pen` texels wide, into `texels` (changed in
 * place: this is the editor's drawing, between undo steps). Texels past the
 * edges are skipped. Returns whether anything changed.
 *
 * The line is Bresenham's: every step moves one texel along the longer axis
 * and, when the error says so, one along the shorter, so the line has no
 * gaps and no doubled corners.
 */
export function paintLine(
  b: Bitmap,
  from: { x: number; y: number },
  to: { x: number; y: number },
  pen: number,
  value: number,
): boolean {
  let changed = false;
  // A pen n wide covers n texels around the point: for an even width, the
  // extra one is on the right / bottom.
  const back = Math.floor((pen - 1) / 2);
  const dab = (cx: number, cy: number) => {
    for (let y = cy - back; y < cy - back + pen; y++) {
      if (y < 0 || y >= b.height) continue;
      for (let x = cx - back; x < cx - back + pen; x++) {
        if (x < 0 || x >= b.width) continue;
        const i = y * b.width + x;
        if (b.texels[i] !== value) {
          b.texels[i] = value;
          changed = true;
        }
      }
    }
  };
  let { x, y } = from;
  const dx = Math.abs(to.x - x);
  const dy = -Math.abs(to.y - y);
  const sx = x < to.x ? 1 : -1;
  const sy = y < to.y ? 1 : -1;
  let error = dx + dy;
  for (;;) {
    dab(x, y);
    if (x === to.x && y === to.y) break;
    const e2 = 2 * error;
    if (e2 >= dy) {
      error += dy;
      x += sx;
    }
    if (e2 <= dx) {
      error += dx;
      y += sy;
    }
  }
  return changed;
}
