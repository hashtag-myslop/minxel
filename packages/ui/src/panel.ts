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
 * [cancel] [delete] on a row of their own). The text sits on the panel's
 * translucent glass; the buttons are opaque. It resolves `true` for the answer button and `false` for
 * cancel (or Escape), a new question, `dismiss()`, or the panel closing.
 * While it's up, focus is on "cancel"; afterwards it goes back to what had
 * it before (e.g. the button that asked), so keyboards don't lose their place.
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
  /** The question being asked (in place of the title bar), or null. */
  declare question: Question | null;

  constructor() {
    super();
    this.heading = "";
    this.open = false;
    this.question = null;
  }

  /**
   * Ask `text` in place of the title bar, with buttons "cancel" and `answer`.
   * Resolves whether `answer` was chosen.
   */
  ask(text: string, answer: string): Promise<boolean> {
    this.dismiss(); // a newer question replaces an unanswered one
    this.#returnFocus = focusedElement();
    return new Promise((resolve) => {
      this.question = { text, answer, resolve };
      // Focus "cancel" once it's on screen: the safe answer, and Escape
      // and Return then work right away.
      void this.updateComplete.then(() =>
        this.renderRoot.querySelector<HTMLElement>(".answers button")?.focus(),
      );
    });
  }

  /** What had focus when the question was asked, to give it back after. */
  #returnFocus: HTMLElement | null = null;

  /** Take away an unanswered question (it resolves `false`). */
  dismiss() {
    this.#answer(false);
  }

  #answer(yes: boolean) {
    const question = this.question;
    if (!question) return;
    this.question = null;
    question.resolve(yes);
    // Give focus back once the title bar (and the button that asked) is
    // showing again, if focus was in the question (not if the user has
    // moved on, e.g. tapped the drawing).
    const back = this.#returnFocus;
    this.#returnFocus = null;
    const inQuestion = this.renderRoot.querySelector(".ask")?.contains(focusedElement());
    if (back && inQuestion) void this.updateComplete.then(() => back.focus());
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
      /* A question, in place of the title bar: the text on the panel's
         translucent glass (like every panel body), then the two answers,
         opaque, sharing a row. */
      .ask {
        border-bottom: 1px solid var(--mx-line);
      }
      .ask p {
        margin: 0;
        padding: 9px 10px;
        font-size: 14px;
        line-height: 1.3;
        color: var(--mx-text-strong);
        overflow-wrap: anywhere;
      }
      .answers {
        display: flex;
      }
      .answers button {
        flex: 1;
        padding: 8px;
        font-size: 14px;
        background: var(--mx-title);
        color: var(--mx-text-strong);
      }
      .answers button:active {
        background: var(--mx-sky);
        color: var(--mx-slate);
      }
      .answers .yes {
        background: var(--mx-slate);
        color: var(--mx-sky);
      }
      /* The title bar stays in place (hidden) while asking, so the page's
         slotted buttons keep their state. */
      .hidden {
        display: none;
      }
    `,
  ];

  override render() {
    const q = this.question;
    return html`
      <header class=${q ? "hidden" : ""}>
        <h2>${this.heading}</h2>
        <slot name="actions"></slot>
      </header>
      ${
        q
          ? html`<div
            class="ask"
            role="alertdialog"
            aria-labelledby="question"
            @keydown=${(e: KeyboardEvent) => {
              if (e.key === "Escape") this.#answer(false);
            }}
          >
            <p id="question">${q.text}</p>
            <div class="answers">
              <button @click=${() => this.#answer(false)}>cancel</button>
              <button class="yes" @click=${() => this.#answer(true)}>${q.answer}</button>
            </div>
          </div>`
          : ""
      }
      <slot></slot>
    `;
  }
}

/**
 * The element that has keyboard focus, looking inside components (the
 * document only knows which component holds it, not which of its parts).
 */
function focusedElement(): HTMLElement | null {
  let el: Element | null = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el instanceof HTMLElement && el !== document.body ? el : null;
}

customElements.get("mx-panel") ?? customElements.define("mx-panel", Panel);
