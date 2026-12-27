/**
 * `<mx-tiles>`: a grid of tiles butted together, each a small picture and a
 * name, one of them selected. For picking from a library: brushes (the
 * picture is a stroke made with the brush), tips (the tip's shape), and
 * later textures. The host draws the pictures (with the real engine) and
 * hands them over as image URLs, so the same picture can show in several
 * places at once.
 *
 * Properties: `tiles` (`{ id, label, image }`), `active` (the selected id),
 * `columns` (default 3). Style: `--mx-tile-image` sets the pictures'
 * height (default 30px; wide pictures want one column and more height);
 * `--mx-tile-columns` overrides `columns` (so a layout can change it);
 * `--mx-tile-label-lines` (default 1) and `--mx-tile-label-size` (default
 * 12px) give names more room (textures: names tell near-alike patterns
 * apart). A name too long still ends in "…"; its tile's tooltip has it all.
 *
 * Event: `tile-select` `{ id }`.
 */
import { css, html, LitElement } from "lit";
import { base, emit } from "./shared";

export interface Tile {
  readonly id: string;
  readonly label: string;
  /** A picture URL (e.g. a canvas's `toDataURL()`), shown pixelated. */
  readonly image?: string;
}

export class Tiles extends LitElement {
  static override properties = {
    tiles: { attribute: false },
    active: { type: String },
    columns: { type: Number },
  };

  declare tiles: readonly Tile[];
  declare active: string;
  declare columns: number;

  constructor() {
    super();
    this.tiles = [];
    this.active = "";
    this.columns = 3;
  }

  static override styles = [
    base,
    css`
      :host {
        display: block;
      }
      /* Tiles stand apart by a space showing the glass behind (also where
         a last row isn't full). */
      .tiles {
        display: grid;
        gap: var(--mx-gap);
        padding: var(--mx-gap);
      }
      .tile {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 2px;
        min-width: 0;
        padding: 4px 2px 3px;
        background: var(--mx-paper);
        font-size: 12px;
        color: var(--mx-text);
      }
      .tile.active {
        background: var(--mx-sky);
        color: var(--mx-slate);
      }
      /* The name: up to --mx-tile-label-lines lines, then "…". Every tile
         keeps room for all its lines, so a row's pictures line up, and a
         shorter name sits in the middle of that room (owner). The outer
         box centers; the inner one clamps (line clamping needs its own
         display, so it can't also center). */
      .label {
        --lines: var(--mx-tile-label-lines, 1);
        max-width: 100%;
        font-size: var(--mx-tile-label-size, 12px);
        line-height: 1.2;
        min-height: calc(var(--lines) * 1.2em);
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .label span {
        max-width: 100%;
        text-align: center;
        overflow-wrap: anywhere; /* a long word breaks rather than vanishing */
        display: -webkit-box;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: var(--lines);
        line-clamp: var(--lines);
        overflow: hidden;
      }
      /* Pictures are pixel art: enlarged 2×, never blurred, any shape fits. */
      img {
        height: var(--mx-tile-image, 30px);
        max-width: 100%;
        object-fit: contain;
        image-rendering: pixelated;
      }
      .blank {
        height: var(--mx-tile-image, 30px);
      }
    `,
  ];

  override render() {
    return html`
      <div class="tiles" style="grid-template-columns: repeat(var(--mx-tile-columns, ${this.columns}), 1fr)">
        ${this.tiles.map(
          (t) => html`<button
            class="tile ${t.id === this.active ? "active" : ""}"
            aria-pressed=${String(t.id === this.active)}
            title=${t.label}
            @click=${() => emit(this, "tile-select", { id: t.id })}
          >
            ${t.image ? html`<img src=${t.image} alt="" />` : html`<div class="blank"></div>`}
            <span class="label"><span>${t.label}</span></span>
          </button>`,
        )}
      </div>
    `;
  }
}

customElements.get("mx-tiles") ?? customElements.define("mx-tiles", Tiles);
