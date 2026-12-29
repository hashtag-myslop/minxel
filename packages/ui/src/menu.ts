/**
 * `<mx-menu>`: a list of actions, rows butted together with hairlines
 * between them. A row can offer `choices` (e.g. export scales), shown as
 * small buttons at its end.
 *
 * Property: `items` (`{ id, label, icon?, image?, choices?, section? }`;
 * `image` is a picture URL shown in place of an icon, e.g. a brush stroke).
 * Items may be sorted into **sections**: each item names its own, and a
 * small heading shows wherever the section changes from the item before.
 * (So the host lists a section's items together; items without one have
 * no heading, as in a plain menu.)
 * Event: `choose` `{ id, choice? }` (`choice` when a choice button was tapped).
 */
import { css, html, LitElement, nothing } from "lit";
import { unsafeSVG } from "lit/directives/unsafe-svg.js";
import { ICONS, type IconName } from "./icons";
import { base, emit } from "./shared";

export interface MenuItem {
  readonly id: string;
  readonly label: string;
  readonly icon?: IconName;
  readonly image?: string;
  readonly choices?: readonly string[];
  /** The heading this item sits under (see the class docs). */
  readonly section?: string;
}

export class Menu extends LitElement {
  static override properties = {
    items: { attribute: false },
  };

  declare items: readonly MenuItem[];

  constructor() {
    super();
    this.items = [];
  }

  static override styles = [
    base,
    css`
      /* Entries, and an entry's choices, stand apart by a space showing
         the panel's glass. */
      :host {
        display: flex;
        flex-direction: column;
        gap: var(--mx-gap);
        padding: var(--mx-gap);
      }
      .row {
        display: flex;
        align-items: stretch;
        gap: var(--mx-gap);
      }
      .main,
      .choice {
        background: var(--mx-paper);
      }
      .main {
        flex: 1;
        display: flex;
        align-items: center;
        gap: 8px;
        padding: 7px 8px;
        font-size: 14px;
        color: var(--mx-text-strong);
        text-align: left;
      }
      .main img {
        /* Shrunk to fit, never stretched: any picture shape works. */
        max-width: 36px;
        max-height: 20px;
        image-rendering: pixelated;
        flex: none;
      }
      .main svg {
        width: 18px;
        height: 18px;
        color: var(--mx-slate);
        flex: none;
      }
      .choice {
        min-width: 30px;
        padding: 0 4px;
        font-family: var(--mx-font-small);
        font-size: 12px;
        color: var(--mx-slate);
      }
      button:active {
        background: var(--mx-sky);
      }
      /* A section's heading: small and quiet, on the glass between rows,
         with a little more room above it than between rows (none above
         the first). */
      h3 {
        margin: 6px 2px 0;
        font-family: var(--mx-font-small);
        font-size: 11px;
        font-weight: 700;
        color: var(--mx-slate);
      }
      h3:first-child {
        margin-top: 0;
      }
    `,
  ];

  override render() {
    return html`${this.items.map(
      (item, i) => html`${
        item.section !== undefined && item.section !== this.items[i - 1]?.section
          ? html`<h3>${item.section}</h3>`
          : nothing
      }<div class="row">
        <button class="main" @click=${() => emit(this, "choose", { id: item.id })}>
          ${item.image ? html`<img src=${item.image} alt="" />` : item.icon ? unsafeSVG(ICONS[item.icon]) : nothing}${item.label}
        </button>
        ${(item.choices ?? []).map(
          (choice) =>
            html`<button class="choice" @click=${() => emit(this, "choose", { id: item.id, choice })}>${choice}</button>`,
        )}
      </div>`,
    )}`;
  }
}

customElements.get("mx-menu") ?? customElements.define("mx-menu", Menu);
