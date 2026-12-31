/**
 * `<mx-palette>`: the palette's swatches, butted together, the selected one
 * drawn larger and in front of the others with a shadow and no border (the
 * old minxel's design). First comes transparent (index 0: drawing with it
 * erases), last a "+" to add a color. With `editing`, the color editor
 * opens below, for the selected swatch.
 *
 * With `replacing` set to a color's index, the swatches give way to a
 * question: that color is used in the drawing, so what should take its
 * place? The choices are every other color and transparent (which erases
 * it). The host sets `replacing` when asked to remove a color that's in use,
 * and clears it once answered.
 *
 * Properties: `colors` (the listed colors, `{ index, color }`), `active`
 * (the selected index), `editing`, `replacing` (0: not asking), `fixed`
 * (a palette to pick from, not to change: no "+"; e.g. a palette swap's
 * new colors).
 *
 * Events: `color-select` `{ index }`, `add`, the editor's `preview`, `commit`,
 * `revert` and `add-new` (see color-editor.ts), each with `index` added,
 * and for the question, `replace` `{ index, replacement }` or
 * `cancel-replace`.
 */
import { css, html, LitElement, nothing } from "lit";
import { unsafeSVG } from "lit/directives/unsafe-svg.js";
import { cssColor } from "./color";
import "./color-editor";
import { ICONS } from "./icons";
import { base, emit } from "./shared";

export interface Swatch {
  readonly index: number;
  readonly color: number;
}

export class Palette extends LitElement {
  static override properties = {
    colors: { attribute: false },
    active: { type: Number },
    editing: { type: Boolean },
    replacing: { type: Number },
    fixed: { type: Boolean },
    original: { state: true },
  };

  declare colors: readonly Swatch[];
  declare active: number;
  declare editing: boolean;
  declare replacing: number;
  declare fixed: boolean;
  /** The selected color as it was when editing it began: the editor's "was". */
  declare original: number;

  constructor() {
    super();
    this.colors = [];
    this.active = 0;
    this.editing = false;
    this.replacing = 0;
    this.fixed = false;
    this.original = 0;
  }

  #colorOf(index: number) {
    return this.colors.find((s) => s.index === index)?.color ?? 0;
  }

  override willUpdate(changed: Map<string, unknown>) {
    // A new selection, or the editor opening: that color is what "was" means now.
    if (changed.has("active") || (changed.has("editing") && this.editing)) {
      this.original = this.#colorOf(this.active);
    }
  }

  /** Forget the current "was": after a revert or an added color, editing starts afresh. */
  restartEditing() {
    this.original = this.#colorOf(this.active);
  }

  static override styles = [
    base,
    css`
      :host {
        display: block;
      }
      .swatches {
        display: grid;
        grid-template-columns: repeat(6, 1fr);
        padding: 6px;
      }
      .swatch {
        aspect-ratio: 1;
        position: relative;
        transition: transform 80ms;
      }
      .swatch.active {
        transform: scale(1.32);
        z-index: 1;
        box-shadow: 0 1px 1.4mm rgba(0, 0, 0, 0.5);
      }
      .transparent {
        background: repeating-conic-gradient(#bdbdbd 0 25%, #f0f0f0 0 50%) 0 0 / 12px 12px;
      }
      .add {
        background: var(--mx-paper);
        color: var(--mx-slate);
        display: grid;
        place-items: center;
      }
      .add svg {
        width: 20px;
        height: 20px;
      }
      mx-color-editor {
        margin-top: var(--mx-gap);
      }
      .question {
        display: flex;
        align-items: center;
        gap: 6px;
        padding: 6px 8px 0;
        font-size: 13px;
        color: var(--mx-text-strong);
      }
      .question .chip {
        flex: none;
        width: 16px;
        height: 16px;
      }
      .cancel {
        display: block;
        width: 100%;
        padding: 8px;
        font-size: 13px;
        background: var(--mx-title);
        color: var(--mx-text-strong);
      }
    `,
  ];

  #editorEvent(e: CustomEvent<{ color: number }>) {
    // Re-send the editor's event from here, with which swatch it's about.
    e.stopPropagation();
    emit(this, e.type, { index: this.active, color: e.detail.color, original: this.original });
  }

  override render() {
    if (this.replacing !== 0) return this.#renderQuestion();
    const swatch = (index: number, color: number | null, label: string) => html`
      <button
        class="swatch ${color === null ? "transparent" : ""} ${index === this.active ? "active" : ""}"
        style=${color === null ? "" : `background: ${cssColor(color)}`}
        title=${label}
        @click=${() => emit(this, "color-select", { index })}
      ></button>
    `;
    // Only palette colors can be edited (not transparent, and not a removed
    // color the host's pen may be holding).
    const editable = this.editing && this.colors.some((s) => s.index === this.active);
    return html`
      <div class="swatches">
        ${swatch(0, null, "transparent (erases)")}
        ${this.colors.map((s) => swatch(s.index, s.color, cssColor(s.color)))}
        ${
          this.fixed
            ? nothing
            : html`<button class="swatch add" title="add a color" @click=${() => emit(this, "add")}>
              ${unsafeSVG(ICONS.add)}
            </button>`
        }
      </div>
      ${
        editable
          ? html`<mx-color-editor
            .color=${this.#colorOf(this.active)}
            .original=${this.original}
            @preview=${this.#editorEvent}
            @commit=${this.#editorEvent}
            @revert=${this.#editorEvent}
            @add-new=${this.#editorEvent}
          ></mx-color-editor>`
          : nothing
      }
    `;
  }

  /** "Replace this color with…": every other color, and transparent. */
  #renderQuestion() {
    const index = this.replacing;
    const choice = (replacement: number, color: number | null, label: string) => html`
      <button
        class="swatch ${color === null ? "transparent" : ""}"
        style=${color === null ? "" : `background: ${cssColor(color)}`}
        title=${label}
        @click=${() => emit(this, "replace", { index, replacement })}
      ></button>
    `;
    return html`
      <div class="question">
        <span class="chip" style="background: ${cssColor(this.#colorOf(index))}"></span>
        <span>is in the drawing. replace it with:</span>
      </div>
      <div class="swatches">
        ${choice(0, null, "transparent (erases it)")}
        ${this.colors
          .filter((s) => s.index !== index)
          .map((s) => choice(s.index, s.color, cssColor(s.color)))}
      </div>
      <button class="cancel" @click=${() => emit(this, "cancel-replace")}>cancel</button>
    `;
  }
}

customElements.get("mx-palette") ?? customElements.define("mx-palette", Palette);
