/**
 * `<mx-layers>`: the layer list, top of the stack first, rows butted
 * together. Each row: a thumbnail of the layer, its name, a visibility
 * toggle, and a handle (≡) to drag it up or down the stack. Under the list,
 * a button deletes the selected layer, after asking.
 *
 * - **Selecting:** tap a row.
 * - **Renaming:** tap the *selected* layer's name: it's a text field. Return
 *   or tapping away keeps the new name, Escape puts the old one back.
 *   (Tapping another layer's name selects that layer, so most of a row
 *   stays a target for selecting.)
 * - **Reordering:** drag a row by its handle. The list rearranges while the
 *   row moves, and only the drop is reported, so a drag is one move (and
 *   one undo step), however far it goes.
 * - **Deleting:** the trash button asks "delete <name>?" in place, with
 *   delete and cancel.
 *
 * Properties: `layers` (`LayerRow[]`, **top first**), `active` (the
 * selected layer's id).
 *
 * Events: `layer-select` `{ id }`, `layer-visibility` `{ id, visible }`,
 * `layer-rename` `{ id, name }`, `layer-move` `{ id, to }` (`to` counts rows
 * from the top, like `layers`), `layer-delete` `{ id }`.
 * (Adding a layer is the panel's title-bar button, owned by the host.)
 */
import { css, html, LitElement, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { unsafeSVG } from "lit/directives/unsafe-svg.js";
import "./icon-button";
import { ICONS } from "./icons";
import { base, emit } from "./shared";

export interface LayerRow {
  readonly id: number;
  readonly name: string;
  readonly visible: boolean;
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
    confirming: { state: true },
  };

  declare layers: readonly LayerRow[];
  declare active: number;
  /**
   * While a row is dragged: the ids in the order shown (the drag's preview);
   * null otherwise, when `layers`' own order is shown.
   */
  declare order: number[] | null;
  /** Whether the "delete <name>?" question is showing. */
  declare confirming: boolean;

  /** The drag in progress: which layer, which pointer, and the grab offset. */
  #drag: { id: number; pointerId: number; offset: number } | null = null;

  constructor() {
    super();
    this.layers = [];
    this.active = -1;
    this.order = null;
    this.confirming = false;
  }

  override willUpdate(changed: Map<string, unknown>) {
    // A question about the previous selection no longer applies.
    if (changed.has("active")) this.confirming = false;
  }

  static override styles = [
    base,
    css`
      :host {
        display: block;
        --mx-tap: 30px;
      }
      .row {
        display: flex;
        align-items: center;
        gap: 6px;
        padding-left: 4px;
        border-bottom: 1px solid var(--mx-line);
        cursor: pointer;
      }
      .row.active {
        background: var(--mx-sky);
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
      /* The thumbnail: the layer on the transparency checker, whole and
         unblurred, in a fixed box whatever the canvas's shape. */
      .thumb {
        flex: none;
        width: 40px;
        height: 30px;
        display: grid;
        place-items: center;
        background: repeating-conic-gradient(#dcdcdc 0 25%, #ffffff 0 50%) 0 0 / 8px 8px;
      }
      .thumb canvas {
        display: block;
        max-width: 100%;
        max-height: 100%;
        image-rendering: pixelated;
      }
      /* The name is always a text field, but only the selected layer's
         takes taps; elsewhere the tap falls through to the row (select). */
      .name {
        flex: 1;
        min-width: 0;
        padding: 7px 4px;
        border: none;
        background: none;
        font: inherit;
        font-size: 14px;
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
      .handle {
        flex: none;
        width: var(--mx-tap);
        height: var(--mx-tap);
        padding: 6px;
        color: var(--mx-slate);
        cursor: grab;
        touch-action: none; /* a drag here moves the row, never scrolls */
      }
      .handle svg {
        width: 100%;
        height: 100%;
      }
      .tools {
        display: flex;
        justify-content: flex-end;
        align-items: center;
        gap: 4px;
        padding: 2px 2px 2px 8px;
        font-size: 13px;
        color: var(--mx-text-strong);
      }
      .tools .question {
        flex: 1;
        overflow-wrap: anywhere;
      }
      .tools .word {
        padding: 6px 10px;
        font-size: 13px;
        background: var(--mx-title);
        color: var(--mx-text-strong);
      }
      .tools .word.danger {
        background: var(--mx-slate);
        color: var(--mx-sky);
      }
      mx-icon-button[disabled] {
        opacity: 0.35;
        pointer-events: none;
      }
    `,
  ];

  // ----- renaming ---------------------------------------------------------------

  #renameKey(e: KeyboardEvent, row: LayerRow) {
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
    const selected = byId.get(id);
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
              class="row ${layer.id === id ? "active" : ""} ${layer.id === this.#drag?.id ? "dragging" : ""}"
              data-id=${layer.id}
              @click=${() => {
                if (layer.id !== id) emit(this, "layer-select", { id: layer.id });
              }}
            >
              <div class="thumb">${layer.thumbnail ?? nothing}</div>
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
                icon=${layer.visible ? "visible" : "hidden"}
                label=${layer.visible ? "hide" : "show"}
                @click=${(e: Event) => {
                  e.stopPropagation(); // not a select
                  emit(this, "layer-visibility", { id: layer.id, visible: !layer.visible });
                }}
              ></mx-icon-button>
              <div
                class="handle"
                title="drag to move"
                @pointerdown=${(e: PointerEvent) => this.#grab(e, layer.id)}
                @click=${(e: Event) => e.stopPropagation()}
              >
                ${unsafeSVG(ICONS.reorder)}
              </div>
            </div>
          `,
        )}
      </div>
      <div class="tools">
        ${
          this.confirming && selected
            ? html`
              <span class="question">delete “${selected.name}”?</span>
              <button class="word" @click=${() => (this.confirming = false)}>cancel</button>
              <button
                class="word danger"
                @click=${() => {
                  this.confirming = false;
                  emit(this, "layer-delete", { id });
                }}
              >
                delete
              </button>
            `
            : html`<mx-icon-button
              quiet
              icon="trash"
              label="delete layer"
              ?disabled=${this.layers.length <= 1}
              @click=${() => (this.confirming = true)}
            ></mx-icon-button>`
        }
      </div>
    `;
  }
}

customElements.get("mx-layers") ?? customElements.define("mx-layers", Layers);
