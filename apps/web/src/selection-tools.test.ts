import { describe, expect, it } from "vitest";
import { rectBetween, SelectDrag, type SelectResult } from "./selection-tools";

describe("SelectDrag", () => {
  const drag = (shape: "rect" | "lasso", docPerCss = 1) => {
    const results: SelectResult[] = [];
    const d = new SelectDrag(shape, { x: 2.2, y: 3.7 }, docPerCss, (r) => results.push(r));
    return { d, results };
  };

  it("drags out a rectangle on pixel edges", () => {
    const { d, results } = drag("rect");
    d.move({ x: 9.6, y: 1.2 });
    expect(d.outline()).toEqual([
      { x: 2, y: 1 },
      { x: 10, y: 1 },
      { x: 10, y: 4 },
      { x: 2, y: 4 },
    ]);
    d.end(false);
    expect(results).toEqual([{ kind: "rect", from: { x: 2.2, y: 3.7 }, to: { x: 9.6, y: 1.2 } }]);
  });

  it("is a tap if it barely moved, and nothing if cancelled", () => {
    const zoomedIn = drag("rect", 0.1); // 4 CSS pixels: 0.4 document pixels
    zoomedIn.d.move({ x: 2.5, y: 3.7 });
    zoomedIn.d.end(false);
    expect(zoomedIn.results).toEqual([{ kind: "tap" }]);
    const cancelled = drag("lasso");
    cancelled.d.move({ x: 20, y: 20 });
    cancelled.d.end(true);
    expect(cancelled.results).toEqual([]);
  });

  it("follows a lasso's path, a point per CSS pixel at most", () => {
    const { d, results } = drag("lasso");
    for (const x of [2.5, 3, 4.5, 4.6, 8]) d.move({ x, y: 3.7 });
    d.move({ x: 8, y: 10 });
    d.end(false);
    const r = results[0];
    expect(r?.kind).toBe("polygon");
    // 2.5, 3 and 4.6 were under a pixel past the last point kept. (The
    // last is the pointer's end, always kept.)
    const xs = r?.kind === "polygon" ? r.points.map((p) => p.x) : [];
    expect(xs).toEqual([2.2, 4.5, 8, 8, 8]);
  });
});

describe("rectBetween", () => {
  it("rounds corners to pixel edges, in either order", () => {
    expect(rectBetween({ x: 5.6, y: 0.4 }, { x: 1.2, y: 3.5 })).toEqual({
      x: 1,
      y: 0,
      width: 5,
      height: 4,
    });
  });
});
