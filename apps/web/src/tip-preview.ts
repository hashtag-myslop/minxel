/**
 * The brush tip preview: while the size or rotation slider moves, a fixed
 * box beside the side bar shows one dab of the brush as it stands (size,
 * rotation, color), drawn by the real engine, as it would land on the
 * canvas at the current zoom and view rotation.
 *
 * Its job is a quick idea of the brush at the current zoom, so normally
 * the tip shows at exactly its size on the canvas. The box never changes
 * size; only the extremes get their own cues (owner, 2026-12-26):
 * - **Tiny tips** (under `TINY` CSS px on screen, too small to make out)
 *   switch to a pixel view: magnified, up to `MAX_ZOOM`×, until the tip
 *   spans about half the box, with a pixel grid.
 * - **Big tips** stay at their true size: the box shows the part that fits,
 *   and where the tip runs past the box, its outline continues over the
 *   canvas (`outline`, a full-window overlay), so its reach is visible.
 */
import type { Brush, MinxelCore } from "@minxel/core";

/** The box's side, in CSS px. */
const BOX = 120;
/** Below this size on screen (CSS px), a tip gets the magnified pixel view. */
const TINY = 10;
/** The most a tiny tip is magnified (CSS px per document pixel). */
const MAX_ZOOM = 32;
/** A magnified tip grows until it spans this share of the box. */
const FILL = 0.5;
/**
 * The most tip pixels drawn per side. Bigger tips are drawn at a lower
 * resolution and enlarged: the box shows only their middle (solid, for
 * most tips) and the outline needs only their shape, while a full 1024 px
 * tip costs tens of ms per frame (an 8 MB image, traced pixel by pixel).
 */
const MAX_DRAWN = 400;

/** What the preview needs to know about the canvas view. */
export interface TipView {
  /** CSS px per document pixel. */
  readonly scale: number;
  /** Radians, clockwise on screen. */
  readonly rotation: number;
}

export class TipPreview {
  readonly #box: HTMLElement;
  readonly #canvas: HTMLCanvasElement;
  readonly #outline: HTMLCanvasElement;
  readonly #core: MinxelCore;
  /** The tip at one canvas pixel per document pixel, redrawn each time. */
  readonly #tip = document.createElement("canvas");

  /**
   * `box`: the fixed preview box, holding a canvas. `outline`: a canvas
   * covering the window, under the box, for the outline of a tip bigger
   * than the box.
   */
  constructor(box: HTMLElement, outline: HTMLCanvasElement, core: MinxelCore) {
    const canvas = box.querySelector("canvas");
    if (!canvas) throw new Error("the tip preview box needs a <canvas>");
    this.#box = box;
    this.#canvas = canvas;
    this.#outline = outline;
    this.#core = core;
    box.style.width = box.style.height = `${BOX}px`;
  }

  /**
   * Show `brush` in color `ink`, beside `slider`. `rotation` is the tip's
   * turn on the *document* in degrees (what the engine paints with); the
   * box then turns it with the view, as the canvas does.
   */
  show(brush: Brush, rotation: number, ink: number, view: TipView, slider: Element) {
    const dpr = window.devicePixelRatio || 1;

    // ----- how big a document pixel shows ------------------------------------
    // True size, unless the tip would be tiny on screen: then the pixel
    // view, magnified until the tip spans FILL of the box (at most
    // MAX_ZOOM), rounded to whole device pixels so every magnified pixel is
    // the same size.
    const tiny = brush.size * view.scale < TINY;
    const zoom = Math.min(MAX_ZOOM, (BOX * FILL) / Math.max(1, brush.size));
    const scale = tiny ? Math.max(1, Math.round(zoom * dpr)) / dpr : view.scale;

    // ----- the tip's pixels ----------------------------------------------------
    // Never more pixels than the screen shows (when zoomed out, document
    // pixels are smaller than device pixels), nor more than MAX_DRAWN a
    // side: draw the tip smaller to begin with, then enlarge it.
    const detail = Math.min(1, scale * dpr, MAX_DRAWN / tipSide(brush.size));
    const tipImage = drawTip(this.#core, { ...brush, size: brush.size * detail }, rotation, ink);
    this.#tip.width = tipImage.width;
    this.#tip.height = tipImage.height;
    this.#tip.getContext("2d")?.putImageData(tipImage, 0, 0);
    // Center on the paint, not on the scratch square: rounding decides
    // where in the square the dab lands, and magnified that offset shows
    // (a 1 px dab would sit off in a corner, and jump as sizes change).
    const bounds = paintedBounds(tipImage);
    const center = bounds
      ? { x: (bounds.left + bounds.right) / 2, y: (bounds.top + bounds.bottom) / 2 }
      : { x: tipImage.width / 2, y: tipImage.height / 2 };
    /** CSS px per pixel of `#tip`. */
    const shown = scale / detail;

    // ----- the box: the tip (and grid), clipped to it -----------------------
    const canvas = this.#canvas;
    const side = Math.round(BOX * dpr);
    canvas.width = canvas.height = side;
    canvas.style.width = canvas.style.height = `${BOX}px`;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.clearRect(0, 0, side, side);
      ctx.save();
      // Device pixels, origin at the box's middle, turned with the view,
      // in units of tip pixels: the tip then draws at its own coordinates.
      ctx.translate(side / 2, side / 2);
      ctx.rotate(view.rotation);
      ctx.scale(shown * dpr, shown * dpr);
      ctx.translate(-center.x, -center.y);
      ctx.imageSmoothingEnabled = false; // pixel art: hard edges, never blurred
      ctx.drawImage(this.#tip, 0, 0);
      // The pixel view's grid, on the tip's own pixel boundaries.
      if (tiny) drawGrid(ctx, center, BOX / shown);
      ctx.restore();
    }

    // ----- beside the slider ------------------------------------------------------
    this.#box.hidden = false;
    const box = slider.getBoundingClientRect();
    this.#box.style.top = `${box.top + box.height / 2 - BOX / 2}px`;

    // ----- the outline, where the tip runs past the box ---------------------
    if (bounds) this.#drawOutline(tipImage, shown, view.rotation, dpr, bounds, center);
    else this.#outline.hidden = true;
  }

  /**
   * Hide the preview, and give back the canvases' memory (the overlay is
   * the size of the window: ~15 MB on an iPad, and iOS limits how much
   * canvas memory a page may hold).
   */
  hide() {
    this.#box.hidden = true;
    this.#outline.hidden = true;
    for (const c of [this.#outline, this.#tip]) c.width = c.height = 0;
  }

  /**
   * Trace the tip's edge on the overlay, centred on the box, when the tip
   * is bigger than the box (otherwise the box shows all of it). The trace
   * follows pixel edges, so it steps like the tip does: every side of a
   * painted pixel that borders an unpainted one becomes a line. Drawn
   * twice, light then dark, to show on any color.
   */
  #drawOutline(
    tip: ImageData,
    shown: number,
    rotation: number,
    dpr: number,
    bounds: Bounds,
    center: Point,
  ) {
    const overlay = this.#outline;
    overlay.hidden = true;
    // Quick out: if even the tip's whole square fits, nothing sticks out.
    if (tip.width * shown <= BOX / 2) return;

    // Does any painted pixel reach past the box? The paint's corner
    // furthest out, turned with the view, measured from the box's middle
    // (where `center` is shown) in CSS px.
    const [cos, sin] = [Math.cos(rotation), Math.sin(rotation)];
    const reach = Math.max(
      ...[bounds.left, bounds.right].flatMap((x) =>
        [bounds.top, bounds.bottom].map((y) => {
          const [dx, dy] = [(x - center.x) * shown, (y - center.y) * shown];
          return Math.max(Math.abs(dx * cos - dy * sin), Math.abs(dx * sin + dy * cos));
        }),
      ),
    );
    if (reach <= BOX / 2) return; // all inside the box

    overlay.hidden = false;
    const w = Math.round(window.innerWidth * dpr);
    const h = Math.round(window.innerHeight * dpr);
    if (overlay.width !== w || overlay.height !== h) {
      overlay.width = w;
      overlay.height = h;
    }
    const ctx = overlay.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, w, h);

    // One path of all the edge segments, in tip pixel coordinates: every
    // side of a painted pixel whose neighbor there isn't painted. Only the
    // painted bounds are walked, straight over the engine's bytes (alpha is
    // every 4th), outside them nothing is painted.
    const { width: tw, data } = tip;
    const painted = (x: number, y: number) =>
      x >= bounds.left &&
      x < bounds.right &&
      y >= bounds.top &&
      y < bounds.bottom &&
      data[(y * tw + x) * 4 + 3] !== 0;
    const path = new Path2D();
    for (let y = bounds.top; y < bounds.bottom; y++) {
      for (let x = bounds.left; x < bounds.right; x++) {
        if (data[(y * tw + x) * 4 + 3] === 0) continue;
        if (!painted(x, y - 1)) segment(path, x, y, x + 1, y);
        if (!painted(x, y + 1)) segment(path, x, y + 1, x + 1, y + 1);
        if (!painted(x - 1, y)) segment(path, x, y, x, y + 1);
        if (!painted(x + 1, y)) segment(path, x + 1, y, x + 1, y + 1);
      }
    }

    const box = this.#box.getBoundingClientRect();
    ctx.save();
    // Only outside the box: the box shows the tip itself, and its glass is
    // see-through, so an outline under it would show.
    ctx.beginPath();
    ctx.rect(0, 0, w, h);
    ctx.rect(box.left * dpr, box.top * dpr, box.width * dpr, box.height * dpr);
    ctx.clip("evenodd");
    ctx.translate((box.left + box.width / 2) * dpr, (box.top + box.height / 2) * dpr);
    ctx.rotate(rotation);
    ctx.scale(shown * dpr, shown * dpr);
    ctx.translate(-center.x, -center.y);
    // Line widths in device pixels, whatever the scale.
    const unit = 1 / (shown * dpr);
    ctx.lineJoin = "miter";
    ctx.strokeStyle = "rgba(255, 255, 255, 0.85)";
    ctx.lineWidth = 3 * unit;
    ctx.stroke(path);
    ctx.strokeStyle = "rgba(20, 20, 28, 0.9)";
    ctx.lineWidth = 1.25 * unit;
    ctx.stroke(path);
    ctx.restore();
  }
}

function segment(path: Path2D, x0: number, y0: number, x1: number, y1: number) {
  path.moveTo(x0, y0);
  path.lineTo(x1, y1);
}

interface Point {
  readonly x: number;
  readonly y: number;
}

/** The painted part of a tip image, in its pixels (right/bottom exclusive). */
interface Bounds {
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
}

/** Where `image` has paint (alpha above 0), or null if nowhere. */
function paintedBounds(image: ImageData): Bounds | null {
  const { width, height, data } = image;
  let [left, right, top, bottom] = [width, 0, height, 0];
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      if ((data[(y * width + x) * 4 + 3] ?? 0) === 0) continue;
      left = Math.min(left, x);
      right = Math.max(right, x + 1);
      top = Math.min(top, y);
      bottom = Math.max(bottom, y + 1);
    }
  }
  return right > left ? { left, right, top, bottom } : null;
}

/**
 * Pixel grid lines on whole tip-pixel boundaries, `reach` tip pixels
 * around `center` in every direction, so the grid fills the box.
 */
function drawGrid(ctx: CanvasRenderingContext2D, center: Point, reach: number) {
  const [x0, x1] = [Math.floor(center.x - reach), Math.ceil(center.x + reach)];
  const [y0, y1] = [Math.floor(center.y - reach), Math.ceil(center.y + reach)];
  // One device pixel wide, whatever the current scale. (The transform's
  // scale is the length of its x axis: `a` alone shrinks as it turns.)
  const t = ctx.getTransform();
  const unit = 1 / Math.hypot(t.a, t.b);
  // Pixel edges fall on device pixel boundaries, and a one-pixel line
  // centred on a boundary smears over two pixels: shift by half a pixel.
  const half = unit / 2;
  ctx.beginPath();
  for (let x = x0; x <= x1; x++) {
    ctx.moveTo(x + half, y0);
    ctx.lineTo(x + half, y1);
  }
  for (let y = y0; y <= y1; y++) {
    ctx.moveTo(x0, y + half);
    ctx.lineTo(x1, y + half);
  }
  ctx.lineWidth = unit;
  ctx.strokeStyle = "rgba(60, 60, 80, 0.28)";
  ctx.stroke();
}

/** The side of `drawTip`'s square for a tip of `size`: its diagonal, plus a margin. */
const tipSide = (size: number) => Math.ceil(size * Math.SQRT2) + 2;

/**
 * One dab of `brush` at full pressure, turned by `rotation` degrees, in
 * color `ink` (0xRRGGBB). Drawn by the real engine on a scratch document
 * just big enough to hold any turn of the tip, so what it shows is exactly
 * what a tap would paint.
 */
function drawTip(core: MinxelCore, brush: Brush, rotation: number, ink: number): ImageData {
  const side = tipSide(brush.size);
  const doc = core.createDocument({ width: side, height: side, colors: [ink] });
  try {
    doc.beginStroke(brush, 1);
    doc.addSamples([{ x: side / 2, y: side / 2, pressure: 1, rotation, time: 0 }]);
    doc.endStroke();
    return new ImageData(new Uint8ClampedArray(doc.compositeRgba()), side);
  } finally {
    doc.dispose();
  }
}
