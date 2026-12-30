/**
 * A transform in progress, as the user works it: the box around the
 * lifted pixels, its handles, dragging them, the bar's flips and turns,
 * and the transform's own working history (owner, 2026-12-30: "transforms
 * should have a temporary history while moving around to undo/redo
 * working steps"; once finished it's one step on the layer, which is the
 * engine's business).
 *
 * The engine holds the pixels (`MinxelDocument.beginTransform` lifted
 * them); this holds where they go, and hands each new map to `place`
 * (`setTransform`). It knows nothing of the page: positions come in
 * document pixels, with how many document pixels one CSS pixel spans
 * (`docPerCss`, for handle sizes), so it's tested without a browser.
 *
 * ## Parameters, not matrices
 *
 * A transform is kept as a move, a scale (negative: flipped) and a turn
 * about the box's center (`Params`), and its map rebuilt from them each
 * time, rather than as a matrix multiplied by each change. Multiplying
 * piles up rounding, and pixel art needs exact maps: a quarter turn should
 * be exact 0s and 1s however it was reached (`rotationAbout`).
 *
 * ## Snapping to pixels
 *
 * - Moves go in whole pixels.
 * - Scaled sides are whole numbers of pixels (at least 1).
 * - After every change, the box shifts (by under a pixel) so its left
 *   and top land on pixel edges. For an unturned box, every edge does;
 *   for a quarter-turned one, that's what makes pixel centers land on
 *   pixel centers (the engine's nearest-neighbor sampling is then exact).
 * - A turn snaps to whole quarter turns near them (within `QUARTER_SNAP`),
 *   or with shift held, to 15° steps.
 */
import type { Affine, PixelRect, Point } from "@minxel/core";
import { apply, compose, rotationAbout, scalingAbout, translation } from "./affine";

/** What a press grabs: the box (to move it), the knob (to turn it), or a
 *  corner or edge handle (to scale it), named by compass direction. */
export type Handle = "move" | "rotate" | "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

/** A pointer dragging something on the canvas (a transform's handle, or a
 *  new selection's shape), in document pixels. */
export interface Drag {
  move(p: Point, modifiers: { shift: boolean }): void;
  /** The pointer lifted (kept), or was taken away (`cancel`: undone). */
  end(cancel: boolean): void;
}

/** How near (CSS pixels) a press must be to grab a handle. */
export const HANDLE_REACH = 20;
/** How far (CSS pixels) the turning knob sits above the box's top edge. */
export const KNOB_DISTANCE = 28;
/** A turn within this of a whole quarter turn snaps to it (radians). */
export const QUARTER_SNAP = (4 * Math.PI) / 180;
const STEP_15 = Math.PI / 12;

/** Where the lifted pixels go: see the module docs. */
interface Params {
  /** The box's center's move from where it started, document pixels. */
  dx: number;
  dy: number;
  /** Width and height multipliers; negative is flipped. */
  sx: number;
  sy: number;
  /** Turned clockwise (on screen), radians, in (−π, π]. */
  angle: number;
}

const START: Params = { dx: 0, dy: 0, sx: 1, sy: 1, angle: 0 };

/** The compass handles: their direction in the box's own frame. */
const HANDLES: readonly (readonly [Handle, number, number])[] = [
  ["nw", -1, -1],
  ["n", 0, -1],
  ["ne", 1, -1],
  ["e", 1, 0],
  ["se", 1, 1],
  ["s", 0, 1],
  ["sw", -1, 1],
  ["w", -1, 0],
];

export class TransformSession {
  /** The rectangle lifted, where the box starts. */
  readonly rect: PixelRect;
  /** Working steps: where the box has been, oldest first. */
  #steps: Params[] = [START];
  /** Which step is current (later ones are redo). */
  #at = 0;
  /** Shown now: the current step, or a drag's live position. */
  #shown: Params = START;
  readonly #place: (m: Affine) => void;
  /** The map last handed to `place` (none placed again: each placement
   *  resamples every covered pixel). Starts as the engine's own. */
  #placed: Affine;
  /** Whether a drag has moved the box since the last `flush`. */
  #waiting = false;
  /** Set by `close`: nothing more is placed. */
  #closed = false;

  /**
   * `place` hands a map to the engine. Placing a big selection takes a
   * while (every covered pixel is resampled), so drags don't place on
   * every move: the host calls `flush` once a frame, before drawing, and
   * the latest position wins. (Steps, undo and the bar's buttons place at
   * once.)
   */
  constructor(rect: PixelRect, place: (m: Affine) => void) {
    this.rect = rect;
    this.#place = place;
    this.#placed = this.matrix; // what `beginTransform` placed: the identity
  }

  /** Place a drag's latest position, if it moved since the last flush. */
  flush(): void {
    if (!this.#waiting) return;
    this.#waiting = false;
    this.#placeNow();
  }

  /**
   * The transform is over (kept or cancelled): place nothing more. A drag
   * still under way when it ended (a key, or another finger, finished it)
   * goes on harmlessly, its moves and end ignored.
   */
  close(): void {
    this.#closed = true;
    this.#waiting = false;
  }

  /** The map shown now. */
  get matrix(): Affine {
    return this.#matrixOf(this.#shown);
  }

  /** The box's corners now, document pixels: top left, top right, bottom
   *  right, bottom left (in the box's own frame, as turned). */
  corners(): Point[] {
    const { x, y, width, height } = this.rect;
    const m = this.matrix;
    return [
      { x, y },
      { x: x + width, y },
      { x: x + width, y: y + height },
      { x, y: y + height },
    ].map((p) => apply(m, p));
  }

  /** Every handle and where it is now (document pixels). */
  handles(docPerCss: number): { handle: Handle; at: Point }[] {
    const { hw, hh } = this.#half(this.#shown);
    const out: { handle: Handle; at: Point }[] = HANDLES.map(([handle, hx, hy]) => ({
      handle,
      at: this.#fromBox(this.#shown, hx * hw, hy * hh),
    }));
    out.push({ handle: "rotate", at: this.knob(docPerCss) });
    return out;
  }

  /** The turning knob, above the box's top edge. */
  knob(docPerCss: number): Point {
    const { hh } = this.#half(this.#shown);
    return this.#fromBox(this.#shown, 0, -hh - KNOB_DISTANCE * docPerCss);
  }

  /**
   * What a press at `p` grabs: the nearest handle within reach, or the box
   * itself (a press anywhere else moves it: easier on small screens). A box
   * small on screen would be all handles, so inside one, a press moves it;
   * its handles are grabbed from outside.
   */
  handleAt(p: Point, docPerCss: number): Handle {
    const { hw, hh } = this.#half(this.#shown);
    const u = this.#toBox(this.#shown, p);
    const inside = Math.abs(u.x) <= hw && Math.abs(u.y) <= hh;
    const small = Math.min(hw, hh) * 2 < 3 * HANDLE_REACH * docPerCss;
    if (inside && small) return "move";
    let best: Handle = "move";
    let bestDistance = HANDLE_REACH * docPerCss;
    for (const { handle, at } of this.handles(docPerCss)) {
      const distance = Math.hypot(p.x - at.x, p.y - at.y);
      if (distance <= bestDistance) {
        best = handle;
        bestDistance = distance;
      }
    }
    return best;
  }

  /** A press at `p`: drag whatever's there. Its end is one working step. */
  press(p: Point, docPerCss: number): Drag {
    const handle = this.handleAt(p, docPerCss);
    const start = this.#shown;
    return {
      move: (q, { shift }) => this.#show(this.#dragged(start, handle, p, q, shift)),
      end: (cancel) => {
        if (cancel) this.#show(start, true);
        else this.#step(this.#shown);
      },
    };
  }

  /** Flip within the box: left to right (`horizontal`), or top to bottom. */
  flip(horizontal: boolean): void {
    const s = this.#shown;
    this.#step(horizontal ? { ...s, sx: -s.sx } : { ...s, sy: -s.sy });
  }

  /** A quarter turn clockwise. */
  turn(): void {
    const s = this.#shown;
    this.#step({ ...s, angle: wrapAngle(snapQuarter(s.angle + Math.PI / 2, QUARTER_SNAP)) });
  }

  /** Move by whole pixels (the arrow keys). */
  nudge(dx: number, dy: number): void {
    const s = this.#shown;
    this.#step({ ...s, dx: s.dx + Math.round(dx), dy: s.dy + Math.round(dy) });
  }

  get canUndo(): boolean {
    return this.#at > 0;
  }

  get canRedo(): boolean {
    return this.#at < this.#steps.length - 1;
  }

  /** Back one working step. Returns whether there was one. */
  undo(): boolean {
    if (!this.canUndo) return false;
    this.#at--;
    this.#show(this.#steps[this.#at] ?? START, true);
    return true;
  }

  redo(): boolean {
    if (!this.canRedo) return false;
    this.#at++;
    this.#show(this.#steps[this.#at] ?? START, true);
    return true;
  }

  // ----- inside ------------------------------------------------------------

  /** Keep `p` as the next working step (snapped to pixels), dropping any
   *  redo, and show it. A step that changes nothing isn't kept. */
  #step(p: Params): void {
    const next = this.#aligned(p);
    const current = this.#steps[this.#at] ?? START;
    if (sameParams(next, current)) {
      this.#show(current, true);
      return;
    }
    this.#steps = [...this.#steps.slice(0, this.#at + 1), next];
    this.#at = this.#steps.length - 1;
    this.#show(next, true);
  }

  /** Show `p`: placed now, or (`now` false, for drags) at the next
   *  `flush`, the latest position winning. */
  #show(p: Params, now = false): void {
    this.#shown = p;
    if (now) {
      this.#waiting = false;
      this.#placeNow();
    } else {
      this.#waiting = true;
    }
  }

  /** Hand the shown map to the engine, unless it's the one there already
   *  or the transform is over. */
  #placeNow(): void {
    const m = this.matrix;
    if (this.#closed || sameMap(m, this.#placed)) return;
    this.#placed = m;
    this.#place(m);
  }

  /** Where a drag from `from` to `to`, grabbing `handle`, leaves `start`. */
  #dragged(start: Params, handle: Handle, from: Point, to: Point, shift: boolean): Params {
    if (handle === "move") {
      return {
        ...start,
        dx: start.dx + Math.round(to.x - from.x),
        dy: start.dy + Math.round(to.y - from.y),
      };
    }
    if (handle === "rotate") {
      const c = this.#center(start);
      const turned =
        start.angle + Math.atan2(to.y - c.y, to.x - c.x) - Math.atan2(from.y - c.y, from.x - c.x);
      const angle = shift
        ? Math.round(turned / STEP_15) * STEP_15
        : snapQuarter(turned, QUARTER_SNAP);
      return this.#aligned({ ...start, angle: wrapAngle(angle) });
    }
    return this.#aligned(this.#scaled(start, handle, to, shift));
  }

  /**
   * `start` scaled by dragging `handle` to `to`: the opposite edge (or
   * corner) stays put, the grabbed one follows the pointer, in the box's
   * own frame (so a turned box scales along its own sides). Corners keep
   * the box's proportions, unless `free` (shift).
   */
  #scaled(start: Params, handle: Handle, to: Point, free: boolean): Params {
    const [, hx = 0, hy = 0] = HANDLES.find(([h]) => h === handle) ?? [];
    const { hw, hh } = this.#half(start);
    const u = this.#toBox(start, to); // the pointer, in the box's frame
    // New width and height, as the pointer has them (edge handles: one).
    let width = hx === 0 ? 2 * hw : hx * u.x + hw;
    let height = hy === 0 ? 2 * hh : hy * u.y + hh;
    if (hx !== 0 && hy !== 0 && !free) {
      // Proportional: the pointer projected onto the diagonal from the
      // fixed corner through the grabbed one.
      const k =
        (hx * (u.x + hx * hw) * 2 * hw + hy * (u.y + hy * hh) * 2 * hh) /
        (4 * hw * hw + 4 * hh * hh);
      width = 2 * hw * k;
      height = 2 * hh * k;
    }
    // Whole pixels, at least one. (Proportional: the width decides.)
    const w = Math.max(1, Math.round(width));
    const h =
      hx !== 0 && hy !== 0 && !free
        ? Math.max(1, (w / (2 * hw)) * 2 * hh)
        : Math.max(1, Math.round(height));
    // The fixed side stays: the center moves half the growth, toward the
    // grabbed side, in the box's frame.
    const cx = hx === 0 ? 0 : hx * (w / 2 - hw);
    const cy = hy === 0 ? 0 : hy * (h / 2 - hh);
    const shift = this.#turnVector(start.angle, cx, cy);
    return {
      ...start,
      dx: start.dx + shift.x,
      dy: start.dy + shift.y,
      sx: Math.sign(start.sx) * (w / this.rect.width),
      sy: Math.sign(start.sy) * (h / this.rect.height),
    };
  }

  /** `p` moved by under a pixel so the box's left and top are on pixel
   *  edges (see the module docs). */
  #aligned(p: Params): Params {
    const corners = this.#cornersOf(p);
    const left = Math.min(...corners.map((c) => c.x));
    const top = Math.min(...corners.map((c) => c.y));
    // (Rounded twice: a left at 9.999999999 is 10, not a shift of 1e-9.)
    const fix = (v: number) => Math.round(v) - Math.round(v * 1e6) / 1e6;
    return { ...p, dx: p.dx + fix(left), dy: p.dy + fix(top) };
  }

  /** The map for `p`: about the rectangle's center, scale, turn, move. */
  #matrixOf(p: Params): Affine {
    const c = this.#rectCenter();
    const origin = { x: 0, y: 0 };
    return compose(
      translation(c.x + p.dx, c.y + p.dy),
      compose(
        rotationAbout(p.angle, origin),
        compose(scalingAbout(p.sx, p.sy, origin), translation(-c.x, -c.y)),
      ),
    );
  }

  #cornersOf(p: Params): Point[] {
    const { x, y, width, height } = this.rect;
    const m = this.#matrixOf(p);
    return [
      { x, y },
      { x: x + width, y },
      { x: x + width, y: y + height },
      { x, y: y + height },
    ].map((q) => apply(m, q));
  }

  #rectCenter(): Point {
    const { x, y, width, height } = this.rect;
    return { x: x + width / 2, y: y + height / 2 };
  }

  /** The box's center under `p`. */
  #center(p: Params): Point {
    const c = this.#rectCenter();
    return { x: c.x + p.dx, y: c.y + p.dy };
  }

  /** Half the box's width and height under `p` (positive: flips don't
   *  change its size). */
  #half(p: Params): { hw: number; hh: number } {
    return {
      hw: (Math.abs(p.sx) * this.rect.width) / 2,
      hh: (Math.abs(p.sy) * this.rect.height) / 2,
    };
  }

  /** (u, v) in the box's frame (from its center, along its turned sides)
   *  as a document point. */
  #fromBox(p: Params, u: number, v: number): Point {
    const c = this.#center(p);
    const t = this.#turnVector(p.angle, u, v);
    return { x: c.x + t.x, y: c.y + t.y };
  }

  /** A document point in the box's frame under `p`. */
  #toBox(p: Params, q: Point): Point {
    const c = this.#center(p);
    return this.#turnVector(-p.angle, q.x - c.x, q.y - c.y);
  }

  /** (u, v) turned by `angle` (clockwise on screen). */
  #turnVector(angle: number, u: number, v: number): Point {
    return apply(rotationAbout(angle, { x: 0, y: 0 }), { x: u, y: v });
  }
}

/** `angle` as a whole number of quarter turns, if within `reach` of one. */
function snapQuarter(angle: number, reach: number): number {
  const quarter = Math.PI / 2;
  const nearest = Math.round(angle / quarter) * quarter;
  return Math.abs(angle - nearest) <= reach ? nearest : angle;
}

/** `angle` in (−π, π]. */
function wrapAngle(angle: number): number {
  const turn = 2 * Math.PI;
  const wrapped = angle - Math.ceil((angle - Math.PI) / turn) * turn;
  // A whole number of quarter turns stays one exactly (for rotationAbout).
  const quarters = Math.round(wrapped / (Math.PI / 2));
  return Math.abs(wrapped - quarters * (Math.PI / 2)) < 1e-9 ? quarters * (Math.PI / 2) : wrapped;
}

function sameMap(m: Affine, n: Affine): boolean {
  return m.a === n.a && m.b === n.b && m.c === n.c && m.d === n.d && m.e === n.e && m.f === n.f;
}

function sameParams(a: Params, b: Params): boolean {
  const close = (u: number, v: number) => Math.abs(u - v) < 1e-9;
  return (
    close(a.dx, b.dx) &&
    close(a.dy, b.dy) &&
    close(a.sx, b.sx) &&
    close(a.sy, b.sy) &&
    close(a.angle, b.angle)
  );
}
