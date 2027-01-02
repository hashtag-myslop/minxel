/**
 * `<mx-swap-map>`: a palette swap's mapping, drawn (owner, 2027-01-02: "shows
 * both lists… so that it's easy to see what colors map to what").
 *
 * Two columns: on the left the drawing's colors (`from`), on the right the
 * new palette (`to`), with transparent ("erase") at its top. A line runs
 * from each left color to the one it becomes, in the left color's own
 * color (cased in slate, so pale ones show), so several colors going to one
 * are lines meeting at it, and a new color nothing goes to has no line.
 * Where the rows go is swap-layout.ts's (the shorter column spread out,
 * within reason).
 *
 * Changing it:
 * - **drag** from a left color to a right one (dropping anywhere on the
 *   right half picks the nearest right color: a forgiving target for a
 *   finger or a pencil). Dragging near the top or bottom of a scrolling
 *   panel scrolls it;
 * - or **tap** a left color, then a right one. Tapping the right one also
 *   moves on to the next left color, so a whole mapping can be tapped
 *   straight through. Escape (or tapping it again) lets it go.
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
 *
 * A drag redraws only its own line: the columns and the other lines are
 * `guard`ed on what they show, so a drag over 255 colors stays smooth.
 */
import { css, html, LitElement, nothing, svg } from "lit";
import { guard } from "lit/directives/guard.js";
import { cssColor } from "./color";
import { base, emit, noTapZoom, scrollParent } from "./shared";
import { swapLayout } from "./swap-layout";

/** A swatch's size (CSS px): a comfortable touch target, with a gap. */
const SWATCH = 24;
/** A pointer moving further than this (CSS px) is dragging, not tapping. */
const DRAG_START = 6;
/** How near the scrolling box's edge a drag scrolls it (CSS px), and the
 *  most it scrolls a frame (as the tile lists, tiles.ts). */
const SCROLL_EDGE = 36;
const SCROLL_SPEED = 12;

/** A drag under way, from left color `index`, by pointer `pointer`. */
interface Drag {
  readonly index: number;
  readonly pointer: number;
  readonly startX: number;
  readonly startY: number;
  /** Where the pointer is (screen px). */
  clientX: number;
  clientY: number;
  /** Far enough to be a drag, not a tap. */
  moved: boolean;
  /** The dragged line's end (the lines' coordinates: `#toLines`), and the
   *  right row it would land on (-1: none). Worked out as the pointer
   *  moves, not while drawing. */
  end: { x: number; y: number } | null;
  drop: number;
  /** The box a drag near its edge scrolls, found once, with the edge
   *  bands (widened by its scroll padding: what the host covers there,
   *  like a bar of buttons, isn't in view), and the frame loop. */
  readonly scroller: HTMLElement | null;
  readonly bandTop: number;
  readonly bandBottom: number;
  frame: number;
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

  constructor() {
    super();
    this.from = [];
    this.to = [];
    this.targets = [];
    this.picked = -1;
    this.shown = -1;
    this.drag = null;
    // Escape lets go of what's picked first (and only then, not picked,
    // reaches the host: a panel closing on it, say).
    this.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || (this.picked < 0 && this.shown < 0)) return;
      e.stopPropagation();
      this.picked = -1;
      this.shown = -1;
    });
  }

  override willUpdate(changed: Map<string, unknown>) {
    // New lists: what was picked, or is being dragged, was about the old.
    if (changed.has("from") || changed.has("to")) {
      this.picked = -1;
      this.shown = -1;
      this.#endDrag();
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

  override render() {
    const layout = swapLayout(this.from.length, this.to.length + 1);
    const { height } = layout;
    const place = (y: number, color: number | null) =>
      `top: ${y - SWATCH / 2}px;${color === null ? "" : ` background: ${cssColor(color)};`}`;
    // What's emphasized: a drag's or a pick's left color, or a right row's
    // lines. With any of those, the rest are faded.
    const drag = this.drag;
    const focus = drag?.index ?? this.picked;
    const dragging = drag?.moved ? drag.index : -1;
    const dropOn = drag?.moved ? drag.drop : -1;

    const line = (y1: number, x2: number, y2: number, color: number, faded: boolean) => {
      // A curve, level at both ends: easier to follow than straight lines
      // when they cross.
      const d = `M0 ${y1} C50 ${y1} 50 ${y2} ${x2} ${y2}`;
      return svg`<g class=${faded ? "faded" : ""}>
        <path class="casing" d=${d}></path>
        <path class="line" d=${d} style="stroke: ${cssColor(color)}"></path>
      </g>`;
    };
    // The resting lines: redrawn only when what they show changes.
    const lines = guard([this.from, this.to, this.targets, focus, this.shown, dragging], () =>
      this.from.map((color, k) => {
        if (k === dragging) return nothing; // drawn at the pointer, below
        const t = this.targets[k] ?? 0;
        const bright = focus >= 0 ? k === focus : this.shown < 0 || this.targets[k] === this.shown;
        return line(layout.leftY(k), 100, layout.rightY(t), color, !bright);
      }),
    );
    // The line being dragged: from its color to the pointer.
    const dragLine =
      drag?.end && drag.moved
        ? line(layout.leftY(drag.index), drag.end.x, drag.end.y, this.from[drag.index] ?? 0, false)
        : nothing;

    return html`
      <div class="heads"><span>now</span><span>becomes</span></div>
      <div class="map" style="height: ${height}px">
        <div
          class="column from"
          @touchend=${noTapZoom}
          @touchmove=${(e: TouchEvent) => {
            // A backstop for touch-action: none, which iPad's WebKit
            // doesn't always honour in a scrolling box (see noTapZoom):
            // a drag mustn't scroll the panel instead.
            if (this.drag) e.preventDefault();
          }}
        >
          ${guard([this.from, this.to, this.targets, focus], () =>
            this.from.map((color, k) => {
              const target = this.targets[k] ?? 0;
              const becomes = target === 0 ? null : (this.to[target - 1] ?? null);
              return html`<button
                class="swatch ${k === focus ? "on" : ""}"
                style=${place(layout.leftY(k), color)}
                title="${cssColor(color)} → ${becomes === null ? "transparent" : cssColor(becomes)}"
                aria-pressed=${k === focus}
                @pointerdown=${(e: PointerEvent) => this.#down(e, k)}
                @pointermove=${this.#move}
                @pointerup=${this.#up}
                @pointercancel=${this.#cancel}
                @lostpointercapture=${this.#cancel}
                @click=${(e: MouseEvent) => {
                  // Keyboard only (Enter, Space: detail 0): pointer
                  // taps are told from drags in #up.
                  if (e.detail === 0) this.#pick(k);
                }}
              ></button>`;
            }),
          )}
        </div>
        <div class="lines">
          <svg viewBox="0 0 100 ${height}" preserveAspectRatio="none" aria-hidden="true">
            ${lines}${dragLine}
          </svg>
        </div>
        <div class="column to">
          ${guard([this.to, dropOn, this.shown], () =>
            [null, ...this.to].map((color, t) => {
              const on = t === dropOn || t === this.shown;
              return html`<button
                class="swatch ${color === null ? "transparent" : ""} ${on ? "on" : ""}"
                style=${place(layout.rightY(t), color)}
                title=${color === null ? "transparent (erases)" : cssColor(color)}
                aria-pressed=${t === this.shown}
                @click=${() => this.#tapTarget(t)}
              ></button>`;
            }),
          )}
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

  /** The right row a point on screen would drop on: the nearest, if it's
   *  past the middle; -1 if not. */
  #dropTarget(end: { x: number; y: number }): number {
    if (end.x < 50) return -1;
    return swapLayout(this.from.length, this.to.length + 1).dropRow(end.y);
  }

  #down(e: PointerEvent, index: number) {
    if (e.button !== 0 || this.drag) return;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    const scroller = scrollParent(this);
    const padding = scroller ? getComputedStyle(scroller) : null;
    this.drag = {
      index,
      pointer: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      clientX: e.clientX,
      clientY: e.clientY,
      moved: false,
      end: null,
      drop: -1,
      scroller,
      bandTop: SCROLL_EDGE + (Number.parseFloat(padding?.scrollPaddingTop ?? "") || 0),
      bandBottom: SCROLL_EDGE + (Number.parseFloat(padding?.scrollPaddingBottom ?? "") || 0),
      frame: 0,
    };
  }

  #move = (e: PointerEvent) => {
    const drag = this.drag;
    if (!drag || e.pointerId !== drag.pointer) return;
    const moved =
      drag.moved || Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) > DRAG_START;
    this.#follow({ ...drag, clientX: e.clientX, clientY: e.clientY, moved });
    if (moved && !drag.moved && this.drag?.scroller) {
      this.drag.frame = requestAnimationFrame(this.#scrollStep);
    }
  };

  /** Take `drag` as the drag now, its line's end and drop worked out
   *  (reading the layout here, not while drawing). */
  #follow(drag: Drag) {
    const end = drag.moved ? this.#toLines(drag.clientX, drag.clientY) : null;
    this.drag = { ...drag, end, drop: end ? this.#dropTarget(end) : -1 };
  }

  #up = (e: PointerEvent) => {
    const drag = this.drag;
    if (!drag || e.pointerId !== drag.pointer) return;
    this.#endDrag();
    if (!drag.moved) {
      this.#pick(drag.index); // a tap
      return;
    }
    const end = this.#toLines(e.clientX, e.clientY);
    const target = this.#dropTarget(end);
    if (target >= 0) {
      this.picked = -1;
      emit(this, "swap-map", { index: drag.index, target });
    }
  };

  /** A cancelled pointer, or its capture lost: the drag ends, changing
   *  nothing. (After a pointerup the drag is already over: nothing to do.) */
  #cancel = (e: PointerEvent) => {
    if (this.drag && e.pointerId === this.drag.pointer) this.#endDrag();
  };

  #endDrag() {
    if (this.drag) cancelAnimationFrame(this.drag.frame);
    this.drag = null;
  }

  /** While dragging near the scrolling box's top or bottom edge, scroll
   *  it, each frame, faster nearer the edge (the pointer may be held still),
   *  as the tile lists do (tiles.ts). */
  #scrollStep = () => {
    const drag = this.drag;
    const box = drag?.scroller;
    if (!drag || !box) return;
    const frame = box.getBoundingClientRect();
    const into =
      Math.max(frame.top + drag.bandTop - drag.clientY, 0) -
      Math.max(drag.clientY - (frame.bottom - drag.bandBottom), 0);
    if (into !== 0) {
      const band = into > 0 ? drag.bandTop : drag.bandBottom;
      const step = Math.min(Math.ceil((Math.abs(into) / band) * SCROLL_SPEED), SCROLL_SPEED);
      const before = box.scrollTop;
      box.scrollTop -= Math.sign(into) * step;
      // Only if it moved (not at the end already): the content moved under
      // the pointer, so the line's end and the drop follow.
      if (box.scrollTop !== before) this.#follow(drag);
    }
    if (this.drag) this.drag.frame = requestAnimationFrame(this.#scrollStep);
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
