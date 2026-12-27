// Texture bitmap operations (texture-ops.ts).
import { describe, expect, it } from "vitest";
import { type Bitmap, cleared, invert, paintLine, resized, rotateQuarter } from "./texture-ops";

/** A bitmap from rows of '#' (paint) and '.' (none). */
const bitmap = (...rows: string[]): Bitmap => ({
  width: rows[0]?.length ?? 0,
  height: rows.length,
  texels: Uint8Array.from(rows.join(""), (c) => (c === "#" ? 1 : 0)),
});

/** The rows of `b`, for comparing. */
const rows = (b: Bitmap) =>
  Array.from({ length: b.height }, (_, y) =>
    Array.from(b.texels.subarray(y * b.width, (y + 1) * b.width), (t) => (t ? "#" : ".")).join(""),
  );

describe("texture operations", () => {
  it("turns a quarter clockwise, swapping width and height", () => {
    const b = bitmap("#..", "##.");
    expect(rows(rotateQuarter(b))).toEqual(["##", "#.", ".."]);
    // Four quarter turns: back where it started; the input is untouched.
    let turned = b;
    for (let i = 0; i < 4; i++) turned = rotateQuarter(turned);
    expect(rows(turned)).toEqual(rows(b));
    expect(rows(b)).toEqual(["#..", "##."]);
  });

  it("inverts and clears", () => {
    expect(rows(invert(bitmap("#.", ".#")))).toEqual([".#", "#."]);
    expect(rows(cleared(bitmap("##", "##")))).toEqual(["..", ".."]);
  });

  it("resizes from the top-left corner", () => {
    const b = bitmap("#.#", ".#.");
    expect(rows(resized(b, 2, 3))).toEqual(["#.", ".#", ".."]);
    expect(rows(resized(b, 4, 1))).toEqual(["#.#."]);
  });

  it("paints gapless lines with a square pen, clipped to the edges", () => {
    const b = bitmap(".....", ".....", ".....");
    expect(paintLine(b, { x: 0, y: 0 }, { x: 4, y: 2 }, 1, 1)).toBe(true);
    expect(rows(b)).toEqual(["#....", ".##..", "...##"]);
    expect(paintLine(b, { x: 0, y: 0 }, { x: 4, y: 2 }, 1, 1)).toBe(false); // nothing new
    const c = bitmap("....", "....", "....");
    paintLine(c, { x: 0, y: 0 }, { x: 0, y: 0 }, 2, 1); // even pen: extra texel right/down
    expect(rows(c)).toEqual(["##..", "##..", "...."]);
    paintLine(c, { x: 3, y: 2 }, { x: 3, y: 2 }, 3, 1); // reaches past the corner
    expect(rows(c)).toEqual(["##..", "####", "..##"]);
  });
});
