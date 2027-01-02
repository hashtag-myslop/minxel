/**
 * `<mx-swap-map>`: a palette swap's mapping, drawn (owner, 2027-01-02: "shows
 * both lists… so that it's easy to see what colors map to what").
 *
 * Two columns: on the left the drawing's colors (`from`), on the right the
 * new palette (`to`), with transparent ("erase") at its top. A line runs
 * from each left color to the one it becomes, in the left color's own
 * color (cased in slate, so pale ones show), so several colors going to one
 * are lines meeting at it, and a new color nothing goes to has no line.
 * The shorter column is spread out to the longer one's height, so the
 * lines fan out rather than pile up.
 *
 * Changing it:
 * - **drag** from a left color to a right one (dropping anywhere on the
 *   right half picks the nearest right color: a forgiving target for a
 *   finger or a pencil). Dragging near the top or bottom of a scrolling
 *   panel scrolls it;
 * - or **tap** a left color, then a right one. Tapping the right one also
 *   moves on to the next left color, so a whole mapping can be tapped
 *   straight through.
 * Tapping a right color with no left one picked shows what goes to it
 * (its lines, the others faded). Tapping the same color again clears.
 *
 * Nothing is kept here but what's picked: the host owns the mapping. Each
 * change comes out as `swap-map` `{ index, target }` (a position in `from`;
 * a position in `to` plus one, or 0 for transparent), and the host sets
 * `targets` anew.
 *
 * Properties: `from`, `to` (0xRRGGBB colors), `targets` (one per `from`:
 * as the event's `target`).
 */
import { css, html, LitElement, nothing, svg } from "lit";
import { cssColor } from "./color";
import { base, emit, noTapZoom, scrollParent } from "./shared";

/** The height each row gets in the longer column (CSS px). */
const ROW = 30;
/** A swatch's size (CSS px): a comfortable touch target, with a gap. */
const SWATCH = 24;
/** A pointer moving further than this (CSS px) is dragging, not tapping. */
const DRAG_START = 6;
/** How near the scrolling box's edge a drag scrolls it (CSS px). */
const SCROLL_EDGE = 36;

/** A drag under way: from left color `index`, by pointer `pointer`, which
 *  went down at `start…` and is now at `client…` (screen px). `moved`: far
 *  enough to be a drag, not a tap. */
interface Drag {
  readonly index: number;
  readonly pointer: number;
  readonly startX: number;
  readonly startY: number;
  clientX: number;
  clientY: number;
  moved: boolean;
}

export class SwapMap extends LitElement {
  static override properties = {
    from: { attribute: false },
    to: { attribute: false },
    targets: { attribute: false },
    picked: { state: true },
    shown: { state: true },
    drag: { state: true },
  };

  declare from: readonly number[];
  declare to: readonly number[];
  declare targets: readonly number[];
  /** The left color picked by a tap (its position), or -1. */
  declare picked: number;
  /** The right row whose lines are shown (a target), or -1. */
  declare shown: number;
  declare drag: Drag | null;

  /** The scrolling box a drag near its edge scrolls, and its frame loop. */
  #scroller: HTMLElement | null = null;
  #scrolling = 0;

  constructor() {
    super();
    this.from = [];
    this.to = [];
    this.targets = [];
    this.picked = -1;
    this.shown = -1;
    this.drag = null;
  }

  override willUpdate(changed: Map<string, unknown>) {
    // New lists: what was picked was about the old ones.
    if (changed.has("from") || changed.has("to")) {
      this.picked = -1;
      this.shown = -1;
    }
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#endDrag();
  }

  static override styles = [
    base,
    css`
      :host {
        display: block;
        padding: 4px 8px 8px;
      }
      .heads {
        display: flex;
        justify-content: space-between;
        font-family: var(--mx-font-small);
        font-size: 11px;
        color: var(--mx-slate);
        padding-bottom: 4px;
      }
      .map {
        position: relative;
        display: grid;
        grid-template-columns: ${SWATCH}px 1fr ${SWATCH}px;
      }
      .column {
        position: relative;
      }
      .swatch {
        position: absolute;
        left: 0;
        width: ${SWATCH}px;
        height: ${SWATCH}px;
        box-shadow: 0 0 0 1px var(--mx-slate);
        transition: transform 80ms;
      }
      .from .swatch {
        touch-action: none; /* a finger on one drags, rather than scrolls */
        cursor: grab;
      }
      .swatch.on {
        transform: scale(1.25);
        z-index: 1;
        box-shadow: 0 0 0 2px var(--mx-slate), 0 1px 1.4mm rgba(0, 0, 0, 0.5);
      }
      .transparent {
        background: repeating-conic-gradient(#bdbdbd 0 25%, #f0f0f0 0 50%) 0 0 / 12px 12px;
      }
      .lines {
        position: relative;
      }
      /* Placed over its cell, not sized in it: an SVG sized by the grid
         takes its height from its viewBox's shape instead, and the lines
         no longer meet the swatches. */
      svg {
        position: absolute;
        inset: 0;
        width: 100%;
        height: 100%;
        overflow: visible; /* the dragged line's end may leave the map */
        pointer-events: none;
      }
      path {
        fill: none;
        vector-effect: non-scaling-stroke; /* widths stay, however stretched */
        transition: opacity 80ms;
      }
      .casing {
        stroke: var(--mx-slate);
        stroke-width: 5px;
      }
      .line {
        stroke-width: 3px;
      }
      .faded {
        opacity: 0.2;
      }
    `,
  ];

  /** The map's height: the longer column's rows. */
  get #height() {
    return Math.max(this.from.length, this.to.length + 1) * ROW;
  }

  /** The middle of left row `k`, and of right row `t` (0: transparent),
   *  each column spread over the map's height. */
  #leftY(k: number) {
    return ((k + 0.5) * this.#height) / this.from.length;
  }
  #rightY(t: number) {
    return ((t + 0.5) * this.#height) / (this.to.length + 1);
  }

  override render() {
    const height = this.#height;
    const colorOf = (t: number) => (t === 0 ? null : (this.to[t - 1] ?? null));
    const place = (y: number, color: number | null) =>
      `top: ${y - SWATCH / 2}px;${color === null ? "" : ` background: ${cssColor(color)};`}`;
    // What's emphasized: a drag's or a pick's left color, or a right row's
    // lines. With any of those, the rest are faded.
    const focus = this.drag?.index ?? this.picked;
    const bright = (k: number) =>
      focus >= 0 ? k === focus : this.shown >= 0 ? this.targets[k] === this.shown : true;
    const dropOn = this.drag?.moved ? this.#dropTarget(this.drag.clientX, this.drag.clientY) : -1;

    const line = (k: number, y1: number, x2: number, y2: number, color: number, faded: boolean) => {
      // A curve, level at both ends: easier to follow than straight lines
      // when they cross.
      const d = `M0 ${y1} C50 ${y1} 50 ${y2} ${x2} ${y2}`;
      return svg`<g class=${faded ? "faded" : ""} data-k=${k}>
        <path class="casing" d=${d}></path>
        <path class="line" d=${d} style="stroke: ${cssColor(color)}"></path>
      </g>`;
    };
    const lines = this.from.map((color, k) => {
      if (this.drag?.moved && this.drag.index === k) return nothing; // drawn below
      const t = this.targets[k] ?? 0;
      return line(k, this.#leftY(k), 100, this.#rightY(t), color, !bright(k));
    });
    // The line being dragged: from its color to the pointer.
    const drag = this.drag;
    const end = drag?.moved ? this.#toLines(drag.clientX, drag.clientY) : null;
    const dragLine =
      drag && end
        ? line(drag.index, this.#leftY(drag.index), end.x, end.y, this.from[drag.index] ?? 0, false)
        : nothing;

    return html`
      <div class="heads"><span>now</span><span>becomes</span></div>
      <div class="map" style="height: ${height}px">
        <div class="column from" @touchend=${noTapZoom}>
          ${this.from.map((color, k) => {
            const target = colorOf(this.targets[k] ?? 0);
            return html`<button
              class="swatch ${k === focus ? "on" : ""}"
              style=${place(this.#leftY(k), color)}
              title="${cssColor(color)} → ${target === null ? "transparent" : cssColor(target)}"
              @pointerdown=${(e: PointerEvent) => this.#down(e, k)}
              @pointermove=${this.#move}
              @pointerup=${this.#up}
              @pointercancel=${this.#cancel}
              @click=${(e: MouseEvent) => {
                // Keyboard only (Enter, Space: `detail` 0): pointer taps are
                // told from drags in #up.
                if (e.detail === 0) this.#pick(k);
              }}
            ></button>`;
          })}
        </div>
        <div class="lines">
          <svg viewBox="0 0 100 ${height}" preserveAspectRatio="none">
            ${lines}${dragLine}
          </svg>
        </div>
        <div class="column to">
          ${[null, ...this.to].map((color, t) => {
            const on = t === dropOn || t === this.shown;
            return html`<button
              class="swatch ${color === null ? "transparent" : ""} ${on ? "on" : ""}"
              style=${place(this.#rightY(t), color)}
              title=${color === null ? "transparent (erases)" : cssColor(color)}
              @click=${() => this.#tapTarget(t)}
            ></button>`;
          })}
        </div>
      </div>
    `;
  }

  /** The lines' coordinates for a point on screen: x 0 (the left column's
   *  edge) to 100 (the right column's), y in CSS px from the map's top. */
  #toLines(clientX: number, clientY: number) {
    const box = this.renderRoot.querySelector("svg")?.getBoundingClientRect();
    if (!box || box.width === 0) return { x: 0, y: 0 };
    return { x: ((clientX - box.left) / box.width) * 100, y: clientY - box.top };
  }

  /** The right row a drag let go at (clientX, clientY) lands on: the
   *  nearest, if it's past the middle; -1 if not. */
  #dropTarget(clientX: number, clientY: number): number {
    const { x, y } = this.#toLines(clientX, clientY);
    if (x < 50) return -1;
    const rows = this.to.length + 1;
    const t = Math.floor((y / this.#height) * rows);
    return Math.min(Math.max(t, 0), rows - 1);
  }

  #down(e: PointerEvent, index: number) {
    if (e.button !== 0 || this.drag) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    this.drag = {
      index,
      pointer: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      clientX: e.clientX,
      clientY: e.clientY,
      moved: false,
    };
  }

  #move = (e: PointerEvent) => {
    const drag = this.drag;
    if (!drag || e.pointerId !== drag.pointer) return;
    const moved =
      drag.moved || Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) > DRAG_START;
    this.drag = { ...drag, clientX: e.clientX, clientY: e.clientY, moved };
    if (moved && !this.#scrolling) {
      this.#scroller = scrollParent(this);
      if (this.#scroller) this.#scrolling = requestAnimationFrame(this.#scrollStep);
    }
  };

  #up = (e: PointerEvent) => {
    const drag = this.drag;
    if (!drag || e.pointerId !== drag.pointer) return;
    this.#endDrag();
    if (!drag.moved) {
      this.#pick(drag.index); // a tap
      return;
    }
    const target = this.#dropTarget(e.clientX, e.clientY);
    if (target >= 0) {
      this.picked = -1;
      emit(this, "swap-map", { index: drag.index, target });
    }
  };

  #cancel = (e: PointerEvent) => {
    if (this.drag && e.pointerId === this.drag.pointer) this.#endDrag();
  };

  #endDrag() {
    this.drag = null;
    cancelAnimationFrame(this.#scrolling);
    this.#scrolling = 0;
    this.#scroller = null;
  }

  /** While dragging near the scrolling box's top or bottom edge, scroll
   *  it, each frame, faster nearer the edge (the pointer may be held still). */
  #scrollStep = () => {
    const box = this.#scroller;
    const drag = this.drag;
    if (!box || !drag) return;
    const frame = box.getBoundingClientRect();
    const above = frame.top + SCROLL_EDGE - drag.clientY;
    const below = drag.clientY - (frame.bottom - SCROLL_EDGE);
    const step = above > 0 ? -above : below > 0 ? below : 0;
    if (step !== 0) {
      box.scrollTop += step / 3;
      this.requestUpdate(); // the drag line's end follows the content
    }
    this.#scrolling = requestAnimationFrame(this.#scrollStep);
  };

  /** A tap on left color `k`: pick it (or, picked already, let it go). */
  #pick(k: number) {
    this.picked = this.picked === k ? -1 : k;
    this.shown = -1;
  }

  /** A tap on right row `t`: the picked color goes there (and the next is
   *  picked); with none picked, show (or stop showing) what goes there. */
  #tapTarget(t: number) {
    const k = this.picked;
    if (k < 0) {
      this.shown = this.shown === t ? -1 : t;
      return;
    }
    this.picked = k + 1 < this.from.length ? k + 1 : -1;
    emit(this, "swap-map", { index: k, target: t });
  }
}

customElements.get("mx-swap-map") ?? customElements.define("mx-swap-map", SwapMap);
