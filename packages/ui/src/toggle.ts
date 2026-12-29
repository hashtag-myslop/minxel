/**
 * `<mx-toggle label="pixel grid" on>`: a settings row that switches
 * something on or off: the label, and a small square that fills when on.
 * Tapping anywhere on the row sends `switch` with `{ on }` (the new state).
 */
import { css, html, LitElement } from "lit";
import { base, emit } from "./shared";

export class Toggle extends LitElement {
  static override properties = {
    label: { type: String },
    on: { type: Boolean, reflect: true },
  };

  declare label: string;
  declare on: boolean;

  constructor() {
    super();
    this.label = "";
    this.on = false;
  }

  static override styles = [
    base,
    css`
      :host {
        display: block;
      }
      button {
        display: flex;
        align-items: center;
        justify-content: space-between;
        width: 100%;
        gap: 8px;
        padding: 7px 8px;
        font-size: 14px;
        color: var(--mx-text-strong);
        /* A label too long for one line wraps flush left, as it starts. */
        text-align: left;
      }
      .box {
        flex: none; /* a long label never squeezes the box */
        width: 16px;
        height: 16px;
        box-shadow: inset 0 0 0 2px var(--mx-slate);
      }
      :host([on]) .box {
        background: var(--mx-slate);
        box-shadow: inset 0 0 0 3px var(--mx-sky);
      }
    `,
  ];

  override render() {
    return html`<button
      role="switch"
      aria-checked=${this.on}
      @click=${() => {
        this.on = !this.on;
        emit(this, "switch", { on: this.on });
      }}
    >
      ${this.label}<span class="box"></span>
    </button>`;
  }
}

customElements.get("mx-toggle") ?? customElements.define("mx-toggle", Toggle);
