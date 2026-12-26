/**
 * `<mx-vslider value="0.5" label="12px">`: a vertical slider for the side
 * bar (brush size, brush rotation). A thin track with a round black handle
 * that has a shadow and no border. `value` runs from 0 (bottom) to 1 (top);
 * the host maps it to sizes or angles. `label` is shown above or below.
 *
 * Dragging sends `slide` with `{ value }` on every move, and `slide-end`
 * when the finger or pen lets go.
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
      }
      .label {
        font-family: var(--mx-font-small);
        font-size: 11px;
        font-weight: 500;
        color: var(--mx-text-strong);
        line-height: 18px;
      }
      .slider {
        position: relative;
        width: 100%;
        height: 132px;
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

  override render() {
    const label = html`<div class="label">${this.label}</div>`;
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
