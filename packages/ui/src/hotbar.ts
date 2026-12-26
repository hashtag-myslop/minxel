/**
 * `<mx-hotbar>`: a column of shortcut slots for the side bar (tools like
 * the eyedropper, brushes, …), which the user arranges themselves.
 *
 * Like every component here it knows nothing about tools or documents: the
 * host gives it `slots` (an id, a label, and an icon or an image, plus
 * whether it's active) and decides what each id means.
 *
 * **Using it:** tapping a slot sends `hotbar-use` `{ id }`.
 *
 * **Arranging it:** a long press on any slot (or a right click) asks to
 * start editing: `hotbar-edit` `{ editing: true }`. The host then sets
 * `editing`, and the hotbar changes (a long press also picks the slot up,
 * so pressing, then dragging, moves it in one go):
 * - each slot gets a small × on its corner, overhanging the bar:
 *   `hotbar-remove` `{ id }`;
 * - dragging a slot up or down reorders: `hotbar-move` `{ id, to }`, sent
 *   each time it passes another slot (the host reorders `slots` and the
 *   dragged slot follows the pointer through the list);
 * - a "+" slot at the end (unless `full`): `hotbar-add`, for the host to
 *   offer what can be added;
 * - a ✓ slot: `hotbar-edit` `{ editing: false }`.
 * The host decides when editing ends (✓, or e.g. a tap on the drawing).
 *
 * The editing controls (×, + and ✓) only count when the press on them
 * began after editing did. So the long press that opened editing can't
 * trigger one, however the finger rolls before lifting.
 *
 * Properties: `slots` (`HotbarSlot[]`, in order), `editing`, `full`.
 * Style: `--mx-hotbar-max-height` caps the column's height (it scrolls).
 * While editing the cap is lifted, so the ×s can overhang (a scrolling box
 * would clip them).
 */
import { css, html, LitElement, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { unsafeSVG } from "lit/directives/unsafe-svg.js";
import { ICONS, type IconName } from "./icons";
import { base, emit } from "./shared";

export interface HotbarSlot {
  /** The host's name for it, sent back in events. Unique within the bar. */
  readonly id: string;
  /** Read aloud and shown as a tooltip. */
  readonly label: string;
  /** An icon from the icon set… */
  readonly icon?: IconName;
  /** …or a picture (an image URL, e.g. a brush stroke preview). */
  readonly image?: string;
  /** Whether this is what's in use (shown highlighted). */
  readonly active?: boolean;
}

/** How long a press must last to count as a long press, in ms. */
const LONG_PRESS_MS = 450;
/** How far a pointer may wander (CSS px) and still be a press, not a drag. */
const PRESS_SLOP = 10;

export class Hotbar extends LitElement {
  static override properties = {
    slots: { attribute: false },
    editing: { type: Boolean, reflect: true },
    full: { type: Boolean },
    dragging: { state: true },
  };

  declare slots: readonly HotbarSlot[];
  declare editing: boolean;
  declare full: boolean;
  /** The id of the slot being dragged while editing, or "" for none. */
  declare dragging: string;

  /** The pending long press: its timer, slot, and where the pointer went down. */
  #press: { timer: number; x: number; y: number } | null = null;
  /** Set when a long press fired, so the click that ends it isn't a tap. */
  #swallowClick = false;
  /** The editing control the latest press began on, if any (see `#control`). */
  #pressedControl: Element | null = null;

  constructor() {
    super();
    this.slots = [];
    this.editing = false;
    this.full = false;
    this.dragging = "";
  }

  static override styles = [
    base,
    css`
      :host {
        display: block;
      }
      .column {
        display: flex;
        flex-direction: column;
        gap: 1px;
        /* A host short on room can cap the height; the slots then scroll. */
        max-height: var(--mx-hotbar-max-height, none);
        overflow-y: auto;
        touch-action: pan-y;
      }
      :host([editing]) .column {
        touch-action: none; /* while arranging, drags reorder instead of scrolling */
        /* A scrolling box clips on both axes, which would cut the ×s off
           where they overhang: no cap while arranging. */
        max-height: none;
        overflow: visible;
      }
      .slot {
        position: relative;
        width: var(--mx-tap);
        height: var(--mx-tap);
        flex: none;
        display: grid;
        place-items: center;
      }
      /* Icons: slate with a sky glyph, swapped when active (as mx-icon-button). */
      .slot.icon {
        padding: 20%;
        background: var(--mx-slate);
        color: var(--mx-sky);
      }
      .slot.icon.active {
        background: var(--mx-sky);
        color: var(--mx-slate);
      }
      .slot svg {
        width: 100%;
        height: 100%;
      }
      /* Pictures: on paper, with a slate ring when active. */
      .slot.image {
        background: var(--mx-paper);
      }
      .slot.image.active {
        box-shadow: inset 0 0 0 2px var(--mx-slate);
      }
      .slot img {
        width: 28px;
        height: 12px;
        image-rendering: pixelated;
        pointer-events: none;
      }
      /* Editing: slots look movable; the one being dragged lifts. */
      :host([editing]) .slot.use {
        cursor: grab;
      }
      .slot.dragging {
        z-index: 1;
        transform: scale(1.12);
        box-shadow: var(--mx-shadow);
      }
      .remove {
        position: absolute;
        top: -4px;
        left: -6px;
        width: 16px;
        height: 16px;
        padding: 2px;
        background: var(--mx-ink);
        color: var(--mx-paper);
        z-index: 2;
      }
      .tool {
        background: var(--mx-paper);
        color: var(--mx-slate);
        padding: 22%;
      }
      .tool:active {
        background: var(--mx-sky);
      }
    `,
  ];

  // ----- tapping and long presses --------------------------------------------

  #tap(id: string) {
    if (this.#swallowClick) {
      this.#swallowClick = false;
      return;
    }
    if (!this.editing) emit(this, "hotbar-use", { id });
  }

  #startEditing() {
    emit(this, "hotbar-edit", { editing: true });
  }

  #cancelPress() {
    if (this.#press) clearTimeout(this.#press.timer);
    this.#press = null;
  }

  // ----- pointer handling, on the whole column --------------------------------
  // The handlers sit on the column rather than on each slot: while dragging,
  // the host reorders the slots and Lit moves their elements around, which
  // could cost a slot its pointer capture. The column never moves.

  /**
   * An editing control (×, + or ✓) was tapped: send `name` with `detail`,
   * but only if the press began on this control while editing.
   */
  #control(e: Event, name: string, detail?: unknown) {
    e.stopPropagation();
    const pressedHere = this.#pressedControl === e.currentTarget;
    this.#pressedControl = null;
    if (pressedHere) emit(this, name, detail);
  }

  #down(e: PointerEvent) {
    this.#swallowClick = false;
    // Remember an editing control pressed while editing; the opening long
    // press began before editing, so it never qualifies.
    this.#pressedControl = this.editing ? (e.target as Element).closest(".control") : null;
    const column = e.currentTarget as HTMLElement;
    const slot = (e.target as Element).closest<HTMLElement>(".slot.use");
    const id = slot?.dataset.id;
    if (!id) return;
    if (this.editing) {
      // Start dragging this slot (but not when the × was pressed).
      if (!(e.target as Element).closest(".remove")) this.#pickUp(id, column, e.pointerId);
      return;
    }
    this.#cancelPress();
    this.#press = {
      x: e.clientX,
      y: e.clientY,
      timer: window.setTimeout(() => {
        this.#press = null;
        this.#swallowClick = true; // the release isn't a tap
        this.#startEditing();
        this.#pickUp(id, column, e.pointerId);
      }, LONG_PRESS_MS),
    };
  }

  /** Start dragging slot `id`, keeping the pointer's events on the column. */
  #pickUp(id: string, column: HTMLElement, pointerId: number) {
    this.dragging = id;
    // Throws if the pointer is already gone (released during the press).
    try {
      column.setPointerCapture(pointerId);
    } catch {
      this.dragging = "";
    }
  }

  #move(e: PointerEvent) {
    if (this.#press) {
      const moved = Math.hypot(e.clientX - this.#press.x, e.clientY - this.#press.y);
      if (moved > PRESS_SLOP) this.#cancelPress();
    }
    if (!this.dragging) return;
    // The dragged slot's new position: how many of the *other* slots have
    // their middle above the pointer.
    const others = [...this.renderRoot.querySelectorAll<HTMLElement>(".slot.use")].filter(
      (s) => s.dataset.id !== this.dragging,
    );
    const to = others.filter((s) => {
      const box = s.getBoundingClientRect();
      return box.top + box.height / 2 < e.clientY;
    }).length;
    const from = this.slots.findIndex((s) => s.id === this.dragging);
    if (from >= 0 && to !== from) emit(this, "hotbar-move", { id: this.dragging, to });
  }

  #up() {
    this.#cancelPress();
    this.dragging = "";
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#cancelPress();
  }

  // ----- rendering -------------------------------------------------------------

  override render() {
    return html`
      <div
        class="column"
        @pointerdown=${this.#down}
        @pointermove=${this.#move}
        @pointerup=${this.#up}
        @pointercancel=${this.#up}
        @lostpointercapture=${this.#up}
        @contextmenu=${(e: Event) => {
          // A right click (or a platform's long-press menu) edits instead.
          e.preventDefault();
          if (!this.editing) this.#startEditing();
        }}
      >
        ${repeat(
          this.slots,
          (s) => s.id,
          (s) => html`<button
            class="slot use ${s.image ? "image" : "icon"} ${s.active && !this.editing ? "active" : ""} ${s.id === this.dragging ? "dragging" : ""}"
            data-id=${s.id}
            title=${s.label}
            aria-label=${this.editing ? `${s.label} (drag to move)` : s.label}
            aria-pressed=${this.editing ? nothing : String(Boolean(s.active))}
            @click=${() => this.#tap(s.id)}
          >
            ${s.image ? html`<img src=${s.image} alt="" />` : s.icon ? unsafeSVG(ICONS[s.icon]) : nothing}
            ${
              this.editing
                ? html`<span
                  class="remove control"
                  role="button"
                  aria-label="remove ${s.label}"
                  title="remove"
                  @click=${(e: Event) => this.#control(e, "hotbar-remove", { id: s.id })}
                  >${unsafeSVG(ICONS.close)}</span
                >`
                : nothing
            }
          </button>`,
        )}
        ${
          this.editing
            ? html`
              ${
                this.full
                  ? nothing
                  : html`<button
                    class="slot tool control"
                    title="add a shortcut"
                    @click=${(e: Event) => this.#control(e, "hotbar-add")}
                  >
                    ${unsafeSVG(ICONS.add)}
                  </button>`
              }
              <button
                class="slot tool control"
                title="done"
                @click=${(e: Event) => this.#control(e, "hotbar-edit", { editing: false })}
              >
                ${unsafeSVG(ICONS.done)}
              </button>
            `
            : nothing
        }
      </div>
    `;
  }
}

customElements.get("mx-hotbar") ?? customElements.define("mx-hotbar", Hotbar);
