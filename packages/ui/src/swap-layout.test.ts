// <mx-swap-map>'s layout (swap-layout.ts): rows, spreading, and drops.
import { describe, expect, it } from "vitest";
import { MAX_SPREAD, ROW, swapLayout } from "./swap-layout";

describe("swapLayout", () => {
  it("spreads the shorter column over the longer one's height", () => {
    // 8 old colors, 5 new (+ transparent: 6 rows on the right).
    const l = swapLayout(8, 6);
    expect(l.height).toBe(8 * ROW);
    expect(l.leftY(0)).toBe(ROW / 2);
    expect(l.leftY(7)).toBe(7.5 * ROW);
    expect(l.rightY(0)).toBe((0.5 * 8 * ROW) / 6);
    expect(l.rightY(5)).toBeCloseTo((5.5 * 8 * ROW) / 6);
  });

  it("keeps a lopsided swap's short column near the top", () => {
    // One old color into a 254-color palette: not ~3,800 px down.
    expect(swapLayout(1, 255).leftY(0)).toBe(MAX_SPREAD / 2);
    // 255 old colors into four (+ transparent): targets MAX_SPREAD apart.
    const l = swapLayout(255, 5);
    expect(l.rightY(4) - l.rightY(3)).toBe(MAX_SPREAD);
    expect(l.rightY(4)).toBeLessThan(5 * MAX_SPREAD);
  });

  it("drops on the nearest right row, clamped", () => {
    const l = swapLayout(6, 3); // right rows 60 px apart (180 / 3, under the cap)
    const gap = l.rightY(1) - l.rightY(0);
    expect(l.dropRow(l.rightY(1))).toBe(1);
    expect(l.dropRow(l.rightY(1) + gap * 0.49)).toBe(1);
    expect(l.dropRow(-50)).toBe(0);
    expect(l.dropRow(10_000)).toBe(2);
  });

  it("copes with an empty column", () => {
    // A drawing with no colors left: only the right column.
    const l = swapLayout(0, 4);
    expect(l.height).toBe(4 * ROW);
    expect(l.dropRow(l.rightY(3))).toBe(3);
  });
});
