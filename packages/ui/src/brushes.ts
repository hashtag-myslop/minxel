/**
 * `<mx-brushes>`: the brush presets as tiles butted together, each showing
 * a stroke drawn with it (the host draws the previews, with the real brush
 * engine), and the brush's "pixel perfect" setting below.
 *
 * Properties: `brushes` (`{ name, preview }`, `preview` a canvas or null),
 * `active` (the selected name), `pixelPerfect`.
 *
 * Events: `brush-select` `{ name }`, `pixel-perfect` `{ on }`.
 */
import { css, html, LitElement } from "lit";
import "./toggle";
import { base, emit } from "./shared";

export interface BrushTile {
  readonly name: string;
  /** A small canvas showing a stroke with this brush, shown enlarged. */
  readonly preview: HTMLCanvasElement | null;
}

export class Brushes extends LitElement {
  static override properties = {
    brushes: { attribute: false },
    active: { type: String },
    pixelPerfect: { type: Boolean, attribute: "pixel-perfect" },
  };

  declare brushes: readonly BrushTile[];
  declare active: string;
  declare pixelPerfect: boolean;

  constructor() {
    super();
    this.brushes = [];
    this.active = "";
    this.pixelPerfect = true;
  }

  static override styles = [
    base,
    css`
      :host {
        display: block;
      }
      .tiles {
        display: grid;
        grid-template-columns: repeat(3, 1fr);
        gap: 1px;
        background: var(--mx-line);
        border-bottom: 1px solid var(--mx-line);
      }
      .tile {
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 1px;
        padding: 4px 2px 3px;
        background: var(--mx-alt);
        font-size: 12px;
        color: var(--mx-text);
      }
      .tile.active {
        background: var(--mx-sky);
        color: var(--mx-slate);
      }
      canvas {
        width: 72px;
        height: 30px;
        image-rendering: pixelated;
      }
    `,
  ];

  override render() {
    return html`
      <div class="tiles">
        ${this.brushes.map(
          (b) => html`<button
            class="tile ${b.name === this.active ? "active" : ""}"
            @click=${() => emit(this, "brush-select", { name: b.name })}
          >
            ${b.preview ?? html`<canvas></canvas>`} ${b.name}
          </button>`,
        )}
      </div>
      <mx-toggle
        label="pixel perfect"
        .on=${this.pixelPerfect}
        @switch=${(e: CustomEvent<{ on: boolean }>) => {
          e.stopPropagation();
          emit(this, "pixel-perfect", { on: e.detail.on });
        }}
      ></mx-toggle>
    `;
  }
}

customElements.get("mx-brushes") ?? customElements.define("mx-brushes", Brushes);
