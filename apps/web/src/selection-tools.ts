/**
 * The select tool's drags, and the overlay that shows what the selection
 * and transform tools are doing: the shape being dragged out, and a
 * transform's box with its handles. (The selection itself, its marching
 * ants and the dimming around it, is the renderer's: it's drawn with the
 * drawing.)
 *
 * The overlay is a plain 2D canvas over the drawing, letting presses
 * through (`pointer-events: none`), redrawn each frame while there's
 * something on it.
 */
import type { PixelRect, Point } from "@minxel/core";
import type { Drag, Handle } from "./transform-session";

/** The shapes the select tool drags out. */
export type SelectShape = "rect" | "lasso";

/** What a select drag ended as: a tap (nothing), or a shape. */
export type SelectResult =
  { kind: "tap" } | { kind: "rect"; from: Point; to: Point } | { kind: "polygon"; points: Point[] };

/** How far (CSS pixels) a press may wander and still be a tap. */
const TAP_REACH = 4;

/**
 * A select drag: a rectangle from corner to corner (on pixel edges), or a
 * lasso, the pointer's path. `finish` gets what it was when the pointer
 * lifts (not when it's taken away: a cancelled drag selects nothing).
 */
export class SelectDrag implements Drag {
  readonly shape: SelectShape;
  readonly #start: Point;
  #end: Point;
  /** The lasso's path so far (a rectangle keeps only its corners). */
  readonly #points: Point[];
  readonly #docPerCss: number;
  readonly #finish: (result: SelectResult) => void;
  /** The farthest the pointer has been from where it landed (CSS pixels). */
  #wandered = 0;

  constructor(
    shape: SelectShape,
    start: Point,
    docPerCss: number,
    finish: (result: SelectResult) => void,
  ) {
    this.shape = shape;
    this.#start = start;
    this.#end = start;
    this.#points = [start];
    this.#docPerCss = docPerCss;
    this.#finish = finish;
  }

  move(p: Point): void {
    this.#end = p;
    const away = Math.hypot(p.x - this.#start.x, p.y - this.#start.y) / this.#docPerCss;
    this.#wandered = Math.max(this.#wandered, away);
    if (this.shape !== "lasso") return;
    // A point per CSS pixel moved is plenty for a hand-drawn path.
    const last = this.#points.at(-1) ?? this.#start;
    if (Math.hypot(p.x - last.x, p.y - last.y) >= this.#docPerCss) this.#points.push(p);
  }

  end(cancel: boolean): void {
    if (cancel) return;
    if (this.#wandered < TAP_REACH) {
      this.#finish({ kind: "tap" });
    } else if (this.shape === "rect") {
      this.#finish({ kind: "rect", from: this.#start, to: this.#end });
    } else {
      this.#finish({ kind: "polygon", points: [...this.#points, this.#end] });
    }
  }

  /** The outline to show while dragging, document pixels: a rectangle's
   *  corners on the pixel edges it will select to, or the lasso's path. */
  outline(): Point[] {
    if (this.shape === "lasso") return [...this.#points, this.#end];
    const r = rectBetween(this.#start, this.#end);
    return [
      { x: r.x, y: r.y },
      { x: r.x + r.width, y: r.y },
      { x: r.x + r.width, y: r.y + r.height },
      { x: r.x, y: r.y + r.height },
    ];
  }
}

/** The pixel-edge rectangle between two corners, as the engine rounds
 *  them (`selectRect`). */
export function rectBetween(a: Point, b: Point): PixelRect {
  const [x0, x1] = [Math.round(a.x), Math.round(b.x)].sort((m, n) => m - n) as [number, number];
  const [y0, y1] = [Math.round(a.y), Math.round(b.y)].sort((m, n) => m - n) as [number, number];
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** What the overlay shows, in document pixels. */
export interface OverlayScene {
  /** A transform's box: its corners in order, and its handles. */
  box?: { corners: readonly Point[]; handles: readonly { handle: Handle; at: Point }[] };
  /** A select drag's shape, closed (a lasso is closed back to its start,
   *  as the selection will be). */
  outline?: readonly Point[];
}

/** Handle squares' size, CSS pixels. */
const HANDLE_SIZE = 9;
/** The turning knob's radius, CSS pixels. */
const KNOB_RADIUS = 6;
const DARK = "rgba(20, 20, 24, 0.9)";
const LIGHT = "rgba(255, 255, 255, 0.95)";

/** The canvas over the drawing (see the module docs). */
export class Overlay {
  readonly #canvas: HTMLCanvasElement;
  readonly #ctx: CanvasRenderingContext2D;
  /** Whether anything is drawn now (so an empty scene clears once). */
  #showing = false;

  constructor(canvas: HTMLCanvasElement) {
    this.#canvas = canvas;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("no 2D canvas for the overlay");
    this.#ctx = ctx;
  }

  /**
   * Draw `scene` (nothing: clear), placed by `toScreen` (document pixels to
   * CSS pixels from the canvas's top left: the renderer's viewport).
   */
  draw(scene: OverlayScene, toScreen: (p: Point) => Point): void {
    const empty = !scene.box && !scene.outline;
    if (empty && !this.#showing) return;
    this.#showing = !empty;
    const canvas = this.#canvas;
    const ctx = this.#ctx;
    // The canvas's buffer in device pixels, matching its size on the page.
    const dpr = window.devicePixelRatio || 1;
    const width = Math.round(canvas.clientWidth * dpr);
    const height = Math.round(canvas.clientHeight * dpr);
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, width, height);
    if (empty) return;
    // Draw in CSS pixels from here on.
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.lineJoin = "round";
    if (scene.outline) this.#outline(scene.outline.map(toScreen));
    if (scene.box) this.#box(scene.box, toScreen);
  }

  /** A shape being dragged out: dashes, dark and light, so it shows on
   *  any color. */
  #outline(points: readonly Point[]) {
    const ctx = this.#ctx;
    path(ctx, points, true);
    ctx.setLineDash([]);
    ctx.strokeStyle = DARK;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.setLineDash([4, 4]);
    ctx.strokeStyle = LIGHT;
    ctx.stroke();
    ctx.setLineDash([]);
  }

  /** A transform's box: a light line edged in dark, square handles at
   *  corners and edges, and the knob on a stalk above the top. */
  #box(box: NonNullable<OverlayScene["box"]>, toScreen: (p: Point) => Point) {
    const ctx = this.#ctx;
    const corners = box.corners.map(toScreen);
    const handles = box.handles.map((h) => ({ handle: h.handle, at: toScreen(h.at) }));
    const knob = handles.find((h) => h.handle === "rotate")?.at;
    const top = handles.find((h) => h.handle === "n")?.at;
    // The outline (and the knob's stalk), edged: dark under light.
    path(ctx, corners, true);
    if (knob && top) {
      ctx.moveTo(top.x, top.y);
      ctx.lineTo(knob.x, knob.y);
    }
    ctx.strokeStyle = DARK;
    ctx.lineWidth = 3;
    ctx.stroke();
    ctx.strokeStyle = LIGHT;
    ctx.lineWidth = 1;
    ctx.stroke();
    // The handles.
    ctx.lineWidth = 1.5;
    for (const { handle, at } of handles) {
      ctx.beginPath();
      if (handle === "rotate") {
        ctx.arc(at.x, at.y, KNOB_RADIUS, 0, 2 * Math.PI);
      } else {
        const half = HANDLE_SIZE / 2;
        ctx.rect(at.x - half, at.y - half, HANDLE_SIZE, HANDLE_SIZE);
      }
      ctx.fillStyle = LIGHT;
      ctx.fill();
      ctx.strokeStyle = DARK;
      ctx.stroke();
    }
  }
}

/** Start a path through `points` (closed back to the first if `closed`). */
function path(ctx: CanvasRenderingContext2D, points: readonly Point[], closed: boolean) {
  ctx.beginPath();
  for (const [i, p] of points.entries()) {
    if (i === 0) ctx.moveTo(p.x, p.y);
    else ctx.lineTo(p.x, p.y);
  }
  if (closed) ctx.closePath();
}
