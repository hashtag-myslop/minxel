/**
 * Where things go in `<mx-swap-map>` (swap-map.ts): the two columns' rows
 * and where a drag lands. Plain arithmetic, kept apart from the component
 * so it can be tested (swap-layout.test.ts), as layer-drop.ts and
 * tile-drop.ts are for their lists.
 *
 * The map is as tall as its longer column, a `ROW` each. The shorter
 * column is spread out toward that height, so the lines fan out rather than
 * pile up, but never more than `MAX_SPREAD` between rows: in a lopsided
 * swap (one color into a big palette, or a big drawing into four colors)
 * the short column stays at the top, in reach, not strewn down thousands of
 * pixels.
 */

/** The height each row gets in the longer column (CSS px). */
export const ROW = 30;
/** The most a shorter column's rows are spread apart (CSS px). */
export const MAX_SPREAD = 3 * ROW;

export interface SwapLayout {
  /** The map's height (CSS px). */
  readonly height: number;
  /** The middle of left row `k` (CSS px from the top). */
  leftY(k: number): number;
  /** The middle of right row `t` (0: transparent, at the top). */
  rightY(t: number): number;
  /** The right row nearest height `y` (clamped to the rows there are). */
  dropRow(y: number): number;
}

/** The layout for `left` rows against `right` rows (the new palette and
 *  transparent: at least 1). */
export function swapLayout(left: number, right: number): SwapLayout {
  const height = Math.max(left, right, 1) * ROW;
  // Each column's row spacing: its share of the height, capped.
  const spacing = (rows: number) => Math.min(height / Math.max(rows, 1), MAX_SPREAD);
  const leftGap = spacing(left);
  const rightGap = spacing(right);
  return {
    height,
    leftY: (k) => (k + 0.5) * leftGap,
    rightY: (t) => (t + 0.5) * rightGap,
    dropRow: (y) => Math.min(Math.max(Math.floor(y / rightGap), 0), Math.max(right - 1, 0)),
  };
}
