/**
 * `<mx-range label="spacing" min="0.01" max="10" log>`: a horizontal slider
 * for a number setting, in the color editor's style: the label above on
 * the left, the value above on the right, a slim bar with a round handle.
 *
 * Unlike the side bar's sliders it knows its own scale: `min`, `max`,
 * `step` (values snap to it), and `log` for settings that span orders of
 * magnitude (each bit of travel multiplies the value by the same factor,
 * so small values keep their precision). `unit` follows the shown value
 * (e.g. "px", "°"); `digits` is how many decimals it shows. `ticks` marks
 * each step on the bar, when there are few enough steps to tell apart
 * (MAX_TICKS), so it's plain the handle jumps between them (owner: a
 * small texture's offsets).
 *
 * The value is a text field too: tap it and type an exact number (clamped
 * to min–max; Escape keeps the old one).
 *
 * Events: `range-input` `{ value }` on every move of a drag, then
 * `range-change` `{ value }` when it ends (or a typed value is entered), so
 * hosts can preview cheaply and commit once.
 */
import { css, html, LitElement } from "lit";
import { base, emit, handle } from "./shared";

/** `ticks` marks at most this many steps; more would blur into a band. */
const MAX_TICKS = 33;

export class Range extends LitElement {
  static override properties = {
    label: { type: String },
    value: { type: Number },
    min: { type: Number },
    max: { type: Number },
    step: { type: Number },
    log: { type: Boolean },
    unit: { type: String },
    digits: { type: Number },
    ticks: { type: Boolean },
    disabled: { type: Boolean, reflect: true },
  };

  declare label: string;
  declare value: number;
  declare min: number;
  declare max: number;
  /** Values snap to multiples of this (0: no snapping). */
  declare step: number;
  declare log: boolean;
  declare unit: string;
  declare digits: number;
  /** Mark each step on the bar (linear scales, up to MAX_TICKS steps). */
  declare ticks: boolean;
  declare disabled: boolean;

  constructor() {
    super();
    this.label = "";
    this.value = 0;
    this.min = 0;
    this.max = 1;
    this.step = 0;
    this.log = false;
    this.unit = "";
    this.digits = 0;
    this.ticks = false;
    this.disabled = false;
  }

  static override styles = [
    base,
    handle,
    css`
      :host {
        display: block;
        padding-top: 3px;
      }
      :host([disabled]) {
        opacity: 0.4;
        pointer-events: none;
      }
      .top {
        display: flex;
        align-items: baseline;
        justify-content: space-between;
        padding: 0 6px;
        font-size: 12px;
      }
      input {
        width: 64px;
        padding: 0;
        border: none;
        background: none;
        text-align: right;
        font-family: var(--mx-font-small);
        font-size: 12px;
        font-weight: 500;
        color: var(--mx-text-strong);
      }
      input:focus {
        background: var(--mx-paper);
        outline: 2px solid var(--mx-focus);
      }
      .bar {
        position: relative;
        height: 22px;
        touch-action: none;
        cursor: pointer;
      }
      /* The track runs edge to edge (as the color editor's bars do); the
         handle travels 11px in from each end, so it never overhangs. */
      .track {
        position: absolute;
        left: 0;
        right: 0;
        top: 50%;
        height: 4px;
        transform: translateY(-50%);
        background: var(--mx-line);
      }
      .handle {
        top: 50%;
        background: var(--mx-ink);
      }
      /* A step's mark: a short line across the track, under the handle. */
      .tick {
        position: absolute;
        top: 50%;
        width: 2px;
        height: 10px;
        transform: translate(-50%, -50%);
        background: var(--mx-line);
        pointer-events: none;
      }
    `,
  ];

  // ----- value ↔ position ----------------------------------------------------

  /** Where `value` sits along the bar, 0 to 1. */
  #position(value: number): number {
    const { min, max } = this;
    if (max <= min) return 0;
    const v = Math.min(max, Math.max(min, value));
    if (this.log && min > 0) return Math.log(v / min) / Math.log(max / min);
    return (v - min) / (max - min);
  }

  /** The value at position `t` (0 to 1) along the bar, snapped to `step`. */
  #valueAt(t: number): number {
    const { min, max } = this;
    const raw = this.log && min > 0 ? min * (max / min) ** t : min + t * (max - min);
    return this.#clean(raw);
  }

  /** Clamp to min–max and snap to `step`. */
  #clean(value: number): number {
    const snapped = this.step > 0 ? Math.round(value / this.step) * this.step : value;
    // Snapping can produce float noise (0.30000000000000004): round it off.
    const tidy = Number(snapped.toFixed(10));
    return Math.min(this.max, Math.max(this.min, tidy));
  }

  /** Where each step's tick goes (0 to 1), or none if not wanted or too many. */
  #tickPositions(): number[] {
    const { min, max, step } = this;
    if (!this.ticks || this.log || step <= 0 || max <= min) return [];
    const count = Math.round((max - min) / step) + 1;
    if (count > MAX_TICKS) return [];
    return Array.from({ length: count }, (_, i) => i / (count - 1));
  }

  #shown(): string {
    return `${this.value.toFixed(this.digits)}${this.unit}`;
  }

  // ----- dragging -------------------------------------------------------------

  #drag(e: PointerEvent) {
    const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const t = Math.min(1, Math.max(0, (e.clientX - box.left - 11) / (box.width - 22)));
    const value = this.#valueAt(t);
    if (value !== this.value) {
      this.value = value;
      emit(this, "range-input", { value });
    }
  }

  // ----- typing ---------------------------------------------------------------

  #typingFrom = "";

  #focus(e: FocusEvent) {
    const input = e.currentTarget as HTMLInputElement;
    this.#typingFrom = this.value.toFixed(this.digits);
    input.value = this.#typingFrom;
    input.select();
  }

  #blur(e: FocusEvent) {
    const input = e.currentTarget as HTMLInputElement;
    const typed = input.value.trim();
    input.value = this.#shown();
    if (typed === this.#typingFrom) return;
    const parsed = Number.parseFloat(typed);
    if (!Number.isFinite(parsed)) return;
    this.value = this.#clean(parsed);
    input.value = this.#shown();
    emit(this, "range-change", { value: this.value });
  }

  #key(e: KeyboardEvent) {
    // Keys pressed while an input method is composing belong to it.
    if (e.isComposing || e.keyCode === 229) return;
    const input = e.currentTarget as HTMLInputElement;
    if (e.key === "Escape") input.value = this.#typingFrom; // = no change
    if (e.key === "Enter" || e.key === "Escape") input.blur();
  }

  override render() {
    return html`
      <div class="top">
        <span>${this.label}</span>
        <input
          type="text"
          inputmode="decimal"
          enterkeyhint="done"
          aria-label="${this.label} (type a value)"
          .value=${this.#shown()}
          @focus=${this.#focus}
          @blur=${this.#blur}
          @keydown=${this.#key}
        />
      </div>
      <div
        class="bar"
        @pointerdown=${(e: PointerEvent) => {
          if (!e.isPrimary) return;
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
          this.#drag(e);
        }}
        @pointermove=${(e: PointerEvent) => {
          if ((e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId)) this.#drag(e);
        }}
        @lostpointercapture=${() => emit(this, "range-change", { value: this.value })}
      >
        <div class="track"></div>
        ${this.#tickPositions().map(
          (t) => html`<div class="tick" style="left: calc(11px + ${t} * (100% - 22px))"></div>`,
        )}
        <div
          class="handle"
          style="left: calc(11px + ${this.#position(this.value)} * (100% - 22px))"
        ></div>
      </div>
    `;
  }
}

customElements.get("mx-range") ?? customElements.define("mx-range", Range);
