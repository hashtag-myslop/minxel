/**
 * `<mx-icon-button icon="brush" label="brushes">`: a square button showing
 * one icon. Slate with a sky glyph; `active` swaps the two (the old
 * minxel's look). `quiet` drops the background (for buttons inside panels).
 * `toggle` marks an on/off button (eyedropper, edit color…): screen readers then
 * hear whether it's on. Plain actions leave it off.
 *
 * Lit basics, as used by every component in this package:
 * - `static properties` lists the attributes/properties the element reacts
 *   to; setting one re-renders it. (Declared with `declare` so the class
 *   field doesn't hide Lit's own property.)
 * - `render()` returns the element's contents as an `html` template; Lit
 *   updates only what changed.
 * - `static styles` are scoped to this element (shadow DOM).
 */
import { css, html, LitElement, nothing } from "lit";
import { unsafeSVG } from "lit/directives/unsafe-svg.js";
import { ICONS, type IconName } from "./icons";
import { base } from "./shared";

export class IconButton extends LitElement {
  static override properties = {
    icon: { type: String },
    label: { type: String },
    active: { type: Boolean, reflect: true },
    quiet: { type: Boolean, reflect: true },
    toggle: { type: Boolean },
  };

  declare icon: IconName;
  /** Read aloud by screen readers, and shown as a tooltip. */
  declare label: string;
  declare active: boolean;
  declare quiet: boolean;
  declare toggle: boolean;

  constructor() {
    super();
    this.icon = "brush";
    this.label = "";
    this.active = false;
    this.quiet = false;
    this.toggle = false;
  }

  static override styles = [
    base,
    css`
      :host {
        display: block;
        width: var(--mx-tap);
        height: var(--mx-tap);
        flex: none;
      }
      button {
        width: 100%;
        height: 100%;
        padding: 20%;
        display: grid;
        place-items: center;
        background: var(--mx-slate);
        color: var(--mx-sky);
      }
      :host([quiet]) button {
        background: transparent;
        color: var(--mx-slate);
      }
      :host([active]) button,
      button:active {
        background: var(--mx-sky);
        color: var(--mx-slate);
      }
      svg {
        width: 100%;
        height: 100%;
      }
    `,
  ];

  override render() {
    // The icon's SVG markup comes from our own icon set (icons.ts), never from users.
    // aria-pressed only on toggles: on a plain action it would announce a
    // "not pressed" state that means nothing.
    const pressed = this.toggle ? String(this.active) : nothing;
    return html`<button aria-label=${this.label} title=${this.label} aria-pressed=${pressed}>
      ${unsafeSVG(ICONS[this.icon])}
    </button>`;
  }
}

customElements.get("mx-icon-button") ?? customElements.define("mx-icon-button", IconButton);
