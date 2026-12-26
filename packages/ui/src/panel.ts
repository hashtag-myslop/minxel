/**
 * `<mx-panel heading="palette" pinnable>`: a floating panel, as in the old
 * minxel: an opaque title bar over a translucent body.
 *
 * Slots (where the page's own elements go):
 * - `actions`: buttons in the title bar, before the pin;
 * - the default slot: the panel's contents.
 *
 * `pinnable` adds a pin button; pinned panels stay open when others open or
 * the drawing is tapped (see PanelGroup). Toggling it sends `pin-change`
 * with `{ pinned }`.
 */
import { css, html, LitElement, nothing } from "lit";
import "./icon-button";
import { base, emit } from "./shared";

export class Panel extends LitElement {
  static override properties = {
    heading: { type: String },
    pinnable: { type: Boolean },
    pinned: { type: Boolean, reflect: true },
    open: { type: Boolean, reflect: true },
  };

  declare heading: string;
  declare pinnable: boolean;
  declare pinned: boolean;
  declare open: boolean;

  constructor() {
    super();
    this.heading = "";
    this.pinnable = false;
    this.pinned = false;
    this.open = false;
  }

  static override styles = [
    base,
    css`
      :host {
        display: none;
        flex-direction: column;
        background: var(--mx-glass);
        box-shadow: var(--mx-shadow);
        overflow: auto; /* the host sets max-height: it knows its own layout */
      }
      :host([open]) {
        display: flex;
      }
      header {
        display: flex;
        align-items: center;
        background: var(--mx-title);
        border-bottom: 1px solid var(--mx-line);
        --mx-tap: 30px;
        /* The same height with or without buttons in it. */
        min-height: var(--mx-tap);
      }
      h2 {
        flex: 1;
        margin: 0;
        padding: 0 8px;
        font-size: 14px;
        font-weight: 700;
        color: var(--mx-text-strong);
      }
    `,
  ];

  override render() {
    return html`
      <header>
        <h2>${this.heading}</h2>
        <slot name="actions"></slot>
        ${
          this.pinnable
            ? html`<mx-icon-button
              icon="pin"
              quiet
              toggle
              label=${this.pinned ? "unpin" : "keep open"}
              ?active=${this.pinned}
              @click=${() => {
                this.pinned = !this.pinned;
                emit(this, "pin-change", { pinned: this.pinned });
              }}
            ></mx-icon-button>`
            : nothing
        }
      </header>
      <slot></slot>
    `;
  }
}

customElements.get("mx-panel") ?? customElements.define("mx-panel", Panel);
