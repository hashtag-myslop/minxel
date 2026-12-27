/**
 * `<mx-vslider value="0.5" label="12px">`: a vertical slider for the side
 * bar (brush size, brush rotation). A thin track with a round black handle
 * that has a shadow and no border. `value` runs from 0 (bottom) to 1 (top);
 * the host maps it to sizes or angles. `label` is shown above or below.
 *
 * Dragging sends `slide` with `{ value }` on every move, and `slide-end`
 * when the finger or pen lets go.
 *
 * Its track is 132px long, shrinking (down to 48px) when the slider is in
 * a container too short for it (the side bar pinned beside the brush
 * studio's pad in a short window).
 *
 * The label is also a text field: tapping it brings up the keyboard to type
 * an exact number (the field widens leftward while typing). Return or
 * leaving the field sends `enter` with `{ value }`, the number typed; the
 * host turns it into a slider position. Escape, or anything that isn't a
 * number, changes nothing.
 */
import { css, html, LitElement } from "lit";
import { base, emit, handle } from "./shared";

export class VSlider extends LitElement {
  static override properties = {
    value: { type: Number },
    label: { type: String },
    labelBelow: { type: Boolean, attribute: "label-below" },
  };

  declare value: number;
  declare label: string;
  declare labelBelow: boolean;

  constructor() {
    super();
    this.value = 0;
    this.label = "";
    this.labelBelow = false;
  }

  static override styles = [
    base,
    handle,
    css`
      :host {
        display: flex;
        flex-direction: column;
        align-items: center;
        width: var(--mx-tap);
        min-height: 0; /* may shrink below its content: see .slider */
      }
      .label {
        position: relative;
        width: 100%;
        height: 18px;
      }
      /* The label text, which is an input: looks like plain text until
         tapped, then widens to the left (over the canvas) for typing. */
      input {
        position: absolute;
        right: 0;
        top: 0;
        width: 100%;
        height: 18px;
        padding: 0;
        border: none;
        background: none;
        text-align: center;
        font-family: var(--mx-font-small);
        font-size: 11px;
        font-weight: 500;
        color: var(--mx-text-strong);
        cursor: text;
      }
      input:focus {
        width: 64px;
        padding: 0 4px;
        text-align: right;
        background: var(--mx-paper);
        box-shadow: var(--mx-shadow);
        outline: 2px solid var(--mx-focus);
        z-index: 1;
      }
      .slider {
        position: relative;
        width: 100%;
        flex: 0 1 132px; /* 132px, less if squeezed (never more) */
        min-height: 48px;
        touch-action: none;
        cursor: pointer;
      }
      .track {
        position: absolute;
        left: 50%;
        top: 11px;
        bottom: 11px;
        width: 4px;
        transform: translateX(-50%);
        background: var(--mx-line);
      }
      .handle {
        left: 50%;
        background: var(--mx-ink);
      }
    `,
  ];

  #drag(e: PointerEvent) {
    const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const t = 1 - (e.clientY - box.top - 11) / (box.height - 22);
    this.value = Math.min(1, Math.max(0, t));
    emit(this, "slide", { value: this.value });
  }

  /** The number in the label when typing began (the label minus its unit). */
  #typingFrom = "";

  #focus(e: FocusEvent) {
    const input = e.currentTarget as HTMLInputElement;
    this.#typingFrom = String(Number.parseFloat(this.label));
    input.value = this.#typingFrom;
    input.select();
  }

  #blur(e: FocusEvent) {
    const input = e.currentTarget as HTMLInputElement;
    const typed = input.value.trim();
    input.value = this.label; // back to the label; the host updates it
    if (typed === this.#typingFrom) return;
    const value = Number.parseFloat(typed);
    if (Number.isFinite(value)) emit(this, "enter", { value });
  }

  #key(e: KeyboardEvent) {
    // Keys pressed while an input method (IME) is composing text belong to
    // it: Enter there picks a word. (WebKit can report the committing Enter
    // as keyCode 229 with isComposing false.)
    if (e.isComposing || e.keyCode === 229) return;
    const input = e.currentTarget as HTMLInputElement;
    if (e.key === "Escape") input.value = this.#typingFrom; // = no change
    if (e.key === "Enter" || e.key === "Escape") input.blur();
  }

  override render() {
    const label = html`<div class="label">
      <input
        type="text"
        inputmode="decimal"
        enterkeyhint="done"
        aria-label="type a value"
        .value=${this.label}
        @focus=${this.#focus}
        @blur=${this.#blur}
        @keydown=${this.#key}
      />
    </div>`;
    return html`
      ${this.labelBelow ? "" : label}
      <div
        class="slider"
        @pointerdown=${(e: PointerEvent) => {
          (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
          this.#drag(e);
        }}
        @pointermove=${(e: PointerEvent) => {
          if ((e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId)) this.#drag(e);
        }}
        @lostpointercapture=${() => emit(this, "slide-end")}
      >
        <div class="track"></div>
        <div class="handle" style="top: calc(11px + ${1 - this.value} * (100% - 22px))"></div>
      </div>
      ${this.labelBelow ? label : ""}
    `;
  }
}

customElements.get("mx-vslider") ?? customElements.define("mx-vslider", VSlider);
