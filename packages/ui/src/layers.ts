/**
 * `<mx-layers>`: the layer list, top of the stack first, rows butted
 * together. Each row: a thumbnail of the layer, its name (after a
 * bookmark if it's a reference layer: lineart fills can see), a lock, a
 * visibility toggle, and a handle (≡) to drag it up or down the stack. (The
 * host offers making a layer a reference; the row only shows it.)
 *
 * - **Selecting:** tap a row.
 * - **Locking:** tap the lock to go from unlocked (a faint open lock) to
 *   alpha-locked (a lock with a checker: only paint already there can
 *   change color) to locked (a closed lock: no changes) and back.
 * - **Renaming:** tap the *selected* layer's name: it's a text field. Return
 *   or tapping away keeps the new name, Escape puts the old one back.
 *   (Tapping another layer's name selects that layer, so most of a row
 *   stays a target for selecting.)
 * - **Reordering:** drag a row by its handle. The list rearranges while the
 *   row moves, and only the drop is reported, so a drag is one move (and
 *   one undo step), however far it goes.
 *
 * Properties: `layers` (`LayerRow[]`, **top first**), `active` (the
 * selected layer's id).
 *
 * Events: `layer-select` `{ id }`, `layer-visibility` `{ id, visible }`,
 * `layer-lock` `{ id, lock }` (the lock it asks for: the next in turn),
 * `layer-rename` `{ id, name }`, `layer-move` `{ id, to }` (`to` counts rows
 * from the top, like `layers`).
 * (Adding and deleting layers are the panel's title-bar buttons, owned by
 * the host.)
 */
import { css, html, LitElement, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { unsafeSVG } from "lit/directives/unsafe-svg.js";
import "./icon-button";
import { ICONS, type IconName } from "./icons";
import { base, emit, scrollParent } from "./shared";

/** A layer's lock: none, alpha (only recolor its paint) or full (no changes). */
export type LayerLockState = "none" | "alpha" | "full";

/** Each lock, what it shows, and what tapping it asks for next. */
const LOCKS = {
  none: { icon: "unlocked", label: "unlocked (tap to alpha-lock)", next: "alpha" },
  alpha: { icon: "alphaLock", label: "alpha-locked (tap to lock)", next: "full" },
  full: { icon: "locked", label: "locked (tap to unlock)", next: "none" },
} as const satisfies Record<
  LayerLockState,
  { icon: IconName; label: string; next: LayerLockState }
>;

export interface LayerRow {
  readonly id: number;
  readonly name: string;
  readonly visible: boolean;
  /** Left out: unlocked. */
  readonly lock?: LayerLockState;
  /** A reference layer (shown by a bookmark before the name). */
  readonly reference?: boolean;
  /**
   * A colorize working layer's role (left out, or "none": an ordinary
   * layer). Working layers are highlighted: different, and temporary.
   */
  readonly role?: "none" | "hints" | "blockers" | "flats";
  /**
   * A small picture of the layer (the host draws it and may redraw it in
   * place; the same canvas is shown, not a copy). Null: none yet.
   */
  readonly thumbnail?: HTMLCanvasElement | null;
}

export class Layers extends LitElement {
  static override properties = {
    layers: { attribute: false },
    active: { type: Number },
    order: { state: true },
  };

  declare layers: readonly LayerRow[];
  declare active: number;
  /**
   * While a row is dragged: the ids in the order shown (the drag's preview);
   * null otherwise, when `layers`' own order is shown.
   */
  declare order: number[] | null;

  /** The drag in progress: which layer, which pointer, and the grab offset. */
  #drag: { id: number; pointerId: number; offset: number } | null = null;

  constructor() {
    super();
    this.layers = [];
    this.active = -1;
    this.order = null;
  }

  static override styles = [
    base,
    css`
      :host {
        display: block;
        --mx-tap: 34px;
      }
      .row {
        display: flex;
        align-items: center;
        gap: 6px;
        min-height: 45px;
        padding-left: 4px;
        background: var(--mx-paper);
        cursor: pointer;
      }
      /* Rows stand apart by a space showing the panel's glass. */
      .list {
        display: flex;
        flex-direction: column;
        gap: var(--mx-gap);
        padding: var(--mx-gap);
      }
      .row.active {
        background: var(--mx-sky);
      }
      /* Colorize's working layers (owner, 2026-12-29: a color highlight, as
         they're different and temporary): the focus teal down the edge,
         and a tint of it, dashed off from the rows around. */
      .row.working {
        box-shadow: inset 4px 0 0 var(--mx-focus);
        background: color-mix(in srgb, var(--mx-focus) 14%, var(--mx-paper));
        outline: 1px dashed var(--mx-focus);
        outline-offset: -1px;
      }
      .row.working.active {
        background: color-mix(in srgb, var(--mx-focus) 22%, var(--mx-sky));
      }
      .row.dragging {
        position: relative;
        z-index: 1;
        background: var(--mx-paper);
        box-shadow: var(--mx-shadow);
      }
      .row.active.dragging {
        background: var(--mx-sky);
      }
      /* The thumbnail: the layer, whole and unblurred, centred in a fixed
         box whatever the canvas's shape. Thumbnails shrink by whole steps
         (thumbnail-fit.ts in the app), so one is often a little smaller
         than the box: the transparency checker goes behind the thumbnail
         only, not the box, or that leftover margin would look like empty
         paint (owner: a solid layer must look solid to its edges). */
      .thumb {
        flex: none;
        width: 60px;
        height: 45px;
        display: grid;
        place-items: center;
        overflow: hidden; /* the host sizes thumbnails to fit; never scaled here */
      }
      .thumb canvas {
        display: block;
        image-rendering: pixelated;
        background: repeating-conic-gradient(#dcdcdc 0 25%, #ffffff 0 50%) 0 0 / 8px 8px;
      }
      /* The name is always a text field, but only the selected layer's
         takes taps; elsewhere the tap falls through to the row (select). */
      .name {
        flex: 1;
        min-width: 0;
        padding: 8px 4px;
        border: none;
        background: none;
        font: inherit;
        font-size: 15px;
        color: var(--mx-text-strong);
        text-overflow: ellipsis;
        pointer-events: none;
      }
      .row.active .name {
        pointer-events: auto;
        cursor: text;
      }
      .name:focus {
        background: var(--mx-paper);
        outline: 2px solid var(--mx-focus);
        outline-offset: -2px;
      }
      /* A reference layer's mark: small, before the name, part of the row
         (a tap there selects, like the name). */
      .reference {
        flex: none;
        width: 16px;
        height: 16px;
        margin-left: 6px;
        color: var(--mx-slate);
      }
      .reference svg {
        display: block;
        width: 100%;
        height: 100%;
      }
      /* Unlocked is the usual state: shown faintly, so the rows stay quiet
         and a locked layer stands out. */
      .lock.none {
        opacity: 0.35;
      }
      .handle {
        flex: none;
        width: 40px;
        height: 45px;
        padding: 10px 8px;
        color: var(--mx-slate);
        cursor: grab;
        touch-action: none; /* a drag here moves the row, never scrolls */
      }
      .handle svg {
        width: 100%;
        height: 100%;
      }
    `,
  ];

  // ----- renaming ---------------------------------------------------------------

  #renameKey(e: KeyboardEvent, row: LayerRow) {
    // Keys pressed while an input method (IME) is composing text belong to
    // it: Enter there picks a word. (WebKit can report the committing Enter
    // as keyCode 229 with isComposing false.)
    if (e.isComposing || e.keyCode === 229) return;
    const input = e.currentTarget as HTMLInputElement;
    if (e.key === "Escape") input.value = row.name; // = no change
    if (e.key === "Enter" || e.key === "Escape") input.blur();
  }

  #renameDone(e: FocusEvent, row: LayerRow) {
    const input = e.currentTarget as HTMLInputElement;
    const name = input.value.trim();
    input.value = row.name; // the host's new name arrives as a property
    // An empty name would leave nothing to tap: keep the old one.
    if (name !== "" && name !== row.name) emit(this, "layer-rename", { id: row.id, name });
  }

  // ----- dragging -----------------------------------------------------------------
  // The handle starts it; the list (which never moves) keeps the pointer
  // while rows are rearranged under it.

  #grab(e: PointerEvent, id: number) {
    if (!e.isPrimary || e.button !== 0 || this.#drag) return;
    const list = this.renderRoot.querySelector<HTMLElement>(".list");
    const row = (e.currentTarget as HTMLElement).closest(".row");
    if (!list || !row) return;
    e.preventDefault(); // no text selection while dragging
    list.setPointerCapture(e.pointerId);
    const box = row.getBoundingClientRect();
    this.#drag = { id, pointerId: e.pointerId, offset: e.clientY - (box.top + box.height / 2) };
    this.order = this.layers.map((l) => l.id);
  }

  #move(e: PointerEvent) {
    const drag = this.#drag;
    if (!drag || e.pointerId !== drag.pointerId || !this.order) return;
    // Near the top or bottom of whatever scrolls the list (the panel, when
    // there are many layers), scroll along so a row can travel far.
    const scroller = scrollParent(this);
    if (scroller) {
      const box = scroller.getBoundingClientRect();
      if (e.clientY < box.top + 24) scroller.scrollTop -= 8;
      else if (e.clientY > box.bottom - 24) scroller.scrollTop += 8;
    }
    // Where the dragged row's middle would be; its new place is how many of
    // the other rows have their middle above that.
    const y = e.clientY - drag.offset;
    const rows = [...this.renderRoot.querySelectorAll<HTMLElement>(".row")];
    const to = rows.filter((r) => {
      if (Number(r.dataset.id) === drag.id) return false;
      const b = r.getBoundingClientRect();
      return b.top + b.height / 2 < y;
    }).length;
    if (to !== this.order.indexOf(drag.id)) {
      const order = this.order.filter((x) => x !== drag.id);
      order.splice(to, 0, drag.id);
      this.order = order;
    }
  }

  /** The keyboard's way to reorder: arrow up / down on a row's handle. */
  #nudge(e: KeyboardEvent, id: number) {
    const step = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
    if (step === 0) return;
    e.preventDefault(); // don't scroll the panel
    const to = this.layers.findIndex((l) => l.id === id) + step;
    if (to < 0 || to >= this.layers.length) return;
    emit(this, "layer-move", { id, to });
    // The row moves in the page, which drops keyboard focus: put it back on
    // its handle, so repeated presses keep moving the same layer.
    void this.updateComplete.then(() =>
      this.renderRoot.querySelector<HTMLElement>(`.row[data-id="${id}"] .handle`)?.focus(),
    );
  }

  #drop(e: PointerEvent) {
    const drag = this.#drag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    const to = this.order?.indexOf(drag.id) ?? -1;
    const from = this.layers.findIndex((l) => l.id === drag.id);
    this.#drag = null;
    this.order = null;
    // A cancelled pointer (the browser took it away) drops nothing.
    if (e.type !== "pointercancel" && to >= 0 && to !== from) {
      emit(this, "layer-move", { id: drag.id, to });
    }
  }

  // ----- rendering ----------------------------------------------------------------

  override render() {
    const id = this.active;
    const byId = new Map(this.layers.map((l) => [l.id, l]));
    // While dragging, the drag's order (dropping any layer that vanished).
    const shown = this.order ? this.order.flatMap((x) => byId.get(x) ?? []) : this.layers;
    return html`
      <div
        class="list"
        @pointermove=${this.#move}
        @pointerup=${this.#drop}
        @pointercancel=${this.#drop}
        @lostpointercapture=${this.#drop}
      >
        ${repeat(
          shown,
          (layer) => layer.id,
          (layer) => html`
            <div
              class="row ${layer.id === id ? "active" : ""} ${layer.id === this.#drag?.id ? "dragging" : ""} ${(layer.role ?? "none") !== "none" ? "working" : ""}"
              data-id=${layer.id}
              @click=${() => {
                if (layer.id !== id) emit(this, "layer-select", { id: layer.id });
              }}
            >
              <button
                class="thumb"
                aria-label=${layer.id === id ? `${layer.name} (selected)` : `select ${layer.name}`}
                aria-current=${layer.id === id ? "true" : nothing}
              >
                ${layer.thumbnail ?? nothing}
              </button>
              ${
                layer.reference
                  ? html`<span class="reference" title="reference layer" role="img" aria-label="reference layer"
                      >${unsafeSVG(ICONS.reference)}</span
                    >`
                  : nothing
              }
              <input
                class="name"
                .value=${layer.name}
                aria-label=${layer.id === id ? "layer name (tap to rename)" : layer.name}
                tabindex=${layer.id === id ? 0 : -1}
                enterkeyhint="done"
                spellcheck="false"
                @focus=${(e: FocusEvent) => (e.currentTarget as HTMLInputElement).select()}
                @keydown=${(e: KeyboardEvent) => this.#renameKey(e, layer)}
                @blur=${(e: FocusEvent) => this.#renameDone(e, layer)}
              />
              <mx-icon-button
                quiet
                class="lock ${layer.lock ?? "none"}"
                icon=${LOCKS[layer.lock ?? "none"].icon}
                label=${LOCKS[layer.lock ?? "none"].label}
                @click=${(e: Event) => {
                  e.stopPropagation(); // not a select
                  emit(this, "layer-lock", {
                    id: layer.id,
                    lock: LOCKS[layer.lock ?? "none"].next,
                  });
                }}
              ></mx-icon-button>
              <mx-icon-button
                quiet
                icon=${layer.visible ? "visible" : "hidden"}
                label=${layer.visible ? "hide" : "show"}
                @click=${(e: Event) => {
                  e.stopPropagation(); // not a select
                  emit(this, "layer-visibility", { id: layer.id, visible: !layer.visible });
                }}
              ></mx-icon-button>
              <button
                class="handle"
                title="drag to move"
                aria-label="move ${layer.name} (arrow keys)"
                @pointerdown=${(e: PointerEvent) => this.#grab(e, layer.id)}
                @click=${(e: Event) => e.stopPropagation()}
                @keydown=${(e: KeyboardEvent) => this.#nudge(e, layer.id)}
              >
                ${unsafeSVG(ICONS.reorder)}
              </button>
            </div>
          `,
        )}
      </div>
    `;
  }
}

customElements.get("mx-layers") ?? customElements.define("mx-layers", Layers);
