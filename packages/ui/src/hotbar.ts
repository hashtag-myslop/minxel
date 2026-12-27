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
 * Style: `--mx-hotbar-max-height` caps the column's height (it scrolls;
 * while editing, dragging a slot near an end scrolls it along).
 *
 * Only the primary button / first finger counts, and one drag at a time.
 * The editing controls are real buttons, so keyboards can use them too.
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

  /** The pending long press: its timer, and where the pointer went down. */
  #press: { timer: number; x: number; y: number } | null = null;
  /** Set when a long press fired, so the click that ends it isn't a tap. */
  #swallowClick = false;
  /** The editing control the latest press began on, if any (see `#control`). */
  #pressedControl: Element | null = null;
  /**
   * The drag in progress: which pointer, and how far (CSS px) the pointer is
   * below the dragged slot's middle. `offset` is null until measured: when a
   * long press starts editing, the bar grows (+ and ✓ appear) and moves
   * under the finger, so the grab is only measured once that has settled.
   */
  #drag: { pointerId: number; offset: number | null } | null = null;
  /** The dragging pointer's latest height on screen (clientY). */
  #lastY = 0;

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
        gap: var(--mx-gap);
        /* A host short on room can cap the height; the slots then scroll. */
        max-height: var(--mx-hotbar-max-height, none);
        overflow-y: auto;
        touch-action: pan-y;
        /* A scrolling box clips what sticks out of it, at its padding edge.
           The ×s overhang each slot's top left corner, so the box gets that
           much padding, cancelled by negative margins so the layout doesn't
           move. Only its contents take pointer events, so the padding
           doesn't cover what's beside it. */
        padding: 6px 0 0 8px;
        margin: -6px 0 0 -8px;
        pointer-events: none;
      }
      .column > * {
        pointer-events: auto;
      }
      .cell {
        position: relative;
        flex: none;
      }
      :host([editing]) .cell {
        touch-action: none; /* while arranging, dragging a slot moves it */
      }
      .cell.dragging {
        z-index: 1;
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
      /* Pictures: on paper, with a slate ring when active. Any shape fits:
         the picture is shrunk (never stretched) to the slot. */
      .slot.image {
        background: var(--mx-paper);
      }
      .slot.image.active {
        box-shadow: inset 0 0 0 2px var(--mx-slate);
      }
      .slot img {
        max-width: 28px;
        max-height: 28px;
        image-rendering: pixelated;
        pointer-events: none;
      }
      /* Editing: slots look movable; the one being dragged lifts. */
      :host([editing]) .slot.use {
        cursor: grab;
      }
      .dragging .slot {
        transform: scale(1.12);
        box-shadow: var(--mx-shadow);
      }
      /* The ×: a 16 px badge on the slot's corner, inside a bigger (22 px)
         invisible button so it's easier to hit. */
      .remove {
        position: absolute;
        top: -6px;
        left: -8px;
        width: 22px;
        height: 22px;
        display: grid;
        place-items: center;
        z-index: 2;
      }
      .remove span {
        width: 16px;
        height: 16px;
        padding: 2px;
        background: var(--mx-ink);
        color: var(--mx-paper);
        display: block;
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

  #tap(e: MouseEvent, id: string) {
    // `detail` 0: a click made by the keyboard (Enter / Space), never the
    // tail of a long press.
    if (this.#swallowClick && e.detail !== 0) {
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

  /**
   * An editing control (×, + or ✓) was tapped: send `name` with `detail`,
   * but only if the press began on this control while editing (or it came
   * from the keyboard, `detail` 0, which has no press to check).
   */
  #control(e: MouseEvent, name: string, detail?: unknown) {
    e.stopPropagation();
    const pressedHere = this.#pressedControl === e.currentTarget || e.detail === 0;
    this.#pressedControl = null;
    if (pressedHere) emit(this, name, detail);
  }

  // ----- pointer handling, on the whole column --------------------------------
  // The handlers sit on the column rather than on each slot: while dragging,
  // the host reorders the slots and Lit moves their elements around, which
  // could cost a slot its pointer capture. The column never moves.

  #down(e: PointerEvent) {
    // The primary button or first finger only, and one drag at a time.
    if (!e.isPrimary || e.button !== 0 || this.#drag) return;
    this.#swallowClick = false;
    // Remember an editing control pressed while editing; the opening long
    // press began before editing, so it never qualifies.
    this.#pressedControl = this.editing ? (e.target as Element).closest(".control") : null;
    const column = e.currentTarget as HTMLElement;
    const id = (e.target as Element).closest<HTMLElement>(".slot.use")?.dataset.id;
    if (!id) return;
    if (this.editing) {
      this.#pickUp(id, column, e.pointerId, e.clientY);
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
        this.#pickUp(id, column, e.pointerId, this.#lastY || e.clientY);
      }, LONG_PRESS_MS),
    };
    this.#lastY = e.clientY;
  }

  /** Start dragging slot `id`, keeping the pointer's events on the column. */
  #pickUp(id: string, column: HTMLElement, pointerId: number, y: number) {
    try {
      // Throws if the pointer is already gone (released during the press).
      column.setPointerCapture(pointerId);
    } catch {
      return;
    }
    this.dragging = id;
    this.#lastY = y;
    this.#drag = { pointerId, offset: null };
    // Measure the grab once this update (and the host's, if editing just
    // started) has been laid out.
    void this.updateComplete.then(() => {
      const slot = this.#slotElements().find((s) => s.dataset.id === id);
      if (!slot || this.#drag?.pointerId !== pointerId) return;
      const box = slot.getBoundingClientRect();
      this.#drag.offset = this.#lastY - (box.top + box.height / 2);
    });
  }

  #slotElements() {
    return [...this.renderRoot.querySelectorAll<HTMLElement>(".slot.use")];
  }

  #move(e: PointerEvent) {
    if (this.#press) {
      this.#lastY = e.clientY;
      const moved = Math.hypot(e.clientX - this.#press.x, e.clientY - this.#press.y);
      if (moved > PRESS_SLOP) this.#cancelPress();
    }
    const drag = this.#drag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    this.#lastY = e.clientY;
    if (drag.offset === null) return; // not measured yet
    // Near either end of a capped (scrolling) bar, scroll along.
    const column = e.currentTarget as HTMLElement;
    const box = column.getBoundingClientRect();
    if (e.clientY < box.top + 12) column.scrollTop -= 8;
    else if (e.clientY > box.bottom - 12) column.scrollTop += 8;
    // Where the dragged slot's middle would be, following the pointer; its
    // new position is how many of the *other* slots have their middle above.
    const y = e.clientY - drag.offset;
    const to = this.#slotElements().filter((s) => {
      if (s.dataset.id === this.dragging) return false;
      const b = s.getBoundingClientRect();
      return b.top + b.height / 2 < y;
    }).length;
    const from = this.slots.findIndex((s) => s.id === this.dragging);
    if (from >= 0 && to !== from) emit(this, "hotbar-move", { id: this.dragging, to });
  }

  #up(e: PointerEvent) {
    this.#cancelPress();
    if (this.#drag && e.pointerId !== this.#drag.pointerId) return;
    this.#drag = null;
    this.dragging = "";
  }

  override willUpdate(changed: Map<string, unknown>) {
    if (changed.has("editing") && !this.editing) {
      // Editing ended: forget presses that belonged to it.
      this.#swallowClick = false;
      this.#pressedControl = null;
      // If focus was on a control that's about to disappear (✓), move it to
      // the first shortcut after this update rather than lose it.
      if (this.renderRoot.querySelector(".control:focus")) {
        void this.updateComplete.then(() => this.#slotElements()[0]?.focus());
      }
    }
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
        @touchmove=${{
          // A long press that started editing then drags: the touch began
          // when the bar still scrolled (touch-action is fixed when a finger
          // lands), so stop the browser scrolling, which would cancel the drag.
          handleEvent: (e: TouchEvent) => {
            if (this.#drag) e.preventDefault();
          },
          passive: false,
        }}
        @contextmenu=${(e: Event) => {
          // A right click (or a platform's long-press menu) edits instead.
          e.preventDefault();
          if (!this.editing) this.#startEditing();
        }}
      >
        ${repeat(
          this.slots,
          (s) => s.id,
          (s) => html`<div class="cell ${s.id === this.dragging ? "dragging" : ""}">
            <button
              class="slot use ${s.image ? "image" : "icon"} ${s.active && !this.editing ? "active" : ""}"
              data-id=${s.id}
              title=${s.label}
              aria-label=${this.editing ? `${s.label} (drag to move)` : s.label}
              aria-pressed=${this.editing ? nothing : String(Boolean(s.active))}
              @click=${(e: MouseEvent) => this.#tap(e, s.id)}
            >
              ${s.image ? html`<img src=${s.image} alt="" />` : s.icon ? unsafeSVG(ICONS[s.icon]) : nothing}
            </button>
            ${
              this.editing
                ? html`<button
                  class="remove control"
                  aria-label="remove ${s.label}"
                  title="remove"
                  @click=${(e: MouseEvent) => this.#control(e, "hotbar-remove", { id: s.id })}
                >
                  <span>${unsafeSVG(ICONS.close)}</span>
                </button>`
                : nothing
            }
          </div>`,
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
                    @click=${(e: MouseEvent) => this.#control(e, "hotbar-add")}
                  >
                    ${unsafeSVG(ICONS.add)}
                  </button>`
              }
              <button
                class="slot tool control"
                title="done"
                @click=${(e: MouseEvent) => this.#control(e, "hotbar-edit", { editing: false })}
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
