/**
 * `<mx-tip-editor>`: edits a brush tip's outline: the points of its shape,
 * each with an optional rounded corner (docs/brush-engine.md §4).
 *
 * The editing area shows tip units: the dashed square is the tip box
 * (−0.5 to 0.5, the brush's full size), with room around it. Behind the
 * outline the host can show `preview`, the tip as the real engine paints
 * it, so the result is what you see (rounded corners included).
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
 * - **Undo / redo** (buttons, or `undo()` / `redo()`): the edits made here,
 *   for as long as this tip is open. The host calls `resetHistory()` when
 *   it shows a different tip (or the editor is left), which forgets them.
 *
 * Properties: `points` (`{ x, y, radius? }[]`, in order around the shape),
 * `grid` (snap grid divisions across the tip box, 2 to 64), `preview` (an
 * image URL of the engine's rendering, covering −1 to 1 units each way).
 *
 * Style: `--mx-tip-area-max` caps the editing area's width (it's square,
 * so its height too), for a host short on height.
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

export interface EditablePoint {
  readonly x: number;
  readonly y: number;
  readonly radius?: number;
}

/** How far from the centre the editing area reaches, in tip units. */
const VIEW = 0.8;
/** Points snap to multiples of this (tip units): tidy numbers, still fine. */
const SNAP = 0.005;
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
    preview: { type: String },
    selected: { state: true },
    snap: { state: true },
    grid: { type: Number },
    history: { state: true },
  };

  declare points: readonly EditablePoint[];
  declare preview: string;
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

  /** The point being dragged and its pointer, if any. */
  #drag: { index: number; pointerId: number } | null = null;
  /** The outline before the edit in progress (a drag, a slider), if any. */
  #before: readonly EditablePoint[] | null = null;

  constructor() {
    super();
    this.points = [];
    this.preview = "";
    this.selected = -1;
    this.snap = false;
    this.grid = 16;
    this.history = { undo: [], redo: [] };
  }

  // ----- history --------------------------------------------------------------------

  /** Forget the edit history (the host shows another tip, or leaves). */
  resetHistory() {
    this.#before = null;
    this.selected = -1; // a point index means nothing in another tip
    this.history = { undo: [], redo: [] };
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
      /* The editing area: the engine's picture of the tip underneath, the
         outline and handles (SVG) on top. The picture is a plain <img>:
         an SVG <image> gets smoothed when enlarged in WebKit, and the tip
         must stay as sharp as everything else. */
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
      .preview {
        position: absolute;
        /* The picture spans −1 to 1 units; the area shows −VIEW to VIEW. */
        left: calc(50% - 50% / var(--view));
        top: calc(50% - 50% / var(--view));
        width: calc(100% / var(--view));
        height: calc(100% / var(--view));
        image-rendering: pixelated;
        opacity: 0.85;
        pointer-events: none;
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

  /** Tip units under a pointer, snapped and kept inside the editing area. */
  #unitsAt(e: PointerEvent): { x: number; y: number } {
    const svgEl = this.renderRoot.querySelector("svg");
    const box = svgEl?.getBoundingClientRect();
    if (!box || box.width === 0) return { x: 0, y: 0 };
    // Snapping to the grid counts steps from the box's edge (−0.5), so an
    // odd count still has the edges on it; otherwise steps from 0.
    const step = this.snap ? 1 / this.#divisions : SNAP;
    const origin = this.snap ? -0.5 : 0;
    const at = (offset: number, size: number) => {
      const u = (offset / size) * 2 * VIEW - VIEW;
      // Rounded off after snapping: 3/16 should be 0.1875, not 0.18750000000000003.
      const snapped = Number((origin + Math.round((u - origin) / step) * step).toFixed(4));
      return Math.min(VIEW, Math.max(-VIEW, snapped));
    };
    return { x: at(e.clientX - box.left, box.width), y: at(e.clientY - box.top, box.height) };
  }

  #grab(e: PointerEvent, index: number) {
    if (!e.isPrimary || this.#drag) return;
    e.stopPropagation();
    this.selected = index;
    this.#begin();
    this.#drag = { index, pointerId: e.pointerId };
    (this.renderRoot.querySelector("svg") as SVGSVGElement).setPointerCapture(e.pointerId);
  }

  #move(e: PointerEvent) {
    const drag = this.#drag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    const old = this.points[drag.index];
    if (!old) return;
    const { x, y } = this.#unitsAt(e);
    if (x === old.x && y === old.y) return;
    this.points = this.#with(drag.index, { ...old, x, y });
    emit(this, "tip-input", { points: this.points });
  }

  #drop(e: PointerEvent) {
    if (!this.#drag || e.pointerId !== this.#drag.pointerId) return;
    this.#drag = null;
    this.#commit();
  }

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
    return html`
      <div class="area" style="--view: ${VIEW}">
      ${this.preview ? html`<img class="preview" src=${this.preview} alt="" />` : nothing}
      <svg
        viewBox="${-VIEW} ${-VIEW} ${2 * VIEW} ${2 * VIEW}"
        @pointermove=${this.#move}
        @pointerup=${this.#drop}
        @pointercancel=${this.#drop}
        @lostpointercapture=${this.#drop}
        @touchend=${noTapZoom}
        @pointerdown=${() => {
          this.selected = -1; // a tap on empty space deselects
        }}
      >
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
                return svg`<g class="insert" @pointerdown=${(e: PointerEvent) => {
                  e.stopPropagation();
                  this.#insert(i);
                }}>
                  <circle cx=${mx} cy=${my} r="0.03"></circle>
                  <path d="M ${mx - 0.018} ${my} H ${mx + 0.018} M ${mx} ${my - 0.018} V ${my + 0.018}"></path>
                </g>`;
              })
            : nothing
        }
        ${pts.map(
          (p, i) => svg`
            <circle class="handle ${i === this.selected ? "selected" : ""}" cx=${p.x} cy=${p.y} r="0.035"></circle>
            <circle class="hit" cx=${p.x} cy=${p.y} r="0.08"
              @pointerdown=${(e: PointerEvent) => this.#grab(e, i)}></circle>`,
        )}
        ${
          // The selected point's ×: up and right of it, flipped inward near
          // the edges so it stays inside the area. A tip keeps one point.
          sel && n > 1
            ? (
                () => {
                  const dx = sel.x > VIEW - 0.2 ? -0.11 : 0.11;
                  const dy = sel.y < -VIEW + 0.2 ? 0.11 : -0.11;
                  const [cx, cy, r] = [sel.x + dx, sel.y + dy, 0.045];
                  return svg`<g class="remove" role="button" aria-label="delete point"
                  @pointerdown=${(e: PointerEvent) => {
                    e.stopPropagation();
                    this.#remove();
                  }}>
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
