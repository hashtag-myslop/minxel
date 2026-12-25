import { describe, expect, it } from "vitest";
import {
  fitScale,
  fitState,
  interpolateView,
  MAX_SCALE,
  nearestQuarterTurn,
  type Point,
  type Size,
  shouldSnapToFit,
  Viewport,
  wholeZoomBelow,
} from "./viewport";

/** Assert two points match to within floating-point noise. */
function expectNear(actual: Point, expected: Point) {
  expect(actual.x).toBeCloseTo(expected.x, 6);
  expect(actual.y).toBeCloseTo(expected.y, 6);
}

/** A viewport that's been panned, zoomed and rotated, to test non-trivial cases. */
function messyViewport(): Viewport {
  const v = new Viewport();
  v.panBy(30, -12);
  v.zoomAt({ x: 100, y: 50 }, 2.5);
  v.rotateAt({ x: 10, y: 20 }, 0.7);
  return v;
}

describe("Viewport", () => {
  it("toDoc undoes toScreen", () => {
    const v = messyViewport();
    const doc = { x: 12.5, y: -3 };
    expectNear(v.toDoc(v.toScreen(doc)), doc);
  });

  it("zoomAt keeps the point under the cursor fixed", () => {
    const v = messyViewport();
    const cursor = { x: 200, y: 150 };
    const under = v.toDoc(cursor);
    v.zoomAt(cursor, 3);
    expectNear(v.toScreen(under), cursor);
  });

  it("rotateAt keeps the center fixed", () => {
    const v = messyViewport();
    const center = { x: 40, y: 90 };
    const under = v.toDoc(center);
    v.rotateAt(center, -1.2);
    expectNear(v.toScreen(under), center);
  });

  it("pinch keeps the document pinned under both fingers", () => {
    const v = messyViewport();
    const a0 = { x: 100, y: 100 };
    const b0 = { x: 200, y: 100 };
    const docA = v.toDoc(a0);
    const docB = v.toDoc(b0);
    // Fingers spread apart, twist, and drift.
    const a1 = { x: 80, y: 130 };
    const b1 = { x: 230, y: 190 };
    v.pinch(a0, b0, a1, b1);
    expectNear(v.toScreen(docA), a1);
    expectNear(v.toScreen(docB), b1);
  });

  it("zoom is clamped", () => {
    const v = new Viewport();
    v.zoomAt({ x: 0, y: 0 }, 1e6);
    expect(v.scale).toBeCloseTo(MAX_SCALE);
  });

  /** What the renderer does: fit at the quarter turn nearest the current rotation. */
  const fitNearest = (v: Viewport, doc: Size, view: Size) =>
    v.setState(fitState(doc, view, { margin: 1, rotation: nearestQuarterTurn(v.rotation) }));

  it("fit centers the document with no rotation", () => {
    const v = messyViewport(); // rotated 0.7 rad: nearest quarter turn is 0
    fitNearest(v, { width: 100, height: 50 }, { width: 400, height: 400 });
    expect(v.rotation).toBe(0);
    expect(v.scale).toBe(4); // limited by width: 400 / 100
    expectNear(v.toScreen({ x: 50, y: 25 }), { x: 200, y: 200 }); // doc center → view center
  });

  it("fit keeps the nearest quarter turn instead of forcing upright", () => {
    const v = new Viewport();
    v.rotateAt({ x: 0, y: 0 }, -1.45); // about 83° to the left
    fitNearest(v, { width: 100, height: 50 }, { width: 400, height: 400 });
    expect(v.rotation).toBeCloseTo(-Math.PI / 2);
    // Sideways, the 100-wide document is 100 tall on screen: scale 400/100.
    expect(v.scale).toBe(4);
    expectNear(v.toScreen({ x: 50, y: 25 }), { x: 200, y: 200 });
  });

  it("fit stays near the focus point but keeps the document on screen", () => {
    const doc = { width: 100, height: 50 };
    const view = { width: 400, height: 400 };
    // margin 0.5: 200×100 on screen, so it can sit anywhere in a band.
    const low = fitState(doc, view, { margin: 0.5, focus: { x: 200, y: 330 } });
    const v = new Viewport();
    v.setState(low);
    expectNear(v.toScreen({ x: 50, y: 25 }), { x: 200, y: 330 }); // centered on the focus
    // A focus near the corner gets pulled in until the document fits (8px padding).
    v.setState(fitState(doc, view, { margin: 0.5, focus: { x: 0, y: 400 } }));
    expectNear(v.toScreen({ x: 0, y: 50 }), { x: 8, y: 392 }); // bottom-left corner
  });

  it("fit rounds down to a nearby whole-number zoom", () => {
    const doc = { width: 100, height: 100 };
    const view = { width: 108, height: 108 };
    expect(fitState(doc, view, { margin: 1, wholeZoom: true }).scale).toBe(1); // 1.08 → 1
    // 1.44 has no whole level within 15% below it: unchanged.
    const wide = { width: 144, height: 144 };
    expect(fitState(doc, wide, { margin: 1, wholeZoom: true }).scale).toBeCloseTo(1.44);
    // Zoomed out: 0.52 → 1/2.
    const small = { width: 52, height: 52 };
    expect(fitState(doc, small, { margin: 1, wholeZoom: true }).scale).toBe(0.5);
  });

  it("fitScale is not clamped to the zoom limits", () => {
    const tiny = { width: 16, height: 16 };
    expect(fitScale(tiny, { width: 2000, height: 1200 })).toBe(75); // > MAX_SCALE
    expect(fitScale(tiny, { width: 2000, height: 1200 }, { margin: 0.5 })).toBe(37.5);
  });

  describe("shouldSnapToFit", () => {
    const doc = { width: 100, height: 100 };
    const view = { width: 400, height: 400 }; // fits edge to edge at 4×
    it("snaps after a decisive zoom-out that ends below fit", () => {
      expect(shouldSnapToFit(2, doc, view, { startScale: 8 })).toBe(true);
    });
    it("doesn't snap after a small zoom change (a pan or twist)", () => {
      expect(shouldSnapToFit(3.5, doc, view, { startScale: 3.6 })).toBe(false);
    });
    it("doesn't snap while the document is still bigger than the screen", () => {
      expect(shouldSnapToFit(5, doc, view, { startScale: 50 })).toBe(false);
    });
    it("without a start scale, only checks the fit", () => {
      expect(shouldSnapToFit(3.9, doc, view)).toBe(true);
    });
    it("never snaps a document that fits even at maximum zoom", () => {
      expect(shouldSnapToFit(10, { width: 4, height: 4 }, view, { startScale: 60 })).toBe(false);
    });
    it("uses the sideways size at a quarter turn", () => {
      const wide = { width: 200, height: 100 };
      const tall = { width: 100, height: 400 };
      // Sideways, the 200-wide document is 200 tall: fits edge to edge at 2×.
      expect(shouldSnapToFit(3, wide, tall, { rotation: Math.PI / 2 })).toBe(false);
      expect(shouldSnapToFit(0.9, wide, tall, { rotation: Math.PI / 2 })).toBe(true);
    });
  });

  it("wholeZoomBelow steps through 1/n and n", () => {
    expect(wholeZoomBelow(3.7)).toBe(3);
    expect(wholeZoomBelow(1)).toBe(1);
    expect(wholeZoomBelow(0.4)).toBe(1 / 3);
  });

  it("nearestQuarterTurn rounds to multiples of 90°", () => {
    expect(nearestQuarterTurn(0.3)).toBeCloseTo(0);
    expect(nearestQuarterTurn(1.2)).toBeCloseTo(Math.PI / 2);
    expect(nearestQuarterTurn(-1.7)).toBeCloseTo(-Math.PI / 2);
    expect(Math.abs(nearestQuarterTurn(3.0))).toBeCloseTo(Math.PI);
  });

  it("clipMatrix agrees with toScreen", () => {
    const v = messyViewport();
    const [w, h] = [300, 200];
    const m = v.clipMatrix(w, h);
    const doc = { x: 7, y: 11 };
    // Multiply the column-major matrix by (x, y, 1) by hand.
    const clipX = (m[0] ?? 0) * doc.x + (m[3] ?? 0) * doc.y + (m[6] ?? 0);
    const clipY = (m[1] ?? 0) * doc.x + (m[4] ?? 0) * doc.y + (m[7] ?? 0);
    const screen = v.toScreen(doc);
    expect(clipX).toBeCloseTo((screen.x / w) * 2 - 1, 6);
    expect(clipY).toBeCloseTo(1 - (screen.y / h) * 2, 6);
  });

  it("interpolateView starts at `from`, ends at `to`, and moves the pivot in a line", () => {
    const from = messyViewport().state;
    const to = fitState({ width: 100, height: 50 }, { width: 400, height: 300 });
    const pivot = { x: 50, y: 25 };
    const at = (t: number) => {
      const v = new Viewport();
      v.setState(interpolateView(from, to, t, pivot));
      return v;
    };
    expect(at(0).scale).toBeCloseTo(from.scale);
    expect(at(1).scale).toBeCloseTo(to.scale);
    expect(at(1).rotation).toBeCloseTo(0);
    const p0 = at(0).toScreen(pivot);
    const p1 = at(1).toScreen(pivot);
    expectNear(at(0.5).toScreen(pivot), { x: (p0.x + p1.x) / 2, y: (p0.y + p1.y) / 2 });
  });

  it("interpolateView turns the short way round", () => {
    const from = { scale: 1, rotation: 3, x: 0, y: 0 }; // just under +π
    const to = { scale: 1, rotation: -3, x: 0, y: 0 }; // just over −π
    const mid = interpolateView(from, to, 0.5, { x: 0, y: 0 });
    // Short way: through ±π (0.28 rad of turning), not through 0 (6 rad).
    expect(Math.abs(mid.rotation)).toBeGreaterThan(3);
  });

  it("every change bumps the version", () => {
    const v = new Viewport();
    const before = v.version;
    v.panBy(1, 0);
    expect(v.version).toBeGreaterThan(before);
  });
});
