// The new drawing panel's rules (new-drawing.ts): the screen's size, what
// storage hands back, and which color the pencil starts on.
import { describe, expect, it } from "vitest";
import {
  backgroundOf,
  clampSide,
  cleanChoices,
  MAX_SIDE,
  type NewDrawingChoices,
  pencilFor,
  screenSize,
} from "./new-drawing";
import { MAX_COLORS } from "./palette-rules";

const defaults: NewDrawingChoices = {
  width: 2224,
  height: 1668,
  colors: [0xffffff, 0x000000],
  background: false,
  selected: 2,
};

describe("screenSize", () => {
  it("is the screen in device pixels, held as it is now", () => {
    // An iPad Pro 10.5 (iOS reports the portrait size either way).
    const ipad = { width: 834, height: 1112 };
    expect(screenSize(ipad, 2, true)).toEqual({ width: 2224, height: 1668 });
    expect(screenSize(ipad, 2, false)).toEqual({ width: 1668, height: 2224 });
  });
  it("rounds fractional ratios and stays within the engine's limit", () => {
    expect(screenSize({ width: 360, height: 800 }, 2.625, false)).toEqual({
      width: 945,
      height: 2100,
    });
    expect(screenSize({ width: 5000, height: 3000 }, 3, true)).toEqual({
      width: MAX_SIDE,
      height: MAX_SIDE,
    });
    expect(screenSize({ width: 100, height: 50 }, 0, true)).toEqual({ width: 100, height: 50 });
  });
});

describe("clampSide", () => {
  it("keeps a side a whole number of pixels the engine takes", () => {
    expect(clampSide(512.4)).toBe(512);
    expect(clampSide(0)).toBe(1);
    expect(clampSide(-20)).toBe(1);
    expect(clampSide(99999)).toBe(MAX_SIDE);
    expect(clampSide(Number.NaN)).toBe(1);
  });
});

describe("cleanChoices", () => {
  it("gives the defaults for nothing usable", () => {
    expect(cleanChoices(null, defaults)).toBe(defaults);
    expect(cleanChoices("big", defaults)).toBe(defaults);
  });
  it("keeps what's good and replaces what isn't, field by field", () => {
    const stored = {
      width: 640,
      height: "tall",
      colors: [0x112233],
      background: true,
      selected: 1,
    };
    expect(cleanChoices(stored, defaults)).toEqual({
      width: 640,
      height: 1668,
      colors: [0x112233],
      background: true,
      selected: 1,
    });
  });
  it("refuses a palette that's empty, too long, or not colors", () => {
    for (const colors of [[], Array(MAX_COLORS + 1).fill(0), [0x1000000], [1.5], ["red"]]) {
      expect(cleanChoices({ colors }, defaults).colors).toBe(defaults.colors);
    }
  });
  it("keeps the selected swatch within the palette", () => {
    expect(cleanChoices({ colors: [1, 2, 3], selected: 3 }, defaults).selected).toBe(3);
    expect(cleanChoices({ colors: [1], selected: 3 }, defaults).selected).toBe(1);
    expect(cleanChoices({ selected: 0 }, defaults).selected).toBe(0);
  });
});

describe("the background and the pencil", () => {
  it("fills the background with the selected color, if wanted", () => {
    expect(backgroundOf({ ...defaults, background: true, selected: 1 })).toBe(1);
    expect(backgroundOf({ ...defaults, background: false, selected: 1 })).toBe(null);
    // Transparent selected: an empty "Background" layer.
    expect(backgroundOf({ ...defaults, background: true, selected: 0 })).toBe(0);
  });
  it("starts the pencil on the last color, unless that's the background", () => {
    expect(pencilFor(defaults)).toBe(2);
    expect(pencilFor({ ...defaults, background: true, selected: 2 })).toBe(1);
    expect(pencilFor({ ...defaults, background: true, selected: 1 })).toBe(2);
    expect(pencilFor({ ...defaults, colors: [0x123456], background: true, selected: 1 })).toBe(1);
    expect(pencilFor({ ...defaults, background: true, selected: 0 })).toBe(2);
  });
});
