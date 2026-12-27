/**
 * `<mx-panel heading="palette">`: a floating panel, as in the old minxel:
 * an opaque title bar over a translucent body.
 *
 * Slots (where the page's own elements go):
 * - `actions`: buttons in the title bar, after the heading;
 * - the default slot: the panel's contents.
 *
 * **Asking:** `ask(question, answer)` puts a yes/no question at the top of
 * the panel, in place of the title bar: right where the button that
 * prompted it was tapped (e.g. delete → "delete “Layer 2”?", then
 * [cancel] [delete] on a row of their own). The title bar is an
 * `<mx-ask>` (ask.ts), which does the asking; closing the panel cancels
 * the question.
 */
import { css, html, LitElement } from "lit";
import type { Ask } from "./ask";
import "./ask";
import { base } from "./shared";

export class Panel extends LitElement {
  static override properties = {
    heading: { type: String },
    open: { type: Boolean, reflect: true },
  };

  declare heading: string;
  declare open: boolean;

  constructor() {
    super();
    this.heading = "";
    this.open = false;
  }

  /** The title bar's asker (rendered on first update). */
  get #asker(): Ask | null {
    return this.renderRoot?.querySelector("mx-ask") ?? null;
  }

  /**
   * Ask `text` in place of the title bar, with buttons "cancel" and `answer`.
   * Resolves whether `answer` was chosen (false if the panel hasn't drawn yet).
   */
  ask(text: string, answer: string): Promise<boolean> {
    return this.#asker?.ask(text, answer) ?? Promise.resolve(false);
  }

  /** Take away an unanswered question (it resolves `false`). */
  dismiss() {
    this.#asker?.dismiss();
  }

  override willUpdate(changed: Map<string, unknown>) {
    // Closing the panel cancels its question.
    if (changed.has("open") && !this.open) this.dismiss();
  }

  static override styles = [
    base,
    css`
      :host {
        display: none;
        flex-direction: column;
        background: var(--mx-glass);
        box-shadow: var(--mx-shadow);
        outline: 0.5px solid var(--mx-edge);
        overflow: auto; /* the host sets max-height: it knows its own layout */
      }
      :host([open]) {
        display: flex;
      }
      mx-ask {
        flex: none;
      }
      header {
        display: flex;
        align-items: center;
        background: var(--mx-title);
        /* Forward of the panel's contents (they scroll under it). */
        position: relative;
        z-index: 1;
        box-shadow: var(--mx-raise);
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
      <mx-ask>
        <header>
          <h2>${this.heading}</h2>
          <slot name="actions"></slot>
        </header>
      </mx-ask>
      <slot></slot>
    `;
  }
}

customElements.get("mx-panel") ?? customElements.define("mx-panel", Panel);
