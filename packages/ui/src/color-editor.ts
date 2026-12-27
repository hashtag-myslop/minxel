/**
 * `<mx-color-editor>`: edits one palette color, after the standalone
 * minxel's editor: a "was / now" strip, then hue, saturation and value bars
 * across the whole panel (labels above, slim bars, handles overhanging
 * them, each handle showing the color being made), then "revert" and "add
 * as new".
 *
 * Properties: `color` (the color now) and `original` (before editing).
 *
 * Events, all with `{ color }`:
 * - `preview`: on every move while dragging. The host shows it (minxel's
 *   point: the drawing recolors live) without recording anything yet;
 * - `commit`: when the drag ends (lifted, or cancelled by the browser, e.g.
 *   palm rejection): record it (one undo step per drag);
 * - `revert`: put the color back to `original` (also: tapping "was");
 * - `add-new`: keep the original color as it was and add `color` as a new
 *   swatch. (Unlike the standalone minxel, which kept the edit: owner's
 *   call, docs/ui-design.md.)
 */
import { css, html, LitElement } from "lit";
import { cssColor, fromHsv, type Hsv, toHsv } from "./color";
import { base, emit, handle } from "./shared";

const BARS = [
  { key: 0, label: "hue" },
  { key: 1, label: "saturation" },
  { key: 2, label: "value" },
] as const;

export class ColorEditor extends LitElement {
  static override properties = {
    color: { type: Number },
    original: { type: Number },
    hsv: { state: true },
  };

  declare color: number;
  declare original: number;
  /** The sliders' own hue / saturation / value (see color.ts for why). */
  declare hsv: Hsv;
  /** The last color these sliders made: if `color` changes to anything else, re-read it. */
  #made = -1;

  constructor() {
    super();
    this.color = 0;
    this.original = 0;
    this.hsv = [0, 0, 0];
  }

  override willUpdate(changed: Map<string, unknown>) {
    if (changed.has("color") && this.color !== this.#made) {
      this.hsv = toHsv(this.color);
      this.#made = this.color;
    }
  }

  static override styles = [
    base,
    handle,
    css`
      :host {
        display: flex;
        flex-direction: column;
      }
      .was-now {
        display: grid;
        grid-template-columns: 1fr 1fr;
        height: 30px;
      }
      .was-now > * {
        display: flex;
        align-items: flex-end;
        padding: 2px 5px;
        font-size: 12px;
        color: #fff;
        text-shadow: 0 0 2px rgba(0, 0, 0, 0.75);
      }
      .label {
        font-size: 12px;
        padding: 3px 6px 0;
      }
      /* The bars and their labels: an opaque sheet on the panel's glass
         (they carry information), set in from the sides; bars run to its
         edges. Slim bars, thick enough to read the colors on; handles
         overhang them. */
      .sliders {
        background: var(--mx-paper);
        margin: 0 var(--mx-sheet-side);
        padding-bottom: 2px;
      }
      .bar {
        position: relative;
        height: 12px;
        margin: 6px 0;
        touch-action: none;
        cursor: pointer;
      }
      .handle {
        top: 50%;
      }
      .actions {
        display: grid;
        grid-template-columns: 1fr 1fr;
        gap: var(--mx-gap);
        padding: var(--mx-gap);
      }
      .actions button {
        padding: 7px 4px;
        background: var(--mx-paper);
        font-size: 13px;
        color: var(--mx-text-strong);
      }
      .actions button:active {
        background: var(--mx-sky);
      }
    `,
  ];

  /** The gradient each bar shows, for the current hue / saturation / value. */
  #gradient(key: 0 | 1 | 2) {
    const [h, s, v] = this.hsv;
    if (key === 0) return "linear-gradient(90deg, #f00, #ff0, #0f0, #0ff, #00f, #f0f, #f00)";
    if (key === 1) {
      return `linear-gradient(90deg, ${cssColor(fromHsv([h, 0, v]))}, ${cssColor(fromHsv([h, 1, v]))})`;
    }
    return `linear-gradient(90deg, #000, ${cssColor(fromHsv([h, s, 1]))})`;
  }

  #drag(e: PointerEvent, key: 0 | 1 | 2) {
    const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
    const t = Math.min(1, Math.max(0, (e.clientX - box.left - 11) / (box.width - 22)));
    const next = [...this.hsv] as [number, number, number];
    next[key] = t;
    this.hsv = next;
    this.#made = fromHsv(next);
    this.color = this.#made;
    emit(this, "preview", { color: this.color });
  }

  override render() {
    const now = cssColor(this.color);
    return html`
      <div class="was-now">
        <button
          style="background: ${cssColor(this.original)}"
          title="revert to this"
          @click=${() => emit(this, "revert", { color: this.original })}
        >
          was
        </button>
        <div style="background: ${now}">now</div>
      </div>
      <div class="sliders">
        ${BARS.map(
          ({ key, label }) => html`
            <div class="label">${label}</div>
            <div
              class="bar"
              style="background: ${this.#gradient(key)}"
              @pointerdown=${(e: PointerEvent) => {
                (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
                this.#drag(e, key);
              }}
              @pointermove=${(e: PointerEvent) => {
                if ((e.currentTarget as HTMLElement).hasPointerCapture(e.pointerId))
                  this.#drag(e, key);
              }}
              @lostpointercapture=${() => emit(this, "commit", { color: this.color })}
            >
              <div
                class="handle"
                style="left: calc(11px + ${this.hsv[key]} * (100% - 22px)); background: ${now}"
              ></div>
            </div>
          `,
        )}
      </div>
      <div class="actions">
        <button title="put the color back as it was" @click=${() => emit(this, "revert", { color: this.original })}>
          revert
        </button>
        <button
          title="keep the old color; add this one as a new swatch"
          @click=${() => emit(this, "add-new", { color: this.color })}
        >
          add as new
        </button>
      </div>
    `;
  }
}

customElements.get("mx-color-editor") ?? customElements.define("mx-color-editor", ColorEditor);
