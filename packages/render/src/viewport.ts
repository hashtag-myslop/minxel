/**
 * Viewport: where the document sits on screen (zoom, rotation, position).
 *
 * The mapping from document pixels to screen pixels is
 *
 *     screen = scale · rotate(rotation) · doc + (x, y)
 *
 * a *similarity transform*: it can zoom, rotate and move, but never stretches
 * or skews. "Screen" here means CSS pixels relative to the canvas element's
 * top-left corner, the same units pointer events use, so input needs no
 * device-pixel-ratio fiddling.
 *
 * Every navigation (pan, zoom at a point, rotate, a two-finger pinch) is
 * itself a similarity transform applied in screen space *on top of* the
 * current one. So they all go through one method, `#apply`, with the math
 * written once.
 *
 * Pure math, no DOM or WebGL, so it's unit-tested directly.
 */

export interface Point {
  readonly x: number;
  readonly y: number;
}

/** A complete view: everything needed to restore or animate to it. */
export interface ViewState {
  readonly scale: number;
  readonly rotation: number;
  readonly x: number;
  readonly y: number;
}

/** Zoom limits: from 1/32 (tiny overview) to 64× (each pixel a big block). */
export const MIN_SCALE = 1 / 32;
export const MAX_SCALE = 64;

export class Viewport {
  /** Screen pixels per document pixel. */
  scale = 1;
  /** Radians, clockwise on screen (screen y points down). */
  rotation = 0;
  /** Where the document's top-left corner lands on screen. */
  x = 0;
  y = 0;
  /**
   * Bumped on every change, so a renderer can tell "has the view moved since
   * I last drew?" by comparing one number.
   */
  version = 0;

  /** The current view as a plain value (a snapshot; later changes don't affect it). */
  get state(): ViewState {
    return { scale: this.scale, rotation: this.rotation, x: this.x, y: this.y };
  }

  /** Jump straight to a view. */
  setState(state: ViewState): void {
    this.scale = state.scale;
    this.rotation = state.rotation;
    this.x = state.x;
    this.y = state.y;
    this.version++;
  }

  /** Document pixel → screen point. */
  toScreen(p: Point): Point {
    const c = Math.cos(this.rotation) * this.scale;
    const s = Math.sin(this.rotation) * this.scale;
    return { x: c * p.x - s * p.y + this.x, y: s * p.x + c * p.y + this.y };
  }

  /** Screen point → document pixel (fractional; floor it to get a pixel index). */
  toDoc(p: Point): Point {
    // Undo each step in reverse: remove the offset, un-rotate, un-scale.
    const dx = p.x - this.x;
    const dy = p.y - this.y;
    const c = Math.cos(-this.rotation) / this.scale;
    const s = Math.sin(-this.rotation) / this.scale;
    return { x: c * dx - s * dy, y: s * dx + c * dy };
  }

  /** Move the view by a screen-space offset. */
  panBy(dx: number, dy: number): void {
    this.#apply(1, 0, dx, dy);
  }

  /** Zoom by `factor`, keeping the document point under `center` in place. */
  zoomAt(center: Point, factor: number): void {
    const k = this.#clampFactor(factor);
    // To keep `center` fixed: center = k·center + u, so u = center − k·center.
    this.#apply(k, 0, center.x - k * center.x, center.y - k * center.y);
  }

  /** Rotate by `angle` radians around a screen point. */
  rotateAt(center: Point, angle: number): void {
    const c = Math.cos(angle);
    const s = Math.sin(angle);
    // Same idea as zoomAt: u = center − R·center.
    this.#apply(
      1,
      angle,
      center.x - (c * center.x - s * center.y),
      center.y - (s * center.x + c * center.y),
    );
  }

  /**
   * Two-finger gesture. The fingers moved from `a0`, `b0` to `a1`, `b1`. Pan,
   * zoom and rotate so the document points that were under the fingers stay
   * under them. This is the "pinned to your fingers" feel of map and photo
   * apps.
   */
  pinch(a0: Point, b0: Point, a1: Point, b1: Point): void {
    const v0x = b0.x - a0.x;
    const v0y = b0.y - a0.y;
    const v1x = b1.x - a1.x;
    const v1y = b1.y - a1.y;
    const len0 = Math.hypot(v0x, v0y);
    if (len0 < 1e-6) {
      // Fingers on top of each other: no usable angle or distance. Just pan.
      this.panBy(a1.x - a0.x, a1.y - a0.y);
      return;
    }
    const k = this.#clampFactor(Math.hypot(v1x, v1y) / len0);
    const angle = Math.atan2(v1y, v1x) - Math.atan2(v0y, v0x);
    // The transform must take a0 to a1: a1 = k·R·a0 + u, so u = a1 − k·R·a0.
    const c = Math.cos(angle) * k;
    const s = Math.sin(angle) * k;
    this.#apply(k, angle, a1.x - (c * a0.x - s * a0.y), a1.y - (s * a0.x + c * a0.y));
  }

  /**
   * The doc → clip-space matrix WebGL needs, for a view `viewW`×`viewH` CSS
   * pixels in size. Clip space runs from −1 to 1 on both axes with y pointing
   * up, so this is the screen mapping followed by that conversion.
   *
   * WebGL wants 3×3 matrices column by column ("column-major"): the first
   * three numbers are the first column, and so on.
   */
  clipMatrix(viewW: number, viewH: number): Float32Array {
    const c = Math.cos(this.rotation) * this.scale;
    const s = Math.sin(this.rotation) * this.scale;
    const sx = 2 / viewW;
    const sy = -2 / viewH; // flip: screen y goes down, clip y goes up
    // biome-ignore format: keep the matrix laid out as three columns
    return new Float32Array([
      sx * c,  sy * s,  0, // column 0: what doc x contributes
      sx * -s, sy * c,  0, // column 1: what doc y contributes
      sx * this.x - 1, sy * this.y + 1, 1, // column 2: the offset
    ]);
  }

  /**
   * Compose a screen-space similarity transform on top of the current view:
   * screen' = k · rotate(angle) · screen + (ux, uy).
   */
  #apply(k: number, angle: number, ux: number, uy: number): void {
    const c = Math.cos(angle) * k;
    const s = Math.sin(angle) * k;
    // The new offset is the old offset carried through the new transform.
    const x = c * this.x - s * this.y + ux;
    const y = s * this.x + c * this.y + uy;
    this.x = x;
    this.y = y;
    this.scale *= k;
    this.rotation = normalizeAngle(this.rotation + angle);
    this.version++;
  }

  /** Shrink a zoom factor so the resulting scale stays within the limits. */
  #clampFactor(factor: number): number {
    return clamp(this.scale * factor, MIN_SCALE, MAX_SCALE) / this.scale;
  }
}

/** Width and height, in pixels. */
export interface Size {
  readonly width: number;
  readonly height: number;
}

export interface FitOptions {
  /**
   * How much of the view the document may fill, along its tighter dimension.
   * The default 0.9 leaves a 5% border on each side. (0.8 was tried and felt
   * too roomy; the cramped feeling came from forced centering, not the margin.)
   */
  margin?: number;
  /**
   * Should be a quarter turn (0, ±π/2, π). Fitting keeps the drawing at the
   * nearest right angle to how the user had turned it, rather than forcing it
   * upright: someone who locks their device orientation and turns the drawing
   * sideways wants it to stay sideways.
   */
  rotation?: number;
  /**
   * Screen point to center the document on, e.g. where a pinch gesture
   * ended. It moves only as far as needed to keep the whole document on
   * screen. Default: the center of the view.
   */
  focus?: Point;
  /**
   * Round the zoom down to a whole-number level (see `wholeZoomBelow`) when
   * one is within `WHOLE_ZOOM_TOLERANCE`, so pixels come out even.
   */
  wholeZoom?: boolean;
}

/** How far below the fitted zoom a whole-number zoom may be and still be preferred: 15%. */
export const WHOLE_ZOOM_TOLERANCE = 0.15;

/** Distance kept between a fitted document and the view's edges, in CSS px. */
const FIT_EDGE_PADDING = 8;

/** The "fit" view: the whole document on screen, as large as `margin` allows. */
export function fitState(doc: Size, view: Size, options: FitOptions = {}): ViewState {
  const { margin = 0.9, rotation = 0, wholeZoom = false } = options;
  const focus = options.focus ?? { x: view.width / 2, y: view.height / 2 };
  const [w, h] = onScreenSize(doc, rotation);
  let scale = clamp(fitScale(doc, view, { margin, rotation }), MIN_SCALE, MAX_SCALE);
  if (wholeZoom) {
    const whole = wholeZoomBelow(scale);
    if (whole >= scale * (1 - WHOLE_ZOOM_TOLERANCE)) scale = whole;
  }

  // Where the document's center goes: the focus point, clamped so the whole
  // document stays inside the view (with a little padding). If it's too big
  // to move at all along an axis, it's centered along that axis.
  const half = { x: (w * scale) / 2 + FIT_EDGE_PADDING, y: (h * scale) / 2 + FIT_EDGE_PADDING };
  const center = {
    x: clampOrMiddle(focus.x, half.x, view.width - half.x),
    y: clampOrMiddle(focus.y, half.y, view.height - half.y),
  };
  // Find where the document's center lands with no offset, then shift by the
  // difference.
  const placed = applyView(
    { scale, rotation, x: 0, y: 0 },
    { x: doc.width / 2, y: doc.height / 2 },
  );
  return { scale, rotation, x: center.x - placed.x, y: center.y - placed.y };
}

/**
 * The zoom at which the document fills `margin` of the view, ignoring the
 * MIN_SCALE/MAX_SCALE limits. Callers that need a usable zoom clamp it;
 * callers asking "would it fit even at max zoom?" compare it to MAX_SCALE.
 *
 * Note the default margin here is 1 (edge to edge), unlike `fitState`'s 0.9.
 */
export function fitScale(
  doc: Size,
  view: Size,
  options: Pick<FitOptions, "margin" | "rotation"> = {},
): number {
  const { margin = 1, rotation = 0 } = options;
  const [w, h] = onScreenSize(doc, rotation);
  return Math.min(view.width / w, view.height / h) * margin;
}

/**
 * A gesture counts as a deliberate zoom-out, and may snap to fit, only if it
 * ends at least this much more zoomed out than it began (0.15 = 15%). Pans
 * and twists wobble the scale a little; decisive pinches clear this easily.
 */
export const SNAP_MIN_ZOOM_OUT = 0.15;

/**
 * Whether a zoom gesture that just ended at `scale` should snap to fit:
 * - if `startScale` (the zoom when the gesture began) is given, the gesture
 *   must have zoomed out by at least `SNAP_MIN_ZOOM_OUT`;
 * - the whole document must fit on screen at `scale` (edge to edge, at
 *   quarter turn `rotation`);
 * - never for documents so small they'd fit even at MAX_SCALE: snapping
 *   would trap the view at "fit" forever.
 *
 * Pure, so the snap rules can be unit-tested without a GPU.
 */
export function shouldSnapToFit(
  scale: number,
  doc: Size,
  view: Size,
  options: { rotation?: number; startScale?: number } = {},
): boolean {
  const { rotation = 0, startScale } = options;
  if (startScale !== undefined && scale > startScale * (1 - SNAP_MIN_ZOOM_OUT)) return false;
  const edgeToEdge = fitScale(doc, view, { rotation });
  return edgeToEdge <= MAX_SCALE && scale <= edgeToEdge;
}

/**
 * The document's width and height as they appear on screen at a quarter-turn
 * `rotation`: turned a quarter (or three quarters), they swap. `% 2` on a
 * whole number of quarter turns tells which.
 */
function onScreenSize(doc: Size, rotation: number): [number, number] {
  const sideways = Math.abs(Math.round(rotation / (Math.PI / 2))) % 2 === 1;
  return sideways ? [doc.height, doc.width] : [doc.width, doc.height];
}

/**
 * The largest whole-number zoom level at or below `scale`: 1, 2, 3… when
 * zoomed in, or 1/2, 1/3… when zoomed out. At these levels every document
 * pixel covers the same number of screen pixels (or the same fraction).
 */
export function wholeZoomBelow(scale: number): number {
  return scale >= 1 ? Math.floor(scale) : 1 / Math.ceil(1 / scale);
}

/** The multiple of 90° (as radians) nearest to `angle`, in (−π, π]. */
export function nearestQuarterTurn(angle: number): number {
  return normalizeAngle(Math.round(angle / (Math.PI / 2)) * (Math.PI / 2));
}

/**
 * A view part-way between `from` (t = 0) and `to` (t = 1), for animations.
 *
 * Interpolating x and y directly would make the document swing in an arc
 * while it zooms and turns. Instead this moves the screen position of one
 * document point, `pivot` (usually the document's center), in a straight
 * line, and builds the rest of the view around it:
 * - scale changes geometrically (by equal ratios per step), which looks even
 *   to the eye; a linear change would seem to rush at one end
 * - rotation turns the short way round (never 350° when −10° would do)
 */
export function interpolateView(
  from: ViewState,
  to: ViewState,
  t: number,
  pivot: Point,
): ViewState {
  const scale = from.scale * (to.scale / from.scale) ** t;
  let turn = normalizeAngle(to.rotation - from.rotation);
  if (turn === Math.PI) turn = -Math.PI; // either way is equally short; pick one
  const rotation = normalizeAngle(from.rotation + turn * t);
  const start = applyView(from, pivot);
  const end = applyView(to, pivot);
  const target = { x: start.x + (end.x - start.x) * t, y: start.y + (end.y - start.y) * t };
  // Solve for the offset that puts `pivot` at `target` with this scale and rotation.
  const placed = applyView({ scale, rotation, x: 0, y: 0 }, pivot);
  return { scale, rotation, x: target.x - placed.x, y: target.y - placed.y };
}

/** Where document point `p` lands on screen under view `v`. */
function applyView(v: ViewState, p: Point): Point {
  const c = Math.cos(v.rotation) * v.scale;
  const s = Math.sin(v.rotation) * v.scale;
  return { x: c * p.x - s * p.y + v.x, y: s * p.x + c * p.y + v.y };
}

/** Clamp to [min, max], or return the midpoint if the range is empty. */
function clampOrMiddle(value: number, min: number, max: number): number {
  return min > max ? (min + max) / 2 : clamp(value, min, max);
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Keep an angle in (−π, π], so it doesn't grow without bound as you spin. */
function normalizeAngle(angle: number): number {
  const turn = 2 * Math.PI;
  const a = angle % turn;
  if (a > Math.PI) return a - turn;
  if (a <= -Math.PI) return a + turn;
  return a;
}
