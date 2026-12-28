/**
 * `<mx-tip-editor>`: edits a brush tip's outline: the points of its shape,
 * each with an optional rounded corner (docs/brush-engine.md §4).
 *
 * The editing area shows tip units: the dashed square is the tip box
 * (−0.5 to 0.5, the brush's full size), with room around it. Behind the
 * outline the host can fill in `shape`, the polygon the engine paints for
 * this tip (rounded corners included), so the result is what you see. It's
 * drawn as a vector, smooth at any zoom (owner: a painted picture of the
 * tip, enlarged, made narrow diagonal parts hard to read; its jagged steps
 * were the picture's own pixels, not how any brush paints).
 *
 * - **Move** a point: drag it.
 * - **Add** a point: tap a "+" in the middle of an edge.
 * - **Select** a point (tap): its corner radius gets a slider below, and a
 *   × beside it (or the "delete point" button by the slider) deletes it (a
 *   tip keeps at least one point).
 * - **Snap to grid** (a switch): dragged points land on a grid, shown as
 *   finer lines; handy for clean shapes, or putting one back exactly. Its
 *   density (`grid`: divisions across the tip box, 16 to start) has a slider
 *   while snap is on (owner). The grid starts at the box's edges, so they
 *   are always on it (and the centre too, for an even count).
 * - **Zoom and pan** (owner: points close together, for long narrow
 *   shapes): pinch with two fingers (moving them pans), Ctrl / ⌘ + wheel
 *   (a trackpad pinch), or the − / + buttons; while zoomed in, the wheel
 *   pans. Handles keep their size on screen, so close points come apart,
 *   and the fine snap grows finer with the zoom. A second finger takes
 *   back whatever the first one began (a drag, a press on + or ×).
 * - **Undo / redo** (buttons, `undo()` / `redo()`, or tap with two fingers
 *   to undo, three to redo, as on the canvas): the edits made here, for as
 *   long as this tip is open. The host calls `resetHistory()` when it
 *   shows a different tip (or the editor is left), which forgets them and
 *   the zoom.
 *
 * Properties: `points` (`{ x, y, radius? }[]`, in order around the shape),
 * `grid` (snap grid divisions across the tip box, 2 to 64), `shape` (the
 * engine's outline of the tip, `[x0, y0, x1, y1, …]` in tip units, filled
 * by the nonzero rule: `@minxel/core`'s `tipOutline`).
 *
 * Style: `--mx-tip-area-max` caps the editing area's width (it's square,
 * so its height too), for a host short on height; `--mx-tip-ink` colors
 * the shape (default `--mx-ink`).
 *
 * Events: `tip-input` `{ points }` while a drag or slider moves (for live
 * previews), `tip-change` `{ points }` when an edit is done (drop, add,
 * delete, slider released).
 */
import { css, html, LitElement, nothing, svg } from "lit";
import "./icon-button";
import "./range";
import "./toggle";
import { base, emit, noTapZoom } from "./shared";
import { type Point, TAP_MAX_MOVE, TouchGesture } from "./touch-gesture";

export interface EditablePoint {
  readonly x: number;
  readonly y: number;
  readonly radius?: number;
}

/** How far from the centre the editing area reaches, in tip units. */
const VIEW = 0.8;
/** Points snap to multiples of this (tip units): tidy numbers, still fine. */
const SNAP = 0.005;
/**
 * Finer snaps for zooming in, tidy too. The one used is the coarsest no
 * bigger than SNAP shrunk by the zoom, so a drag moves in steps about as
 * big on screen at any zoom. (Points are kept to 4 decimals: 0.0005 fits.)
 */
const SNAPS = [SNAP, 0.0025, 0.001, 0.0005];
/** The closest zoom: 16 × the whole area (a tenth of the tip box across). */
const ZOOM_MAX = 16;
/** Wheel zoom: how much one pixel of wheel scrolling zooms (exponentially). */
const WHEEL_ZOOM = 0.01;
/** The snap grid's density limits: divisions across the tip box. */
const GRID_MIN = 2;
const GRID_MAX = 64;
/** Lines every quarter unit: the editor's background grid. */
const QUARTERS = [-0.75, -0.5, -0.25, 0, 0.25, 0.5, 0.75];
/** The engine's limit on points per tip. */
const MAX_POINTS = 256;

export class TipEditor extends LitElement {
  static override properties = {
    points: { attribute: false },
    shape: { attribute: false },
    selected: { state: true },
    snap: { state: true },
    grid: { type: Number },
    history: { state: true },
    view: { state: true },
  };

  declare points: readonly EditablePoint[];
  declare shape: ArrayLike<number>;
  /** Index of the selected point, or −1. */
  declare selected: number;
  /** Whether dragged points snap to the grid. */
  declare snap: boolean;
  /** The snap grid: this many divisions across the tip box (−0.5 to 0.5). */
  declare grid: number;
  /**
   * The edit history: earlier outlines to go back to (`undo`, most recent
   * last) and undone ones to go forward to (`redo`). Replaced, not
   * mutated, so a change re-renders the buttons.
   */
  declare history: { undo: readonly EditablePoint[][]; redo: readonly EditablePoint[][] };
  /**
   * What the editing area shows: `scale` times closer than the whole area
   * (1 to ZOOM_MAX), centred on (`x`, `y`) in tip units.
   */
  declare view: { scale: number; x: number; y: number };

  /**
   * The point being dragged, its pointer, whether that's a finger, and
   * which point was selected before (put back if the drag is taken back).
   */
  #drag: { index: number; pointerId: number; touch: boolean; selectedBefore: number } | null = null;
  /** The outline before the edit in progress (a drag, a slider), if any. */
  #before: readonly EditablePoint[] | null = null;
  /** The fingers on the editing area: pinches, pans and undo / redo taps. */
  #gesture = new TouchGesture();
  /**
   * A press on +, × or empty space, where it landed, and what it does
   * (add, delete, deselect): done when its pointer lifts, not when it
   * lands, so a finger that turns out to be the start of a pinch or a
   * two-finger tap hasn't changed anything; and only if it lifts near
   * where it landed (a tap), so sliding off is a way out, as with a button.
   */
  #press: { pointerId: number; x: number; y: number; act: () => void } | null = null;
  /** The pinch under way: the zoom it began at and the tip units under its start. */
  #pinchFrom: { scale: number; u: number; v: number } | null = null;
  /**
   * The view when the touch gesture's first finger landed: an undo / redo
   * tap puts it back, undoing the nudge the fingers give it (as the canvas
   * does).
   */
  #viewBefore: { scale: number; x: number; y: number } | null = null;

  constructor() {
    super();
    this.points = [];
    this.shape = [];
    this.selected = -1;
    this.snap = false;
    this.grid = 16;
    this.history = { undo: [], redo: [] };
    this.view = { scale: 1, x: 0, y: 0 };
  }

  // ----- history --------------------------------------------------------------------

  /** Forget the edit history and the zoom (the host shows another tip, or leaves). */
  resetHistory() {
    this.#before = null;
    this.selected = -1; // a point index means nothing in another tip
    this.history = { undo: [], redo: [] };
    this.view = { scale: 1, x: 0, y: 0 };
  }

  /** Go back one edit. */
  undo() {
    const previous = this.history.undo.at(-1);
    if (!previous) return;
    this.history = {
      undo: this.history.undo.slice(0, -1),
      redo: [...this.history.redo, [...this.points]],
    };
    this.#restore(previous);
  }

  /** Go forward one undone edit. */
  redo() {
    const next = this.history.redo.at(-1);
    if (!next) return;
    this.history = {
      undo: [...this.history.undo, [...this.points]],
      redo: this.history.redo.slice(0, -1),
    };
    this.#restore(next);
  }

  #restore(points: readonly EditablePoint[]) {
    this.points = points;
    this.selected = -1;
    emit(this, "tip-change", { points });
  }

  /** An edit is starting: remember the outline as it was. */
  #begin() {
    this.#before ??= this.points;
  }

  /** The edit is done: record it (if it changed anything) and report it. */
  #commit() {
    const before = this.#before;
    this.#before = null;
    if (!before || before === this.points) return;
    this.history = { undo: [...this.history.undo, [...before]], redo: [] };
    emit(this, "tip-change", { points: this.points });
  }

  override willUpdate(changed: Map<string, unknown>) {
    // A different tip (or fewer points): keep the selection valid.
    if (changed.has("points") && this.selected >= this.points.length) this.selected = -1;
  }

  static override styles = [
    base,
    css`
      :host {
        display: block;
      }
      /* The editing area: one SVG, the tip's shape filled in underneath,
         the grid, the outline and handles on top. */
      .area {
        position: relative;
        /* Square, as wide as the editor unless the host caps it (a short
           column: the controls below must still show). */
        width: min(100%, var(--mx-tip-area-max, 100%));
        margin: 0 auto;
        aspect-ratio: 1;
        overflow: hidden;
        background: repeating-conic-gradient(#e6e6e6 0 25%, #f7f7f7 0 50%) 0 0 / 16px 16px;
      }
      .shape {
        fill: var(--mx-tip-ink, var(--mx-ink));
        opacity: 0.85;
      }
      svg {
        position: absolute;
        inset: 0;
        display: block;
        width: 100%;
        height: 100%;
        touch-action: none; /* drags move points, never scroll */
      }
      .remove rect {
        fill: var(--mx-ink);
      }
      .remove path {
        stroke: var(--mx-paper);
        stroke-width: 1.5;
        vector-effect: non-scaling-stroke;
      }
      .remove {
        cursor: pointer;
      }
      .grid {
        stroke: rgba(60, 60, 80, 0.22);
        stroke-width: 1;
        vector-effect: non-scaling-stroke;
      }
      .box {
        fill: none;
        stroke: var(--mx-slate);
        stroke-width: 1;
        stroke-dasharray: 4 4;
        vector-effect: non-scaling-stroke;
        opacity: 0.6;
      }
      .outline {
        fill: none;
        stroke: var(--mx-slate);
        stroke-width: 1.5;
        vector-effect: non-scaling-stroke;
      }
      .handle {
        fill: var(--mx-paper);
        stroke: var(--mx-slate);
        stroke-width: 2;
        vector-effect: non-scaling-stroke;
        cursor: grab;
      }
      .handle.selected {
        fill: var(--mx-sky);
      }
      .hit {
        fill: transparent;
        cursor: grab;
      }
      .corner {
        fill: none;
        stroke: var(--mx-focus);
        stroke-width: 1;
        stroke-dasharray: 3 3;
        vector-effect: non-scaling-stroke;
      }
      .insert circle {
        fill: var(--mx-paper);
        stroke: var(--mx-slate);
        stroke-width: 1;
        vector-effect: non-scaling-stroke;
        opacity: 0.8;
      }
      .insert path {
        stroke: var(--mx-slate);
        stroke-width: 1.5;
        vector-effect: non-scaling-stroke;
      }
      .insert {
        cursor: copy;
      }
      .grid.fine {
        stroke: rgba(60, 60, 80, 0.13);
      }
      .bar {
        display: flex;
        align-items: center;
        gap: var(--mx-gap);
        --mx-tap: 30px;
      }
      .bar mx-toggle {
        flex: 1;
      }
      .bar mx-icon-button[disabled] {
        opacity: 0.35;
        pointer-events: none;
      }
      .tools {
        display: flex;
        align-items: flex-end;
        gap: 4px;
        min-height: 46px;
      }
      .tools mx-range {
        flex: 1;
      }
      .tools .hint {
        flex: 1;
        padding: 6px;
        font-size: 12px;
        color: var(--mx-text);
      }
      /* The app's button look: sky on slate, inverted while pressed. */
      .tools button {
        padding: 7px 10px;
        margin: 0 4px 4px 0;
        font: inherit;
        font-size: 13px;
        border: none;
        background: var(--mx-slate);
        color: var(--mx-sky);
        cursor: pointer;
      }
      .tools button:active {
        background: var(--mx-sky);
        color: var(--mx-slate);
      }
      .tools button:disabled {
        opacity: 0.4;
      }
    `,
  ];

  // ----- editing ------------------------------------------------------------------

  /** The points with point `index` replaced by `point`. */
  #with(index: number, point: EditablePoint): EditablePoint[] {
    return this.points.map((p, i) => (i === index ? point : p));
  }

  /** The SVG drawing of the editing area (always there once rendered). */
  get #svg(): SVGSVGElement | null {
    return this.renderRoot.querySelector("svg");
  }

  /**
   * The part of the editing area in view, in tip units: its left and top
   * edges and its size across (the SVG's viewBox; it's square).
   */
  get #shown(): { x: number; y: number; size: number } {
    const size = (2 * VIEW) / this.view.scale;
    return { x: this.view.x - size / 2, y: this.view.y - size / 2, size };
  }

  /** Tip units under a pointer, snapped and kept inside the editing area. */
  #unitsAt(e: PointerEvent): { x: number; y: number } {
    const box = this.#svg?.getBoundingClientRect();
    if (!box || box.width === 0) return { x: 0, y: 0 };
    // Snapping to the grid counts steps from the box's edge (−0.5), so an
    // odd count still has the edges on it; otherwise steps from 0, finer
    // the closer the zoom (SNAPS).
    const fine = SNAPS.find((s) => s <= SNAP / this.view.scale) ?? (SNAPS.at(-1) as number);
    const step = this.snap ? 1 / this.#divisions : fine;
    const origin = this.snap ? -0.5 : 0;
    const shown = this.#shown;
    const at = (from: number, offset: number, size: number) => {
      const u = from + (offset / size) * shown.size;
      // Rounded off after snapping: 3/16 should be 0.1875, not 0.18750000000000003.
      const snapped = Number((origin + Math.round((u - origin) / step) * step).toFixed(4));
      return Math.min(VIEW, Math.max(-VIEW, snapped));
    };
    return {
      x: at(shown.x, e.clientX - box.left, box.width),
      y: at(shown.y, e.clientY - box.top, box.height),
    };
  }

  // ----- pointers ----------------------------------------------------------------
  // Handles, + and × take their own pointers; the area around them hears
  // every pointer first (`#landed`, in the capture phase), to follow the
  // fingers: when a second one lands, the gesture navigates and nothing
  // inside hears it.

  /** Any pointer landing on the editing area, before what it landed on. */
  #landed = (e: PointerEvent) => {
    // A press still waiting is stale (its pointer lifted somewhere unheard).
    // Whatever this one lands on sets its own, below.
    this.#press = null;
    if (e.pointerType !== "touch") {
      // The Pencil (or a mouse) is editing: fingers already down are a
      // resting hand, and their lifting must not read as an undo tap.
      this.#gesture.spoil();
      return;
    }
    // While the Pencil (or a mouse) moves a point, a touch is the hand
    // resting on the screen: it does nothing at all.
    if (this.#drag && !this.#drag.touch) {
      e.stopPropagation();
      return;
    }
    this.#gesture.down(e);
    if (this.#gesture.count === 1) this.#viewBefore = this.view;
    // Every finger is the SVG's from here (so a pinch can wander out of the
    // area and back).
    this.#svg?.setPointerCapture(e.pointerId);
    if (!this.#gesture.navigating) return; // one finger: it edits, below
    // A second finger: a pinch, a pan or a tap, not an edit. It goes no
    // further, and what the first finger began is taken back, unrecorded.
    e.stopPropagation();
    this.#takeBack();
  };

  /**
   * Take back the drag under way, unrecorded: the outline (and the live
   * preview) as it was, and the selection too. For a drag that turned out
   * to be the start of a gesture, or whose touch the system took away.
   */
  #takeBack() {
    const drag = this.#drag;
    if (!drag) return;
    this.#drag = null;
    this.points = this.#before ?? this.points;
    this.#before = null;
    this.selected = drag.selectedBefore;
    emit(this, "tip-input", { points: this.points });
  }

  #grab(e: PointerEvent, index: number) {
    if (!e.isPrimary || this.#drag) return;
    e.stopPropagation();
    const selectedBefore = this.selected;
    this.selected = index;
    this.#begin();
    this.#drag = {
      index,
      pointerId: e.pointerId,
      touch: e.pointerType === "touch",
      selectedBefore,
    };
    this.#svg?.setPointerCapture(e.pointerId);
  }

  /** A press on +, × or empty space: `act` when it lifts (see `#press`). */
  #pressed(e: PointerEvent, act: () => void) {
    e.stopPropagation(); // + and × aren't empty space (whose press deselects)
    if (this.#drag) return;
    this.#press = { pointerId: e.pointerId, x: e.clientX, y: e.clientY, act };
    // Its lift comes here wherever it happens, so it's never left waiting
    // (and then done by some later, unrelated lift).
    this.#svg?.setPointerCapture(e.pointerId);
  }

  #move(e: PointerEvent) {
    if (e.pointerType === "touch") {
      const pinch = this.#gesture.move(e);
      if (pinch) {
        if (pinch.fresh || !this.#pinchFrom) {
          const under = this.#unitsUnder(pinch.start);
          this.#pinchFrom = under && { scale: this.view.scale, ...under };
        }
        const from = this.#pinchFrom;
        if (from) this.#place(from.u, from.v, pinch.to, from.scale * pinch.scale);
      }
      if (this.#gesture.navigating) return;
    }
    const drag = this.#drag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    const old = this.points[drag.index];
    if (!old) return;
    const { x, y } = this.#unitsAt(e);
    if (x === old.x && y === old.y) return;
    this.points = this.#with(drag.index, { ...old, x, y });
    emit(this, "tip-input", { points: this.points });
  }

  /** A pointer lifted (`pointerup`) or was taken away (`pointercancel`). */
  #lift(e: PointerEvent) {
    if (e.pointerType === "touch") {
      const navigating = this.#gesture.navigating;
      const tap = this.#gesture.up(e);
      if (this.#gesture.count === 0) this.#pinchFrom = null; // the pinch is over
      if (tap) {
        // The fingers wobbled a little (within a tap's limits), moving the
        // view: put it back, then undo or redo.
        if (this.#viewBefore) this.view = this.#viewBefore;
        if (tap === "undo") this.undo();
        else this.redo();
      }
      if (navigating) return;
    }
    const press = this.#press;
    if (press?.pointerId === e.pointerId) {
      this.#press = null;
      // As far as a finger may stray in a tap: a fingertip isn't precise.
      const near = Math.hypot(e.clientX - press.x, e.clientY - press.y) < TAP_MAX_MOVE;
      if (e.type === "pointerup" && near) press.act();
    }
    // A touch the system took away (iPad palm rejection as the Pencil
    // lands, say) wasn't a deliberate drag: take it back, as the canvas
    // abandons such a stroke.
    if (e.type === "pointercancel" && this.#drag?.pointerId === e.pointerId) this.#takeBack();
    else this.#drop(e);
  }

  #drop(e: PointerEvent) {
    if (!this.#drag || e.pointerId !== this.#drag.pointerId) return;
    this.#drag = null;
    this.#commit();
  }

  // ----- zoom -------------------------------------------------------------------

  /** The tip units (unsnapped) under screen point `p` (client px), if the area is showing. */
  #unitsUnder(p: Point): { u: number; v: number } | null {
    const box = this.#svg?.getBoundingClientRect();
    if (!box || box.width === 0) return null;
    const shown = this.#shown;
    return {
      u: shown.x + ((p.x - box.left) / box.width) * shown.size,
      v: shown.y + ((p.y - box.top) / box.height) * shown.size,
    };
  }

  /**
   * Show the area `scale` times closer, with tip units (`u`, `v`) under
   * screen point `to` (as near as the area's edges allow).
   */
  #place(u: number, v: number, to: Point, scale: number) {
    const box = this.#svg?.getBoundingClientRect();
    if (!box || box.width === 0) return;
    const zoom = Math.min(ZOOM_MAX, Math.max(1, scale));
    const size = (2 * VIEW) / zoom;
    const left = u - ((to.x - box.left) / box.width) * size;
    const top = v - ((to.y - box.top) / box.height) * size;
    this.#setView(zoom, left + size / 2, top + size / 2);
  }

  /**
   * Zoom `factor` times closer, moving the tip units under screen point
   * `from` to `to`: a wheel zoom (`from` = `to`, the pointer), a wheel pan
   * (`factor` 1), the buttons.
   */
  #zoomAt(from: Point, to: Point, factor: number) {
    const under = this.#unitsUnder(from);
    if (under) this.#place(under.u, under.v, to, this.view.scale * factor);
  }

  /** Show `scale` × closer around (`x`, `y`), kept within the editing area. */
  #setView(scale: number, x: number, y: number) {
    const half = VIEW / scale; // half the shown part, in tip units
    const keep = (c: number) => Math.min(VIEW - half, Math.max(-VIEW + half, c));
    const view = { scale, x: keep(x), y: keep(y) };
    const old = this.view;
    if (view.scale !== old.scale || view.x !== old.x || view.y !== old.y) this.view = view;
  }

  /** The − / + buttons: halve or double the zoom, about the middle. */
  #zoomBy(factor: number) {
    const box = this.#svg?.getBoundingClientRect();
    if (!box) return;
    const middle = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    this.#zoomAt(middle, middle, factor);
  }

  /**
   * The wheel: with Ctrl or ⌘ (also what a trackpad pinch sends), zoom at
   * the pointer; without, pan while zoomed in, and otherwise leave it to
   * the page (it scrolls past the editor).
   */
  #wheel = (e: WheelEvent) => {
    // Lines (some mice) to pixels, roughly; pages don't come from wheels.
    const px = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1;
    const at = { x: e.clientX, y: e.clientY };
    if (e.ctrlKey || e.metaKey) {
      this.#zoomAt(at, at, Math.exp(-e.deltaY * px * WHEEL_ZOOM));
    } else if (this.view.scale > 1) {
      this.#zoomAt(at, { x: at.x - e.deltaX * px, y: at.y - e.deltaY * px }, 1);
    } else {
      return;
    }
    e.preventDefault();
  };

  /** Insert a point in the middle of the edge after point `index`. */
  #insert(index: number) {
    const a = this.points[index];
    const b = this.points[(index + 1) % this.points.length];
    if (!a || !b || this.points.length >= MAX_POINTS) return;
    const mid = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
    const points = [...this.points];
    points.splice(index + 1, 0, mid);
    this.#begin();
    this.points = points;
    this.selected = index + 1;
    this.#commit();
  }

  #remove() {
    if (this.selected < 0 || this.points.length <= 1) return;
    this.#begin();
    this.points = this.points.filter((_, i) => i !== this.selected);
    this.selected = -1;
    this.#commit();
  }

  #radius(e: CustomEvent<{ value: number }>, done: boolean) {
    e.stopPropagation();
    const p = this.points[this.selected];
    if (!p) return;
    this.#begin();
    if (p.radius !== e.detail.value) {
      this.points = this.#with(this.selected, { ...p, radius: e.detail.value });
    }
    if (done) this.#commit();
    else emit(this, "tip-input", { points: this.points });
  }

  /** The grid density in use: `grid`, kept to whole numbers in its limits. */
  get #divisions(): number {
    const g = Math.round(this.grid);
    return Number.isFinite(g) ? Math.min(GRID_MAX, Math.max(GRID_MIN, g)) : 16;
  }

  #setGrid = (e: CustomEvent<{ value: number }>) => {
    e.stopPropagation(); // the editor's own setting, not the host's range
    this.grid = Math.round(e.detail.value);
  };

  // ----- rendering -------------------------------------------------------------------

  /** `shape`'s path, and the `shape` it's for (#shapePath). */
  #shapeCache: { shape: ArrayLike<number> | null; path: string } = { shape: null, path: "" };

  /**
   * `shape` as an SVG path: a polygon through its points (none: nothing
   * filled). Kept until `shape` is replaced: a pinch renders on every move,
   * and a tip of many rounded corners is thousands of points.
   */
  #shapePath(): string {
    const s = this.shape;
    if (this.#shapeCache.shape !== s) {
      const parts: string[] = [];
      for (let i = 0; i + 1 < s.length; i += 2) {
        parts.push(`${i === 0 ? "M" : "L"}${s[i]} ${s[i + 1]}`);
      }
      this.#shapeCache = { shape: s, path: parts.length > 0 ? `${parts.join("")}Z` : "" };
    }
    return this.#shapeCache.path;
  }

  override render() {
    const pts = this.points;
    const n = pts.length;
    // The outline: a closed shape from 3 points, a line for 2 (a single
    // point is all corner: its radius circle shows it).
    const outline =
      n >= 2 ? `M ${pts.map((p) => `${p.x} ${p.y}`).join(" L ")}${n >= 3 ? " Z" : ""}` : "";
    // Insert markers: the middle of every edge (2 points: just the one).
    const edges = n >= 3 ? n : n === 2 ? 1 : 0;
    // Snap off: lines every quarter. Snap on: the snap grid, faintly, with
    // the quarter lines that fall on it drawn stronger (a grid of 3 has
    // none: only its own lines show, so none mislead).
    const d = this.#divisions;
    const onGrid = (g: number) => Math.abs((g + 0.5) * d - Math.round((g + 0.5) * d)) < 1e-6;
    const gridLines = this.snap ? QUARTERS.filter(onGrid) : QUARTERS;
    const fineLines: number[] = [];
    if (this.snap) {
      // Every grid line within the editing area: −0.5 + k/d for each whole
      // k that lands between −VIEW and VIEW (minus the stronger ones).
      const first = Math.ceil((0.5 - VIEW) * d - 1e-6);
      const last = Math.floor((0.5 + VIEW) * d + 1e-6);
      for (let k = first; k <= last; k++) {
        const g = -0.5 + k / d;
        if (!gridLines.some((q) => Math.abs(q - g) < 1e-6)) fineLines.push(g);
      }
    }
    const sel = pts[this.selected];
    const shown = this.#shown;
    // Handles, markers and the × keep their size on screen at any zoom:
    // their sizes below are for the whole area, times `k` (zoomed in, they
    // shrink in tip units, so points close together come apart).
    const k = 1 / this.view.scale;
    return html`
      <div class="area" @pointerdown=${{ handleEvent: this.#landed, capture: true }}>
      <svg
        viewBox="${shown.x} ${shown.y} ${shown.size} ${shown.size}"
        @pointermove=${this.#move}
        @pointerup=${this.#lift}
        @pointercancel=${this.#lift}
        @lostpointercapture=${this.#drop}
        @wheel=${{ handleEvent: this.#wheel, passive: false }}
        @touchend=${noTapZoom}
        @pointerdown=${(e: PointerEvent) =>
          // A tap on empty space deselects (when it lifts: see #press).
          this.#pressed(e, () => {
            this.selected = -1;
          })}
      >
        <path class="shape" d=${this.#shapePath()}></path>
        ${fineLines.map(
          (g) =>
            svg`<line class="grid fine" x1=${g} y1=${-VIEW} x2=${g} y2=${VIEW}></line><line class="grid fine" x1=${-VIEW} y1=${g} x2=${VIEW} y2=${g}></line>`,
        )}
        ${gridLines.map(
          (g) =>
            svg`<line class="grid" x1=${g} y1=${-VIEW} x2=${g} y2=${VIEW}></line><line class="grid" x1=${-VIEW} y1=${g} x2=${VIEW} y2=${g}></line>`,
        )}
        <rect class="box" x="-0.5" y="-0.5" width="1" height="1"></rect>
        ${outline ? svg`<path class="outline" d=${outline}></path>` : nothing}
        ${
          sel?.radius
            ? svg`<circle class="corner" cx=${sel.x} cy=${sel.y} r=${sel.radius}></circle>`
            : nothing
        }
        ${
          n < MAX_POINTS
            ? Array.from({ length: edges }, (_, i) => {
                const a = pts[i] as EditablePoint;
                const b = pts[(i + 1) % n] as EditablePoint;
                const [mx, my] = [(a.x + b.x) / 2, (a.y + b.y) / 2];
                const c = 0.018 * k; // the cross's half-length
                return svg`<g class="insert" @pointerdown=${(e: PointerEvent) =>
                  this.#pressed(e, () => this.#insert(i))}>
                  <circle cx=${mx} cy=${my} r=${0.03 * k}></circle>
                  <path d="M ${mx - c} ${my} H ${mx + c} M ${mx} ${my - c} V ${my + c}"></path>
                </g>`;
              })
            : nothing
        }
        ${pts.map(
          (p, i) => svg`
            <circle class="handle ${i === this.selected ? "selected" : ""}" cx=${p.x} cy=${p.y} r=${0.035 * k}></circle>
            <circle class="hit" cx=${p.x} cy=${p.y} r=${0.08 * k}
              @pointerdown=${(e: PointerEvent) => this.#grab(e, i)}></circle>`,
        )}
        ${
          // The selected point's ×: up and right of it, flipped inward near
          // the edges of what's shown so it stays in view. A tip keeps one point.
          sel && n > 1
            ? (
                () => {
                  const dx = sel.x > shown.x + shown.size - 0.2 * k ? -0.11 * k : 0.11 * k;
                  const dy = sel.y < shown.y + 0.2 * k ? 0.11 * k : -0.11 * k;
                  const [cx, cy, r] = [sel.x + dx, sel.y + dy, 0.045 * k];
                  return svg`<g class="remove" role="button" aria-label="delete point"
                  @pointerdown=${(e: PointerEvent) => this.#pressed(e, () => this.#remove())}>
                  <rect x=${cx - r} y=${cy - r} width=${2 * r} height=${2 * r}></rect>
                  <path d="M ${cx - r / 2} ${cy - r / 2} L ${cx + r / 2} ${cy + r / 2} M ${cx + r / 2} ${cy - r / 2} L ${cx - r / 2} ${cy + r / 2}"></path>
                </g>`;
                }
              )()
            : nothing
        }
      </svg>
      </div>
      <div class="bar">
        <mx-icon-button
          quiet
          icon="undo"
          label="undo"
          ?disabled=${this.history.undo.length === 0}
          @click=${() => this.undo()}
        ></mx-icon-button>
        <mx-icon-button
          quiet
          icon="redo"
          label="redo"
          ?disabled=${this.history.redo.length === 0}
          @click=${() => this.redo()}
        ></mx-icon-button>
        <mx-toggle
          label="snap to grid"
          .on=${this.snap}
          @switch=${(e: CustomEvent<{ on: boolean }>) => {
            e.stopPropagation();
            this.snap = e.detail.on;
          }}
        ></mx-toggle>
        <mx-icon-button
          quiet
          icon="minus"
          label="zoom out"
          ?disabled=${this.view.scale <= 1}
          @click=${() => this.#zoomBy(0.5)}
        ></mx-icon-button>
        <mx-icon-button
          quiet
          icon="add"
          label="zoom in"
          ?disabled=${this.view.scale >= ZOOM_MAX}
          @click=${() => this.#zoomBy(2)}
        ></mx-icon-button>
      </div>
      ${
        this.snap
          ? html`<mx-range
              class="grid-density"
              label="grid divisions"
              min=${GRID_MIN}
              max=${GRID_MAX}
              step="1"
              log
              .value=${d}
              @range-input=${this.#setGrid}
              @range-change=${this.#setGrid}
            ></mx-range>`
          : nothing
      }
      <div class="tools">
        ${
          sel
            ? html`<mx-range
                label="corner radius"
                min="0"
                max="0.5"
                step="0.005"
                digits="3"
                .value=${sel.radius ?? 0}
                @range-input=${(e: CustomEvent<{ value: number }>) => this.#radius(e, false)}
                @range-change=${(e: CustomEvent<{ value: number }>) => this.#radius(e, true)}
              ></mx-range>
              <button ?disabled=${n <= 1} @click=${() => this.#remove()}>delete point</button>`
            : html`<span class="hint">drag points to shape the tip; tap + to add one; tap a point for its corner.</span>`
        }
      </div>
    `;
  }
}

customElements.get("mx-tip-editor") ?? customElements.define("mx-tip-editor", TipEditor);
