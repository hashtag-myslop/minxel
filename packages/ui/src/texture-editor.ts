/**
 * `<mx-texture-editor>`: draws a brush texture, texel by texel, roughly as
 * the painter draws (owner, 2026-12-27): a pencil and an eraser with a pen
 * size, undo and redo, on a canvas shown at whole-number zoom with a texel
 * grid when zoomed in.
 *
 * A texture is a mask (docs/brush-engine.md §6): each texel paints or
 * doesn't, so there are two "colors", ink and none (shown over the
 * transparency checker).
 *
 * - **Draw**: drag on the canvas, with the pencil (paint) or the eraser
 *   (none), `pen` texels wide.
 * - **Rotate 90°** (clockwise), **invert**, **clear**: the whole texture.
 * - **Width, height**: resize, from the top-left corner (new texels empty).
 * - **Zoom**: fits the width to start; − and + halve and double it, and
 *   two fingers pinch it (smoothly while they're down, keeping the texel
 *   under them there; when they lift it settles on a whole number of
 *   screen pixels a texel, so texels stay crisp). The box keeps its size
 *   at the fitted zoom (owner: growing pushed the rest of the editor down).
 *   Inside it, two fingers move the texture (a second finger cancels the
 *   first one's stroke), as does a mouse wheel when it's bigger than the
 *   box. It's placed, not scrolled, so it can go past its own edges: a
 *   corner can come as far as the box's middle, to be zoomed in on (owner).
 * - **Undo / redo** (buttons, `undo()` / `redo()`, or tap with two fingers
 *   to undo, three to redo, as on the canvas): every edit above, for as
 *   long as this texture is open. The host calls `resetHistory()` when it
 *   shows a different one, which forgets them.
 *
 * Properties: `width`, `height`, `texels` (one byte a texel, row by row
 * from the top-left: 0 none, 1 paint), `maxSide` (the largest width or
 * height allowed; the engine's limit, 512, by default). Style:
 * `--mx-texture-ink` colors the painted texels (default `--mx-ink`; black
 * if the host sets neither).
 *
 * Event: `texture-change` `{ width, height, texels }` when an edit is done
 * (a stroke lifted, an operation applied, an undo). `texels` is a copy.
 */
import { css, html, LitElement, nothing } from "lit";
import "./icon-button";
import "./range";
import { base, emit, noTapZoom } from "./shared";
import { type Bitmap, cleared, invert, paintLine, resized, rotateQuarter } from "./texture-ops";
import { type Pinch, TouchGesture } from "./touch-gesture";

/** Zoom limits, in screen (device) pixels a texel. */
const ZOOM_MIN = 1;
const ZOOM_MAX = 128;
/** Fitting never enlarges past this many CSS pixels a texel (an 8×8 stays a hand's width). */
const FIT_MAX_PX = 32;
/** Fitting keeps the texture within this share of the window's height. */
const FIT_HEIGHT = 0.45;
/** Ctrl / ⌘ + wheel (a trackpad pinch): how much one pixel of wheel zooms (exponentially). */
const WHEEL_ZOOM = 0.01;
/** The box is never shorter than this (CSS px): two fingers must fit to pinch a tiny texture. */
const BOX_MIN = 160;
/** ...nor taller than this share of the window's height (a very short window). */
const BOX_MAX = 0.6;
/** The texel grid shows from this many CSS pixels a texel. */
const GRID_FROM_PX = 6;
/** The most undo steps kept (each a whole bitmap, up to 256 KB). */
const HISTORY_MAX = 50;

type Tool = "pencil" | "eraser";

export class TextureEditor extends LitElement {
  static override properties = {
    width: { type: Number },
    height: { type: Number },
    texels: { attribute: false },
    maxSide: { type: Number, attribute: "max-side" },
    tool: { state: true },
    pen: { state: true },
    zoom: { state: true },
    pan: { state: true },
    fit: { state: true },
    history: { state: true },
  };

  declare width: number;
  declare height: number;
  declare texels: Uint8Array;
  declare maxSide: number;
  declare tool: Tool;
  /** Pen width in texels. */
  declare pen: number;
  /**
   * Zoom chosen with − / + or a pinch (device pixels a texel; a whole
   * number, except during a pinch); null: fit the width.
   */
  declare zoom: number | null;
  /**
   * Where the texture sits in its box: its top-left corner, in CSS px from
   * the box's (kept within `#keep`'s limits); null: in the middle.
   */
  declare pan: { x: number; y: number } | null;
  /** The zoom that fits the texture's width in the editor (device px a texel). */
  declare fit: number;
  /** Earlier bitmaps to go back to, and undone ones to go forward to. */
  declare history: { undo: readonly Bitmap[]; redo: readonly Bitmap[] };

  /**
   * The stroke being drawn: its pointer (and whether that's a finger), last
   * texel, and the bitmap before it.
   */
  #stroke: {
    pointerId: number;
    touch: boolean;
    last: { x: number; y: number };
    before: Bitmap;
  } | null = null;
  /** The fingers on the box: pinches, pans and undo / redo taps. */
  #gesture = new TouchGesture();
  /**
   * The pinch under way: the zoom it began at, the point of the texture
   * under its start (as shares of the texture across and down), and where
   * the fingers are now (to settle the zoom there when they lift).
   */
  #pinchFrom: { zoom: number; u: number; v: number; to: { x: number; y: number } } | null = null;
  /**
   * The view when the touch gesture's first finger landed: an undo / redo
   * tap puts it back, undoing the nudge the fingers give it (as the canvas
   * does).
   */
  #viewBefore: { zoom: number | null; pan: { x: number; y: number } | null } | null = null;
  /**
   * Ctrl / ⌘ + wheel zooming: the zoom it has reached, unrounded, so a
   * trackpad's many small steps add up (the zoom shown is whole).
   */
  #wheelZoom: number | null = null;
  /** The grid's path, and the texture size it's for (#gridPath). */
  #grid = { width: 0, height: 0, path: "" };
  /** A redraw is waiting for the next frame (#requestDraw). */
  #drawFrame = 0;
  #resize = new ResizeObserver(() => this.#measure());

  constructor() {
    super();
    this.width = 1;
    this.height = 1;
    this.texels = new Uint8Array(1);
    this.maxSide = 512;
    this.tool = "pencil";
    this.pen = 1;
    this.zoom = null;
    this.pan = null;
    this.fit = 8;
    this.history = { undo: [], redo: [] };
  }

  override connectedCallback() {
    super.connectedCallback();
    this.#resize.observe(this);
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#resize.disconnect();
  }

  // ----- history ------------------------------------------------------------------

  /** Forget the edit history and the zoom (the host shows another texture). */
  resetHistory() {
    this.history = { undo: [], redo: [] };
    this.zoom = null;
    this.pan = null;
  }

  undo() {
    const previous = this.history.undo.at(-1);
    if (!previous) return;
    this.history = {
      undo: this.history.undo.slice(0, -1),
      redo: [...this.history.redo, this.#bitmap()],
    };
    this.#show(previous);
  }

  redo() {
    const next = this.history.redo.at(-1);
    if (!next) return;
    this.history = {
      undo: [...this.history.undo, this.#bitmap()],
      redo: this.history.redo.slice(0, -1),
    };
    this.#show(next);
  }

  /** The texture as it is now. */
  #bitmap(): Bitmap {
    return { width: this.width, height: this.height, texels: this.texels };
  }

  /** Show `b` and report it. */
  #show(b: Bitmap) {
    this.width = b.width;
    this.height = b.height;
    this.texels = b.texels;
    emit(this, "texture-change", { width: b.width, height: b.height, texels: b.texels.slice() });
  }

  /** An edit of the whole texture: record what it was, show and report the result. */
  #apply(next: Bitmap) {
    this.#record(this.#bitmap());
    this.#show(next);
  }

  #record(before: Bitmap) {
    const undo = [...this.history.undo, before].slice(-HISTORY_MAX);
    this.history = { undo, redo: [] };
  }

  // ----- drawing ------------------------------------------------------------------

  /** The texel under the pointer (may be off the texture). */
  #texelAt(e: PointerEvent): { x: number; y: number } {
    // Measured on the canvas itself: coalesced events have no currentTarget.
    const canvas = this.renderRoot.querySelector("canvas");
    if (!canvas) return { x: -1, y: -1 };
    const box = canvas.getBoundingClientRect();
    return {
      x: Math.floor(((e.clientX - box.left) / box.width) * this.width),
      y: Math.floor(((e.clientY - box.top) / box.height) * this.height),
    };
  }

  #down(e: PointerEvent) {
    if (e.pointerType !== "touch") {
      // The Pencil (or a mouse) is drawing: fingers already down are a
      // resting hand, and their lifting must not read as an undo tap.
      this.#gesture.spoil();
    } else {
      // While the Pencil draws, touches are a resting hand: nothing at all.
      if (this.#stroke && !this.#stroke.touch) return;
      this.#gesture.down(e);
      if (this.#gesture.count === 1) this.#viewBefore = { zoom: this.zoom, pan: this.pan };
      // Two fingers pinch and move it (the canvas covers its box when zoomed
      // in, so nothing else could), or tap; either way, a stroke the first
      // finger began is taken back.
      if (this.#gesture.navigating) {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        const stroke = this.#stroke;
        if (stroke) {
          this.#stroke = null;
          this.texels = stroke.before.texels; // (redrawn by `updated`)
        }
        return;
      }
    }
    // Strokes start on the texture only, not in the margins around it.
    if (!e.isPrimary || this.#stroke || (e.target as Element).localName !== "canvas") return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const at = this.#texelAt(e);
    // The bitmap before the stroke, for undo; the stroke paints a copy.
    const before = this.#bitmap();
    this.texels = before.texels.slice();
    this.#stroke = { pointerId: e.pointerId, touch: e.pointerType === "touch", last: at, before };
    this.#paint(at, at);
  }

  #move(e: PointerEvent) {
    if (e.pointerType === "touch") {
      const pinch = this.#gesture.move(e);
      if (pinch) this.#navigate(pinch);
      // (A finger left after a pinch only moves it: no stroke from it.)
      if (this.#gesture.navigating) return;
    }
    const stroke = this.#stroke;
    if (stroke?.pointerId !== e.pointerId) return;
    // Every position since the last event (a Pencil reports many a frame).
    const events = e.getCoalescedEvents?.() ?? [];
    for (const ev of events.length > 0 ? events : [e]) {
      const at = this.#texelAt(ev);
      this.#paint(stroke.last, at);
      stroke.last = at;
    }
  }

  #up(e: PointerEvent) {
    if (e.pointerType === "touch") {
      const navigating = this.#gesture.navigating;
      const tap = this.#gesture.up(e);
      if (tap) {
        // The fingers wobbled a little (within a tap's limits), moving the
        // view: put it back as it was (fitted, still, if it was), then
        // undo or redo.
        this.#pinchFrom = null;
        if (this.#viewBefore) ({ zoom: this.zoom, pan: this.pan } = this.#viewBefore);
        if (tap === "undo") this.undo();
        else this.redo();
      } else if (this.#gesture.count === 0) {
        this.#settle(); // the pinch is over
      }
      if (navigating) return;
    }
    const stroke = this.#stroke;
    if (stroke?.pointerId !== e.pointerId) return;
    this.#stroke = null;
    // A touch the system took away (iPad palm rejection as the Pencil
    // lands, say) wasn't a deliberate stroke: take it back, as the canvas
    // abandons such a stroke.
    if (e.type === "pointercancel") {
      this.texels = stroke.before.texels;
      return;
    }
    const changed = stroke.before.texels.some((t, i) => t !== this.texels[i]);
    if (!changed) {
      this.texels = stroke.before.texels; // a tap that changed nothing
      return;
    }
    this.#record(stroke.before);
    emit(this, "texture-change", {
      width: this.width,
      height: this.height,
      texels: this.texels.slice(),
    });
  }

  #paint(from: { x: number; y: number }, to: { x: number; y: number }) {
    const value = this.tool === "pencil" ? 1 : 0;
    if (paintLine(this.#bitmap(), from, to, this.pen, value)) this.#requestDraw();
  }

  /**
   * Redraw at the next frame, once however many samples painted since: a
   * Pencil reports positions faster than the screen redraws, and each
   * redraw goes over the whole texture.
   */
  #requestDraw() {
    if (this.#drawFrame) return;
    this.#drawFrame = requestAnimationFrame(() => {
      this.#drawFrame = 0;
      this.#draw();
    });
  }

  // ----- showing ------------------------------------------------------------------

  /** Device pixels a texel, now. */
  get #zoomNow(): number {
    return this.zoom ?? this.fit;
  }

  /** The zoom that fits: the editor's width, a share of the window's height, at most FIT_MAX_PX. */
  #measure() {
    const dpr = window.devicePixelRatio || 1;
    const across = (this.clientWidth * dpr) / this.width;
    const down = (window.innerHeight * FIT_HEIGHT * dpr) / this.height;
    const fit = Math.floor(Math.min(across, down, FIT_MAX_PX * dpr));
    this.fit = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, fit));
  }

  /**
   * A pinch so far: zoom by its scale from where it began (exactly, for
   * now: rounding each move made it jump), with the texture's point that
   * was under the fingers then under them now.
   */
  #navigate(pinch: Pinch) {
    const canvas = this.renderRoot.querySelector("canvas");
    if (!canvas) return;
    if (pinch.fresh || !this.#pinchFrom) {
      const box = canvas.getBoundingClientRect();
      if (box.width === 0) return;
      this.#pinchFrom = {
        zoom: this.#zoomNow,
        u: (pinch.start.x - box.left) / box.width,
        v: (pinch.start.y - box.top) / box.height,
        to: pinch.to,
      };
    }
    const from = this.#pinchFrom;
    from.to = pinch.to;
    const zoom = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, from.zoom * pinch.scale));
    this.#zoomAround(zoom, from.u, from.v, pinch.to);
  }

  /** The fingers lifted: settle a pinch's zoom on the nearest whole one, where they let go. */
  #settle() {
    const from = this.#pinchFrom;
    this.#pinchFrom = null;
    if (from) this.#zoomAround(Math.round(this.#zoomNow), from.u, from.v, from.to);
  }

  /**
   * Show `zoom`, with the texture's point (`u`, `v`) (shares of it across
   * and down) at screen point `to`, as near as `#keep` allows.
   */
  #zoomAround(zoom: number, u: number, v: number, to: { x: number; y: number }) {
    const box = this.renderRoot.querySelector(".area")?.getBoundingClientRect();
    if (!box) return;
    const cell = zoom / (window.devicePixelRatio || 1);
    this.zoom = zoom;
    this.pan = this.#keep(
      {
        x: to.x - box.left - u * this.width * cell,
        y: to.y - box.top - v * this.height * cell,
      },
      cell,
    );
  }

  /** The − / + buttons: halve or double the zoom, about the box's middle. */
  #zoomBy(factor: number) {
    const box = this.renderRoot.querySelector(".area")?.getBoundingClientRect();
    const sheet = this.renderRoot.querySelector("canvas")?.getBoundingClientRect();
    if (!box || !sheet || sheet.width === 0) return;
    const middle = { x: box.left + box.width / 2, y: box.top + box.height / 2 };
    const next = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, Math.round(this.#zoomNow * factor)));
    this.#zoomAround(
      next,
      (middle.x - sheet.left) / sheet.width,
      (middle.y - sheet.top) / sheet.height,
      middle,
    );
  }

  /**
   * The wheel moves the texture when it's bigger than its box (as
   * scrolling did); otherwise it's the page's, to scroll past the editor.
   */
  #wheel = (e: WheelEvent) => {
    const px = e.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16 : 1; // lines, from some mice
    if (e.ctrlKey || e.metaKey) {
      // Ctrl / ⌘ + wheel (also what a trackpad pinch sends): zoom at the
      // pointer, to whole zooms, as the tip editor does (and not the page).
      e.preventDefault();
      const sheet = this.renderRoot.querySelector("canvas")?.getBoundingClientRect();
      if (!sheet || sheet.width === 0) return;
      // Carry on from the unrounded zoom, unless something else zoomed since.
      const carry = this.#wheelZoom;
      const exact = carry !== null && Math.round(carry) === this.#zoomNow ? carry : this.#zoomNow;
      const next = exact * Math.exp(-e.deltaY * px * WHEEL_ZOOM);
      this.#wheelZoom = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, next));
      this.#zoomAround(
        Math.round(this.#wheelZoom),
        (e.clientX - sheet.left) / sheet.width,
        (e.clientY - sheet.top) / sheet.height,
        { x: e.clientX, y: e.clientY },
      );
      return;
    }
    // Moving the texture: only while some of it is out of view (zoomed in,
    // or moved aside); with all of it in view, the page scrolls instead.
    const cell = this.#zoomNow / (window.devicePixelRatio || 1);
    const box = this.#box;
    const at = this.#placement(cell);
    const [w, h] = [this.width * cell, this.height * cell];
    const slack = 0.5; // rounding
    const inView =
      at.x >= -slack &&
      at.y >= -slack &&
      at.x + w <= box.width + slack &&
      at.y + h <= box.height + slack;
    if (inView) return;
    e.preventDefault();
    this.pan = this.#keep({ x: at.x - e.deltaX * px, y: at.y - e.deltaY * px }, cell);
  };

  /**
   * The texel grid as one SVG path, in texel units: a line at each edge
   * between texels (not around the outside). Kept until the size changes:
   * a pinch renders on every move, and a 512 × 512 grid is 1,000 lines.
   */
  #gridPath(): string {
    const { width, height } = this;
    if (this.#grid.width !== width || this.#grid.height !== height) {
      const lines: string[] = [];
      for (let x = 1; x < width; x++) lines.push(`M${x} 0V${height}`);
      for (let y = 1; y < height; y++) lines.push(`M0 ${y}H${width}`);
      this.#grid = { width, height, path: lines.join("") };
    }
    return this.#grid.path;
  }

  /** The box's size (CSS px): the editor's width, and the fitted texture's height, within limits. */
  get #box(): { width: number; height: number } {
    const fitted = (this.height * this.fit) / (window.devicePixelRatio || 1);
    const height = Math.min(Math.max(BOX_MIN, fitted), window.innerHeight * BOX_MAX);
    return { width: this.clientWidth, height };
  }

  /**
   * `pan` (the texture's top-left in the box, CSS px), at `cell` CSS px a
   * texel, kept so the texture always reaches the box's middle: it can be
   * moved until a corner is there, no further, so it's never lost.
   */
  #keep(pan: { x: number; y: number }, cell: number): { x: number; y: number } {
    const box = this.#box;
    const limit = (at: number, size: number, room: number) =>
      Math.min(room / 2, Math.max(room / 2 - size, at));
    return {
      x: limit(pan.x, this.width * cell, box.width),
      y: limit(pan.y, this.height * cell, box.height),
    };
  }

  /** Where the texture's top-left is in the box now: `pan`, or the middle. */
  #placement(cell: number): { x: number; y: number } {
    if (this.pan) return this.#keep(this.pan, cell);
    const box = this.#box;
    return {
      x: (box.width - this.width * cell) / 2,
      y: (box.height - this.height * cell) / 2,
    };
  }

  override willUpdate(changed: Map<string, unknown>) {
    if (changed.has("width") || changed.has("height")) this.#measure();
  }

  override updated(changed: Map<string, unknown>) {
    // Only when the texture itself changed: the canvas is one pixel a
    // texel, so zooming (every move of a pinch) just scales it on screen.
    if (changed.has("texels") || changed.has("width") || changed.has("height")) this.#draw();
  }

  /**
   * Put the texels on the canvas: ink where they paint, clear elsewhere.
   * The painted texels go down as opaque black, then the ink is filled in
   * over just them ("source-in"), so the ink can be any CSS color the host
   * likes, with no color parsing here.
   */
  #draw() {
    const canvas = this.renderRoot.querySelector("canvas");
    const context = canvas?.getContext("2d");
    if (!canvas || !context) return;
    if (canvas.width !== this.width || canvas.height !== this.height) {
      canvas.width = this.width;
      canvas.height = this.height;
    }
    const image = context.createImageData(this.width, this.height);
    const data = image.data; // r, g, b, a for each texel, all 0 to start
    for (let i = 0; i < this.texels.length; i++) {
      if (this.texels[i] !== 0) data[i * 4 + 3] = 255;
    }
    context.putImageData(image, 0, 0);
    context.globalCompositeOperation = "source-in";
    const ink = getComputedStyle(this).getPropertyValue("--mx-texture-ink").trim();
    context.fillStyle = ink || "black";
    context.fillRect(0, 0, this.width, this.height);
    context.globalCompositeOperation = "source-over";
  }

  static override styles = [
    base,
    css`
      :host {
        display: block;
        --mx-texture-ink: var(--mx-ink);
      }
      /* The canvas's box: a window onto the texture, which is placed in it
         (render; height set there too). It takes every touch, margins too:
         two fingers landing partly beside a small texture still pinch it
         (not the page). */
      .area {
        position: relative;
        overflow: hidden;
        touch-action: none;
        background: repeating-conic-gradient(#e6e6e6 0 25%, #f7f7f7 0 50%) 0 0 / 16px 16px;
      }
      .sheet {
        position: absolute;
        left: 0;
        top: 0;
        background: var(--mx-paper);
      }
      canvas {
        display: block;
        width: 100%;
        height: 100%;
        image-rendering: pixelated;
        cursor: crosshair;
      }
      /* The texel grid: lines between texels, drawn over the canvas as one
         SVG path in texel units (#gridPath), stretched with the canvas. (A
         repeating CSS background, one tile a texel, drifted from the texels
         mid-pinch: each tile's size is rounded to whole pixels, and the
         errors add up across the texture.) Lines stay 1 px at any zoom, on
         whole pixels, like the canvas's texel edges. */
      .grid {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        pointer-events: none;
      }
      .grid path {
        fill: none;
        stroke: rgba(60, 60, 80, 0.18);
        stroke-width: 1;
        vector-effect: non-scaling-stroke;
        shape-rendering: crispEdges;
      }
      .bar {
        display: flex;
        align-items: center;
        gap: var(--mx-gap);
        --mx-tap: 30px;
      }
      .bar mx-range {
        flex: 1;
      }
      .bar mx-icon-button[disabled] {
        opacity: 0.35;
        pointer-events: none;
      }
      /* The app's button look: sky on slate, inverted while pressed. */
      button {
        padding: 7px 10px;
        font: inherit;
        font-size: 13px;
        border: none;
        background: var(--mx-slate);
        color: var(--mx-sky);
        cursor: pointer;
      }
      button:active {
        background: var(--mx-sky);
        color: var(--mx-slate);
      }
      button:disabled {
        opacity: 0.4;
        pointer-events: none;
      }
      .ops {
        flex-wrap: wrap;
        padding: var(--mx-gap) 0;
      }
      .zoom {
        margin-left: auto;
      }
      .hint {
        padding: 6px;
        font-size: 12px;
        color: var(--mx-text);
      }
    `,
  ];

  override render() {
    const dpr = window.devicePixelRatio || 1;
    const cell = this.#zoomNow / dpr; // CSS pixels a texel
    // The box stays as tall as the texture at the fitted zoom, whatever the
    // zoom now, so zooming in doesn't grow it (pushing the rest of the
    // editor down); the texture is placed in it with a transform.
    const box = this.#box;
    const at = this.#placement(cell);
    const size = (n: number) => (e: Event) => {
      const value = Math.round((e as CustomEvent<{ value: number }>).detail.value);
      const width = n === 0 ? value : this.width;
      const height = n === 1 ? value : this.height;
      if (width !== this.width || height !== this.height) {
        this.#apply(resized(this.#bitmap(), width, height));
      }
    };
    return html`
      <div
        class="area"
        style="height: ${box.height}px"
        @pointerdown=${this.#down}
        @pointermove=${this.#move}
        @pointerup=${this.#up}
        @pointercancel=${this.#up}
        @lostpointercapture=${this.#up}
        @touchend=${noTapZoom}
        @wheel=${{ handleEvent: this.#wheel, passive: false }}
      >
        <div
          class="sheet"
          style="width: ${this.width * cell}px; height: ${this.height * cell}px; transform: translate(${at.x}px, ${at.y}px)"
        >
          <canvas></canvas>
          ${
            cell >= GRID_FROM_PX
              ? html`<svg
                  class="grid"
                  viewBox="0 0 ${this.width} ${this.height}"
                  preserveAspectRatio="none"
                >
                  <path d=${this.#gridPath()}></path>
                </svg>`
              : nothing
          }
        </div>
      </div>
      <div class="bar">
        <mx-icon-button
          icon="undo"
          quiet
          label="undo"
          ?disabled=${this.history.undo.length === 0}
          @click=${() => this.undo()}
        ></mx-icon-button>
        <mx-icon-button
          icon="redo"
          quiet
          label="redo"
          ?disabled=${this.history.redo.length === 0}
          @click=${() => this.redo()}
        ></mx-icon-button>
        <mx-icon-button
          icon="edit"
          quiet
          toggle
          label="pencil"
          ?active=${this.tool === "pencil"}
          @click=${() => {
            this.tool = "pencil";
          }}
        ></mx-icon-button>
        <mx-icon-button
          icon="eraser"
          quiet
          toggle
          label="eraser"
          ?active=${this.tool === "eraser"}
          @click=${() => {
            this.tool = "eraser";
          }}
        ></mx-icon-button>
        <mx-range
          label="pen size"
          min="1"
          max="16"
          step="1"
          .value=${this.pen}
          @range-input=${(e: CustomEvent<{ value: number }>) => {
            this.pen = e.detail.value;
          }}
          @range-change=${(e: CustomEvent<{ value: number }>) => {
            this.pen = e.detail.value;
          }}
        ></mx-range>
      </div>
      <div class="bar ops">
        <button @click=${() => this.#apply(rotateQuarter(this.#bitmap()))}>rotate 90°</button>
        <button @click=${() => this.#apply(invert(this.#bitmap()))}>invert</button>
        <button @click=${() => this.#apply(cleared(this.#bitmap()))}>clear</button>
        <span class="zoom">
          <button
            aria-label="zoom out"
            ?disabled=${this.#zoomNow <= ZOOM_MIN}
            @click=${() => this.#zoomBy(0.5)}
          >
            −
          </button>
          <button
            aria-label="zoom in"
            ?disabled=${this.#zoomNow >= ZOOM_MAX}
            @click=${() => this.#zoomBy(2)}
          >
            +
          </button>
        </span>
      </div>
      <mx-range
        label="width"
        min="1"
        max=${this.maxSide}
        step="1"
        unit=" texels"
        log
        .value=${this.width}
        @range-change=${size(0)}
      ></mx-range>
      <mx-range
        label="height"
        min="1"
        max=${this.maxSide}
        step="1"
        unit=" texels"
        log
        .value=${this.height}
        @range-change=${size(1)}
      ></mx-range>
      <p class="hint">
        draw with the pencil or eraser; a texture repeats in every direction, so its edges
        meet.
      </p>
    `;
  }
}

customElements.get("mx-texture-editor") ??
  customElements.define("mx-texture-editor", TextureEditor);
