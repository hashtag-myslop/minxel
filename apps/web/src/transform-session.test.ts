import type { Affine } from "@minxel/core";
import { describe, expect, it } from "vitest";
import { apply, compose, rotationAbout, translation } from "./affine";
import { TransformSession } from "./transform-session";

/** A session over a 4 × 2 box at (10, 10), recording every map placed. */
function session() {
  const placed: Affine[] = [];
  const t = new TransformSession({ x: 10, y: 10, width: 4, height: 2 }, (m) => placed.push(m));
  /** The host's frame: a drag's latest position placed. */
  const frame = () => t.flush();
  return { t, placed, frame };
}

const box = (t: TransformSession) => t.corners().map((p) => [p.x, p.y]);
const shift = { shift: false };

describe("rotationAbout", () => {
  it("makes quarter turns exact, and composes", () => {
    const m = rotationAbout(Math.PI / 2, { x: 0, y: 0 });
    expect([m.a, m.b, m.c, m.d]).toEqual([0, 1, -1, 0]);
    // A quarter turn clockwise on screen (y down): right becomes down.
    expect(apply(m, { x: 1, y: 0 })).toEqual({ x: 0, y: 1 });
    const moved = compose(translation(5, 0), m);
    expect(apply(moved, { x: 1, y: 0 })).toEqual({ x: 5, y: 1 });
  });
});

describe("TransformSession", () => {
  it("moves by whole pixels, one working step per drag", () => {
    const { t, placed, frame } = session();
    const drag = t.press({ x: 12, y: 11 }, 1);
    drag.move({ x: 14.4, y: 11.2 }, shift);
    drag.move({ x: 15.6, y: 13.1 }, shift);
    expect(placed).toHaveLength(0); // waiting for the frame
    frame();
    expect(placed).toHaveLength(1); // the latest position only
    drag.end(false);
    // Already placed there: not placed again (each placement resamples).
    expect(placed).toHaveLength(1);
    frame();
    expect(placed).toHaveLength(1);
    expect(box(t)[0]).toEqual([14, 12]);
    expect(t.canUndo).toBe(true);
    t.undo();
    expect(box(t)[0]).toEqual([10, 10]);
    expect(t.canRedo).toBe(true);
    t.redo();
    expect(box(t)[0]).toEqual([14, 12]);
  });

  it("places nothing once closed, even for a drag still under way", () => {
    const { t, placed, frame } = session();
    const drag = t.press({ x: 12, y: 11 }, 1);
    drag.move({ x: 20, y: 11 }, shift);
    t.close();
    frame();
    drag.move({ x: 30, y: 11 }, shift);
    drag.end(false);
    t.flip(true);
    expect(placed).toHaveLength(0);
  });

  it("puts a cancelled drag back, with no step", () => {
    const { t, placed } = session();
    // A press that never moved places nothing, kept or cancelled.
    t.press({ x: 12, y: 11 }, 1).end(true);
    t.press({ x: 12, y: 11 }, 1).end(false);
    expect(placed).toHaveLength(0);
    const drag = t.press({ x: 12, y: 11 }, 1);
    drag.move({ x: 30, y: 30 }, shift);
    drag.end(true);
    expect(box(t)[0]).toEqual([10, 10]);
    expect(t.canUndo).toBe(false);
  });

  it("flips and turns exactly, keeping the box on pixel edges", () => {
    const { t, placed } = session();
    t.flip(true);
    // Left to right in place: x → 24 − x.
    expect(placed.at(-1)).toEqual({ a: -1, b: 0, c: 0, d: 1, e: 24, f: 0 });
    t.flip(true);
    t.turn();
    // 4 × 2 turned: 2 wide, 4 tall, about the same center (12, 11), its
    // left and top on whole pixels.
    const m = placed.at(-1) as Affine;
    expect([m.a, m.b, m.c, m.d]).toEqual([0, 1, -1, 0]);
    const xs = t.corners().map((p) => p.x);
    const ys = t.corners().map((p) => p.y);
    expect([Math.min(...xs), Math.max(...xs)]).toEqual([11, 13]);
    expect([Math.min(...ys), Math.max(...ys)]).toEqual([9, 13]);
    // Every pixel center lands on a pixel center.
    for (const [x, y] of [
      [10.5, 10.5],
      [13.5, 11.5],
    ] as const) {
      const p = apply(m, { x, y });
      expect([p.x % 1, p.y % 1]).toEqual([0.5, 0.5]);
    }
    // Four turns: back where it started, exactly.
    t.turn();
    t.turn();
    t.turn();
    expect(placed.at(-1)).toEqual({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0 });
  });

  it("scales from the opposite side, in whole pixels", () => {
    const { t, frame } = session();
    // The right edge's handle (14, 11), grabbed just outside the small box,
    // dragged to x 20.3: 10 wide, the left still at 10.
    const drag = t.press({ x: 14.3, y: 11 }, 1);
    drag.move({ x: 20.3, y: 30 }, shift);
    frame();
    drag.end(false);
    expect(box(t)).toEqual([
      [10, 10],
      [20, 10],
      [20, 12],
      [10, 12],
    ]);
    // A corner keeps the proportions: bottom right (20, 12) to x 30 → 20 × 4.
    const corner = t.press({ x: 20.3, y: 12.3 }, 1);
    corner.move({ x: 30, y: 14 }, shift);
    corner.end(false);
    expect(box(t)[2]).toEqual([30, 14]);
    // With shift, freely: just taller.
    const free = t.press({ x: 30.3, y: 14.3 }, 1);
    free.move({ x: 30, y: 20 }, { shift: true });
    free.end(false);
    expect(box(t)[2]).toEqual([30, 20]);
    // Never under a pixel, nor turned inside out.
    const squash = t.press({ x: 30.3, y: 15 }, 1); // the right edge
    squash.move({ x: -50, y: 15 }, shift);
    squash.end(false);
    expect(box(t)[1]?.[0]).toBe(11);
  });

  it("turns with the knob, snapping near quarter turns", () => {
    const { t, placed } = session();
    // The knob is above the top edge's middle: (12, 10 − 28 at 1 doc px per CSS px).
    expect(t.knob(1)).toEqual({ x: 12, y: -18 });
    expect(t.handleAt({ x: 12, y: -17 }, 1)).toBe("rotate");
    // A small box: inside, a press moves it; just outside, the handles.
    expect(t.handleAt({ x: 12, y: 11 }, 1)).toBe("move");
    expect(t.handleAt({ x: 14.5, y: 12.5 }, 1)).toBe("se");
    // Zoomed in (0.02 document pixels per CSS pixel, the box 200 × 100 on
    // screen): its handles reach inside it, 0.4 document pixels.
    expect(t.handleAt({ x: 13.8, y: 11.8 }, 0.02)).toBe("se");
    expect(t.handleAt({ x: 12, y: 11 }, 0.02)).toBe("move");
    expect(t.handleAt({ x: 15, y: 13 }, 0.02)).toBe("move"); // out of reach
    // Dragged round to the right of the center (12, 11), 2° short of a
    // quarter turn: snapped to exactly one.
    const drag = t.press(t.knob(1), 1);
    const a = (88 * Math.PI) / 180 - Math.PI / 2; // 2° above the horizontal
    drag.move({ x: 12 + 30 * Math.cos(a), y: 11 + 30 * Math.sin(a) }, shift);
    drag.end(false);
    const m = placed.at(-1) as Affine;
    expect([m.a, m.b, m.c, m.d]).toEqual([0, 1, -1, 0]);
    // With shift: 15° steps.
    const fine = t.press(t.knob(1), 1);
    const c = { x: 12, y: 11 };
    const k = t.knob(1);
    const start = Math.atan2(k.y - c.y, k.x - c.x);
    const b = start + (20 * Math.PI) / 180;
    fine.move({ x: c.x + 30 * Math.cos(b), y: c.y + 30 * Math.sin(b) }, { shift: true });
    fine.end(false);
    const n = placed.at(-1) as Affine;
    expect(Math.atan2(n.b, n.a)).toBeCloseTo(Math.PI / 2 + Math.PI / 12, 9);
  });

  it("nudges, and a step back to where it was isn't kept", () => {
    const { t } = session();
    t.nudge(1, 0);
    t.nudge(-1, 0);
    expect(box(t)[0]).toEqual([10, 10]);
    t.undo();
    expect(box(t)[0]).toEqual([11, 10]);
    // A new step drops the redo.
    t.nudge(0, 5);
    expect(t.canRedo).toBe(false);
    // A drag that ends where it began adds nothing.
    const still = t.press({ x: 12, y: 16 }, 1);
    still.end(false);
    t.undo();
    expect(box(t)[0]).toEqual([11, 10]);
  });
});
