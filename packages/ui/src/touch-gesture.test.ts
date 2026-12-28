// Touch gestures (touch-gesture.ts), on made-up pointer events: no page needed.
import { describe, expect, it } from "vitest";
import { TAP_MAX_MOVE, TAP_MAX_MS, TouchGesture } from "./touch-gesture";

/** A pointer event's worth: finger `id` at (`x`, `y`) at time `t` (ms). */
const at = (id: number, x: number, y: number, t: number, type = "pointermove") => ({
  pointerId: id,
  clientX: x,
  clientY: y,
  timeStamp: t,
  type,
  isPrimary: id === 1,
});

/** Fingers 1..n land at time 0 (side by side), then all lift at time `t`. */
function tap(g: TouchGesture, n: number, t: number) {
  for (let id = 1; id <= n; id++) g.down(at(id, id * 40, 100, 0));
  let result: string | null = null;
  for (let id = 1; id <= n; id++) result = g.up(at(id, id * 40, 100, t, "pointerup"));
  return result;
}

describe("TouchGesture", () => {
  it("reads a quick two-finger tap as undo, three as redo", () => {
    const g = new TouchGesture();
    expect(tap(g, 2, 100)).toBe("undo");
    expect(tap(g, 3, 100)).toBe("redo");
  });

  it("reads one finger, a slow tap, or four fingers as no tap", () => {
    const g = new TouchGesture();
    expect(tap(g, 1, 100)).toBeNull();
    expect(tap(g, 2, TAP_MAX_MS + 1)).toBeNull();
    expect(tap(g, 4, 100)).toBeNull();
  });

  it("isn't a tap if a finger strays, a touch is cancelled, or it's spoiled", () => {
    const g = new TouchGesture();
    g.down(at(1, 0, 0, 0));
    g.down(at(2, 50, 0, 0));
    g.move(at(2, 50 + TAP_MAX_MOVE, 0, 50));
    g.up(at(1, 0, 0, 100, "pointerup"));
    expect(g.up(at(2, 65, 0, 100, "pointerup"))).toBeNull();

    g.down(at(1, 0, 0, 0));
    g.down(at(2, 50, 0, 0));
    g.up(at(1, 0, 0, 100, "pointercancel"));
    expect(g.up(at(2, 50, 0, 100, "pointerup"))).toBeNull();

    g.down(at(1, 0, 0, 0));
    g.down(at(2, 50, 0, 0));
    g.spoil();
    g.up(at(1, 0, 0, 100, "pointerup"));
    expect(g.up(at(2, 50, 0, 100, "pointerup"))).toBeNull();
    expect(tap(g, 2, 100)).toBe("undo"); // the next gesture starts afresh
  });

  it("gives pinch steps once two fingers are down, none for one", () => {
    const g = new TouchGesture();
    g.down(at(1, 0, 0, 0));
    expect(g.move(at(1, 10, 0, 10))).toBeNull(); // one finger: the surface's own
    expect(g.navigating).toBe(false);
    g.down(at(2, 110, 0, 20));
    expect(g.navigating).toBe(true);
    // Finger 2 moves out: the spread doubles, the midpoint shifts right.
    expect(g.move(at(2, 210, 0, 30))).toEqual({
      start: { x: 60, y: 0 },
      to: { x: 110, y: 0 },
      scale: 2,
      fresh: true,
    });
    // Then finger 1 moves out too: measured from the pinch's start.
    expect(g.move(at(1, -90, 0, 40))).toEqual({
      start: { x: 60, y: 0 },
      to: { x: 60, y: 0 },
      scale: 3,
      fresh: false,
    });
  });

  it("keeps panning with the finger left after a pinch, until the last lifts", () => {
    const g = new TouchGesture();
    g.down(at(1, 0, 0, 0));
    g.down(at(2, 100, 0, 0));
    g.move(at(2, 110, 0, 40)); // a pinch step
    g.up(at(1, 0, 0, 50, "pointerup"));
    expect(g.navigating).toBe(true);
    // The finger left starts a pan of its own, from where it was.
    expect(g.move(at(2, 120, 30, 60))).toEqual({
      start: { x: 110, y: 0 },
      to: { x: 120, y: 30 },
      scale: 1,
      fresh: true,
    });
  });

  it("forgets stale fingers when a new touch begins", () => {
    const g = new TouchGesture();
    g.down(at(1, 0, 0, 0));
    g.down(at(2, 50, 0, 0)); // finger 2 lifts unheard
    g.up(at(1, 0, 0, 100, "pointerup"));
    expect(g.count).toBe(1);
    g.down(at(1, 0, 0, 1000)); // a new first finger
    expect(g.count).toBe(1);
    expect(g.navigating).toBe(false);
  });
});
