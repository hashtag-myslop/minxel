/**
 * Fitting a layer thumbnail into its box, in whole device pixels.
 *
 * The engine makes thumbnails by shrinking the canvas by a whole-number
 * step (each thumbnail pixel shows paint from a `step × step` block, so thin
 * lines survive), and it picks the step from a single number: the longest
 * side allowed. A box has two sides, so the right longest side has to be
 * worked out here. And the result must be shown at exactly its pixel size
 * (or a whole multiple): any other scaling of pixel art drops or smears
 * lines.
 */

export interface ThumbnailFit {
  /** The `maxSide` to ask the engine for. */
  readonly maxSide: number;
  /** The thumbnail the engine will make, in pixels. */
  readonly width: number;
  readonly height: number;
  /** Whole-number enlargement for small canvases (1 = none). */
  readonly enlarge: number;
}

/**
 * How to fit a `width × height` canvas's thumbnail into a `boxWidth ×
 * boxHeight` box (device pixels, whole numbers): the smallest whole step
 * that fits both ways, then, for a canvas smaller than the box, the
 * biggest whole enlargement that still fits.
 */
export function fitThumbnail(
  width: number,
  height: number,
  boxWidth: number,
  boxHeight: number,
): ThumbnailFit {
  const box = { w: Math.max(1, Math.floor(boxWidth)), h: Math.max(1, Math.floor(boxHeight)) };
  const step = Math.max(1, Math.ceil(width / box.w), Math.ceil(height / box.h));
  // The engine's step for `maxSide` is ceil(longest / maxSide). The obvious
  // maxSide, ceil(longest / step), can give a *smaller* step than ours (a
  // thumbnail too big for the box), so shrink it until the engine's step is
  // at least ours. (Sometimes no maxSide gives exactly our step; then the
  // next step up, a slightly smaller thumbnail.)
  const longest = Math.max(width, height);
  let maxSide = Math.ceil(longest / step);
  while (maxSide > 1 && Math.ceil(longest / maxSide) < step) maxSide--;
  const engineStep = Math.ceil(longest / maxSide);
  const w = Math.ceil(width / engineStep);
  const h = Math.ceil(height / engineStep);
  const enlarge = Math.max(1, Math.floor(Math.min(box.w / w, box.h / h)));
  return { maxSide, width: w, height: h, enlarge };
}
