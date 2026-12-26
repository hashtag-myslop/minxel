/**
 * `<mx-panel heading="palette">`: a floating panel, as in the old minxel:
 * an opaque title bar over a translucent body.
 *
 * Slots (where the page's own elements go):
 * - `actions`: buttons in the title bar, after the heading;
 * - the default slot: the panel's contents.
 *
 * **Asking:** `ask(question, answer)` puts a yes/no question in the title
 * bar, in place of the heading and buttons: right where the button that
 * prompted it was tapped (e.g. delete → "delete “Layer 2”?" [cancel]
 * [delete]). It resolves `true` for the answer button and `false` for
 * cancel, a new question, `dismiss()`, or the panel closing.
 */
import { css, html, LitElement } from "lit";
import { base } from "./shared";

/** A question being asked: its text, the "yes" button's label, and how to answer. */
interface Question {
  readonly text: string;
  readonly answer: string;
  readonly resolve: (yes: boolean) => void;
}

export class Panel extends LitElement {
  static override properties = {
    heading: { type: String },
    open: { type: Boolean, reflect: true },
    question: { state: true },
  };

  declare heading: string;
  declare open: boolean;
  /** The question being asked in the title bar, or null. */
  declare question: Question | null;

  constructor() {
    super();
    this.heading = "";
    this.open = false;
    this.question = null;
  }

  /**
   * Ask `text` in the title bar, with buttons "cancel" and `answer`.
   * Resolves whether `answer` was chosen.
   */
  ask(text: string, answer: string): Promise<boolean> {
    this.dismiss(); // a newer question replaces an unanswered one
    return new Promise((resolve) => {
      this.question = { text, answer, resolve };
    });
  }

  /** Take away an unanswered question (it resolves `false`). */
  dismiss() {
    this.#answer(false);
  }

  #answer(yes: boolean) {
    const question = this.question;
    this.question = null;
    question?.resolve(yes);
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
      /* A question: its text, then the two answers as word buttons. */
      .question {
        flex: 1;
        min-width: 0;
        padding: 4px 8px;
        font-size: 13px;
        line-height: 1.25;
        color: var(--mx-text-strong);
        overflow-wrap: anywhere; /* long names wrap; the bar grows to fit */
      }
      .word {
        align-self: stretch;
        padding: 0 10px;
        font-size: 13px;
        color: var(--mx-text-strong);
      }
      .word:active {
        background: var(--mx-sky);
      }
      .word.yes {
        background: var(--mx-slate);
        color: var(--mx-sky);
      }
      /* The heading and buttons stay in place (hidden) while asking, so
         the page's slotted buttons keep their state. */
      .hidden {
        display: none;
      }
    `,
  ];

  override render() {
    const q = this.question;
    return html`
      <header>
        <h2 class=${q ? "hidden" : ""}>${this.heading}</h2>
        <slot name="actions" class=${q ? "hidden" : ""}></slot>
        ${
          q
            ? html`
              <span class="question">${q.text}</span>
              <button class="word" @click=${() => this.#answer(false)}>cancel</button>
              <button class="word yes" @click=${() => this.#answer(true)}>${q.answer}</button>
            `
            : ""
        }
      </header>
      <slot></slot>
    `;
  }
}

customElements.get("mx-panel") ?? customElements.define("mx-panel", Panel);
