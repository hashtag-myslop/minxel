import { describe, expect, it } from "vitest";
import { fromHsv, toHsv } from "./color";

describe("color math", () => {
  it("round-trips colors through hue / saturation / value", () => {
    for (const color of [0x000000, 0xffffff, 0xbe3228, 0x64734b, 0x4b4678, 0xf5c86e, 0x808080]) {
      expect(fromHsv(toHsv(color))).toBe(color);
    }
  });

  it("gives grays no saturation and primaries full saturation", () => {
    expect(toHsv(0x808080)[1]).toBe(0);
    expect(toHsv(0xff0000)).toEqual([0, 1, 1]);
    expect(toHsv(0x00ff00)[0]).toBeCloseTo(1 / 3);
  });
});
