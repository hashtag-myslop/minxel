/**
 * What a palette is, for the app's own lists (the palette library, a new
 * drawing's palette): shared rules, so the two agree on what storage may
 * hand back. (The engine checks palettes too; these keep bad stored data
 * from getting that far.)
 */

/** The most colors a palette holds (index 0 is transparent: 255 left;
 *  minxel-core's `palette_file::MAX_COLORS`). */
export const MAX_COLORS = 255;

/** A palette's colors, if `colors` is a usable list of them (1 to
 *  `MAX_COLORS` whole numbers, `0xRRGGBB`), else null. */
export function cleanColors(colors: unknown): number[] | null {
  return Array.isArray(colors) &&
    colors.length >= 1 &&
    colors.length <= MAX_COLORS &&
    colors.every((c) => Number.isInteger(c) && c >= 0 && c <= 0xffffff)
    ? [...colors]
    : null;
}
