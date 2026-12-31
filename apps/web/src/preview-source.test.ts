// A palette swap's preview (preview-source.ts): the palette table as the
// swap would leave it, before anything changes in the document.
import { describe, expect, it } from "vitest";
import { previewPalette } from "./preview-source";

/** A palette table: 256 RGBA entries, the given ones set (index → 0xRRGGBB). */
function table(colors: Record<number, number>): Uint8Array<ArrayBuffer> {
  const rgba = new Uint8Array(256 * 4);
  for (const [index, c] of Object.entries(colors)) {
    rgba.set([(c >> 16) & 255, (c >> 8) & 255, c & 255, 255], Number(index) * 4);
  }
  return rgba;
}

/** Entry `index` of `rgba`, as [r, g, b, a]. */
const entry = (rgba: Uint8Array, index: number) =>
  Array.from(rgba.subarray(index * 4, index * 4 + 4));

describe("previewPalette", () => {
  it("shows each listed color as its target, and replaced colors follow", () => {
    // Listed: 1 (black) and 2 (white). Index 3, removed, is replaced by 2.
    const rgba = table({ 1: 0x000000, 2: 0xffffff, 3: 0x777777 });
    const resolve = Uint8Array.from({ length: 256 }, (_, i) => (i === 3 ? 2 : i));
    previewPalette(rgba, resolve, {
      listed: [1, 2],
      colors: [0xff4000, 0x2040cc],
      targets: [2, 1], // black → blue, white → orange
    });
    expect(entry(rgba, 1)).toEqual([0x20, 0x40, 0xcc, 255]);
    expect(entry(rgba, 2)).toEqual([0xff, 0x40, 0x00, 255]);
    expect(entry(rgba, 3)).toEqual([0xff, 0x40, 0x00, 255]); // follows white
    expect(entry(rgba, 0)).toEqual([0, 0, 0, 0]); // transparent stays
  });

  it("erases a color whose target is 0, and leaves unlisted ones alone", () => {
    const rgba = table({ 1: 0x000000, 2: 0xffffff, 5: 0x123456 });
    const resolve = Uint8Array.from({ length: 256 }, (_, i) => i);
    previewPalette(rgba, resolve, { listed: [1, 2], colors: [0xff0000], targets: [0, 1] });
    expect(entry(rgba, 1)).toEqual([0, 0, 0, 0]);
    expect(entry(rgba, 2)).toEqual([255, 0, 0, 255]);
    // Index 5 isn't listed (an unlisted slot a pen may hold): untouched.
    expect(entry(rgba, 5)).toEqual([0x12, 0x34, 0x56, 255]);
  });
});
