/**
 * Touch gestures on an editing surface, shared by the tip and texture
 * editors: following the fingers from the first one down to the last one
 * up, and telling what they did.
 *
 * - **Pinch and pan:** once a second finger lands, the gesture navigates.
 *   Each move of one of the first two fingers gives a `Pinch`: where their
 *   midpoint was when they began, where it is now, and how much their
 *   spread has grown since. A finger left behind when the other lifts
 *   still pans, until the last one lifts.
 * - **Taps:** a gesture of two or three fingers that ends quickly, with no
 *   finger straying, is a tap: two undo, three redo (as on the canvas).
 *
 * It only reports; what a pinch or a tap does is up to the surface. It
 * reads nothing from the page (just the events' positions and times), so
 * it can be tested with made-up events (touch-gesture.test.ts).
 *
 * The canvas (apps/web/src/main.ts) follows its own fingers, since its
 * gestures also rotate and snap, but it shares the tap limits below.
 */

/** A touch gesture counts as a tap if it ends within this time (ms)... */
export const TAP_MAX_MS = 350;
/** ...and no finger strays further than this from where it landed (CSS px). */
export const TAP_MAX_MOVE = 15;

export interface Point {
  readonly x: number;
  readonly y: number;
}

/** The parts of a pointer event a gesture needs. */
export type FingerEvent = Pick<
  PointerEvent,
  "pointerId" | "clientX" | "clientY" | "timeStamp" | "type" | "isPrimary"
>;

/**
 * A pinch so far: the content that was under `start` (screen px, the
 * fingers' midpoint when they began) should now be under `to` (their
 * midpoint now), shown `scale` times as big as it was then (1: a pan).
 *
 * It's measured from the start, not from the last step, so a surface that
 * couldn't follow for a while (a texture that fits its box can't scroll)
 * catches up once it can, rather than drifting from under the fingers.
 * `fresh` marks a pinch's first report (and a new one each time the
 * fingers doing it change, e.g. one lifts): the surface then notes what's
 * under `start`, and its zoom, to work from.
 */
export interface Pinch {
  readonly start: Point;
  readonly to: Point;
  readonly scale: number;
  readonly fresh: boolean;
}

export class TouchGesture {
  /** Fingers down now: where each is. In landing order (a Map keeps it). */
  #fingers = new Map<number, Point>();
  /** Where each finger of this gesture landed (lifted ones too). */
  #landed = new Map<number, Point>();
  /** When the gesture's first finger landed (the events' clock). */
  #start = 0;
  /** The most fingers down at once in this gesture. */
  #most = 0;
  /** The furthest any finger has strayed from where it landed. */
  #strayed = 0;
  /** Whether it can't be a tap: a touch was cancelled, or the surface said so. */
  #spoiled = false;
  /**
   * The pinch under way: which fingers do it (their ids), and their
   * midpoint and spread when they began. Null until a navigating move.
   */
  #pinch: { fingers: string; start: Point; spread: number } | null = null;

  /** How many fingers are down. */
  get count(): number {
    return this.#fingers.size;
  }

  /**
   * Whether this gesture has had two fingers down at some point: it's for
   * navigating (or a tap), not for drawing or dragging, until it ends.
   */
  get navigating(): boolean {
    return this.#most >= 2;
  }

  /** A finger landed. */
  down(e: FingerEvent) {
    // The first finger of a new touch: anything still listed is stale (a
    // lift the page never heard of, say), so a stuck "finger" can't keep
    // the gesture going forever.
    if (e.isPrimary || this.#fingers.size === 0) this.#reset(e.timeStamp);
    const at = { x: e.clientX, y: e.clientY };
    this.#fingers.set(e.pointerId, at);
    this.#landed.set(e.pointerId, at);
    this.#most = Math.max(this.#most, this.#fingers.size);
  }

  /**
   * A finger moved. While navigating, returns the pinch so far (null when
   * it's not one of the first two fingers down, or not navigating).
   */
  move(e: FingerEvent): Pinch | null {
    if (!this.#fingers.has(e.pointerId)) return null; // not one of ours
    const at = { x: e.clientX, y: e.clientY };
    const landed = this.#landed.get(e.pointerId) ?? at;
    this.#strayed = Math.max(this.#strayed, Math.hypot(at.x - landed.x, at.y - landed.y));
    // The fingers that pinch: the first two of those down now (or the one
    // left, which pans), measured before and after this move.
    const [a, b] = [...this.#fingers.keys()];
    const pinching = (): { mid: Point; spread: number } => {
      const p = this.#fingers.get(a ?? -1) ?? at;
      const q = b === undefined ? p : (this.#fingers.get(b) ?? p);
      return { mid: midpoint(p, q), spread: Math.hypot(p.x - q.x, p.y - q.y) };
    };
    const before = pinching();
    this.#fingers.set(e.pointerId, at);
    if (!this.navigating || (e.pointerId !== a && e.pointerId !== b)) return null;
    const now = pinching();
    // New fingers doing it (the first move of a pinch, or one lifted): it
    // starts again from where they were before this move.
    const fingers = `${a},${b}`;
    const fresh = this.#pinch?.fingers !== fingers;
    if (fresh) this.#pinch = { fingers, start: before.mid, spread: before.spread };
    const pinch = this.#pinch as { start: Point; spread: number };
    return {
      start: pinch.start,
      to: now.mid,
      // One finger, or fingers (nearly) on top of each other: no sensible
      // scale, so a pan.
      scale: pinch.spread < 1 || now.spread < 1 ? 1 : now.spread / pinch.spread,
      fresh,
    };
  }

  /**
   * A finger lifted (`pointerup`) or was taken away (`pointercancel`).
   * When it's the last, returns what a tap means (`"undo"`, `"redo"`), or
   * null for no tap.
   */
  up(e: FingerEvent): "undo" | "redo" | null {
    if (!this.#fingers.delete(e.pointerId)) return null;
    // A cancelled touch (iPad palm rejection as the Pencil lands, a system
    // gesture) is never part of a tap.
    if (e.type === "pointercancel") this.#spoiled = true;
    if (this.#fingers.size > 0) return null;
    const tap =
      !this.#spoiled && this.#strayed < TAP_MAX_MOVE && e.timeStamp - this.#start < TAP_MAX_MS;
    const most = this.#most;
    this.#reset(e.timeStamp);
    if (!tap) return null;
    return most === 2 ? "undo" : most === 3 ? "redo" : null;
  }

  /** This gesture isn't a tap, however it ends (e.g. the Pencil drew meanwhile). */
  spoil() {
    if (this.#fingers.size > 0) this.#spoiled = true;
  }

  #reset(now: number) {
    this.#fingers.clear();
    this.#landed.clear();
    this.#start = now;
    this.#most = 0;
    this.#strayed = 0;
    this.#spoiled = false;
    this.#pinch = null;
  }
}

function midpoint(a: Point, b: Point): Point {
  return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}
