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
 *   the canvas scrolls when bigger than its box: with two fingers (a
 *   second finger cancels the first one's stroke), or a mouse wheel.
 * - **Undo / redo** (buttons, or `undo()` / `redo()`): every edit above,
 *   for as long as this texture is open. The host calls `resetHistory()`
 *   when it shows a different one, which forgets them.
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
import { css, html, LitElement } from "lit";
import "./icon-button";
import "./range";
import { base, emit, noTapZoom } from "./shared";
import { type Bitmap, cleared, invert, paintLine, resized, rotateQuarter } from "./texture-ops";

/** Zoom limits, in screen (device) pixels a texel. */
const ZOOM_MIN = 1;
const ZOOM_MAX = 128;
/** Fitting never enlarges past this many CSS pixels a texel (an 8×8 stays a hand's width). */
const FIT_MAX_PX = 32;
/** Fitting keeps the texture within this share of the window's height. */
const FIT_HEIGHT = 0.45;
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
  /** Zoom chosen with − / + (device pixels a texel); null: fit the width. */
  declare zoom: number | null;
  /** The zoom that fits the texture's width in the editor (device px a texel). */
  declare fit: number;
  /** Earlier bitmaps to go back to, and undone ones to go forward to. */
  declare history: { undo: readonly Bitmap[]; redo: readonly Bitmap[] };

  /** The stroke being drawn: its pointer, last texel, and the bitmap before it. */
  #stroke: { pointerId: number; last: { x: number; y: number }; before: Bitmap } | null = null;
  /** Fingers on the canvas (screen positions), to tell a two-finger scroll. */
  #fingers = new Map<number, { x: number; y: number }>();
  /** A two-finger scroll in progress: the fingers' last midpoint. */
  #pan: { x: number; y: number } | null = null;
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

  /** The fingers' midpoint, on screen. */
  #midpoint(): { x: number; y: number } {
    const all = [...this.#fingers.values()];
    const sum = all.reduce((s, p) => ({ x: s.x + p.x, y: s.y + p.y }), { x: 0, y: 0 });
    return { x: sum.x / all.length, y: sum.y / all.length };
  }

  #down(e: PointerEvent) {
    if (e.pointerType === "touch") {
      // The first finger down (no other touches): whatever was recorded of
      // earlier fingers is stale (a lift the page never heard of), so a
      // stuck "finger" can't keep the editor scrolling forever.
      if (e.isPrimary) {
        this.#fingers.clear();
        this.#pan = null;
      }
      this.#fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      // Two fingers scroll (the canvas covers its box when zoomed in, so
      // nothing else could), taking back a stroke the first finger began;
      // but not while the Pencil draws: touches then are a resting hand.
      const penDrawing = this.#stroke !== null && !this.#fingers.has(this.#stroke.pointerId);
      if (this.#fingers.size >= 2 && !penDrawing) {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        const stroke = this.#stroke;
        if (stroke) {
          this.#stroke = null;
          this.texels = stroke.before.texels;
          this.#requestDraw();
        }
        this.#pan = this.#midpoint();
        return;
      }
    }
    if (!e.isPrimary || this.#stroke || this.#pan) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const at = this.#texelAt(e);
    // The bitmap before the stroke, for undo; the stroke paints a copy.
    const before = this.#bitmap();
    this.texels = before.texels.slice();
    this.#stroke = { pointerId: e.pointerId, last: at, before };
    this.#paint(at, at);
  }

  #move(e: PointerEvent) {
    if (this.#fingers.has(e.pointerId)) {
      this.#fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    }
    if (this.#pan) {
      const now = this.#midpoint();
      const area = this.renderRoot.querySelector(".area");
      area?.scrollBy(this.#pan.x - now.x, this.#pan.y - now.y);
      this.#pan = now;
      return;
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
    this.#fingers.delete(e.pointerId);
    if (this.#pan) {
      // The scroll lasts until the last finger lifts (no stroke from the
      // one left behind).
      if (this.#fingers.size === 0) this.#pan = null;
      else this.#pan = this.#midpoint();
      return;
    }
    const stroke = this.#stroke;
    if (stroke?.pointerId !== e.pointerId) return;
    this.#stroke = null;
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

  #zoomBy(factor: number) {
    const next = Math.round(this.#zoomNow * factor);
    this.zoom = Math.max(ZOOM_MIN, Math.min(ZOOM_MAX, next));
  }

  override willUpdate(changed: Map<string, unknown>) {
    if (changed.has("width") || changed.has("height")) this.#measure();
  }

  override updated() {
    this.#draw();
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
      /* The canvas's box: scrolls when the zoomed texture is bigger. */
      .area {
        max-height: 60vh;
        overflow: auto;
        display: grid;
        place-items: center;
        background: repeating-conic-gradient(#e6e6e6 0 25%, #f7f7f7 0 50%) 0 0 / 16px 16px;
      }
      .sheet {
        position: relative;
        background: var(--mx-paper);
      }
      canvas {
        display: block;
        width: 100%;
        height: 100%;
        image-rendering: pixelated;
        touch-action: none; /* drags draw, never scroll */
        cursor: crosshair;
      }
      /* The texel grid: lines between texels, drawn over the canvas. */
      .grid {
        position: absolute;
        inset: 0;
        pointer-events: none;
        background-image:
          linear-gradient(to right, rgba(60, 60, 80, 0.18) 1px, transparent 1px),
          linear-gradient(to bottom, rgba(60, 60, 80, 0.18) 1px, transparent 1px);
        background-size: var(--cell) var(--cell);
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
    const size = (n: number) => (e: Event) => {
      const value = Math.round((e as CustomEvent<{ value: number }>).detail.value);
      const width = n === 0 ? value : this.width;
      const height = n === 1 ? value : this.height;
      if (width !== this.width || height !== this.height) {
        this.#apply(resized(this.#bitmap(), width, height));
      }
    };
    return html`
      <div class="area">
        <div
          class="sheet"
          style="width: ${this.width * cell}px; height: ${this.height * cell}px; --cell: ${cell}px"
        >
          <canvas
            @pointerdown=${this.#down}
            @pointermove=${this.#move}
            @pointerup=${this.#up}
            @pointercancel=${this.#up}
            @lostpointercapture=${this.#up}
            @touchend=${noTapZoom}
          ></canvas>
          <div class="grid" ?hidden=${cell < GRID_FROM_PX}></div>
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
          <button aria-label="zoom out" @click=${() => this.#zoomBy(0.5)}>−</button>
          <button aria-label="zoom in" @click=${() => this.#zoomBy(2)}>+</button>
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
