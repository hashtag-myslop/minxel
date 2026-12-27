/**
 * `<mx-ask>`: a row (its contents: the default slot) that can ask a yes/no
 * question in its own place, right where the button that prompted it was
 * tapped (owner: a delete's confirmation on the delete button's row).
 * E.g. a row with a trash can → "delete “Layer 2”?", then [cancel] [delete]
 * on a row of their own. `<mx-panel>` asks this way in place of its title
 * bar; the brush studio in place of its list toolbars.
 *
 * `ask(question, answer)` resolves `true` for the answer button and `false`
 * for cancel (or Escape), a newer question, or `dismiss()`. The question's
 * text sits on whatever is behind (a panel's translucent glass); the
 * buttons are opaque. While it's up, focus is on "cancel"; afterwards it
 * goes back to what had it before (e.g. the button that asked), so
 * keyboards don't lose their place.
 *
 * The row's contents stay in place (hidden) while asking, so their state
 * (a button's disabled, say) is kept.
 */
import { css, html, LitElement } from "lit";
import { base } from "./shared";

/** A question being asked: its text, the "yes" button's label, and how to answer. */
interface Question {
  readonly text: string;
  readonly answer: string;
  readonly resolve: (yes: boolean) => void;
}

export class Ask extends LitElement {
  static override properties = {
    question: { state: true },
  };

  /** The question being asked (in place of the row), or null. */
  declare question: Question | null;

  constructor() {
    super();
    this.question = null;
  }

  /**
   * Ask `text` in place of the row, with buttons "cancel" and `answer`.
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
    // Give focus back once the row (and the button that asked) is showing
    // again, if focus was in the question (not if the user has moved on,
    // e.g. tapped the drawing).
    const back = this.#returnFocus;
    this.#returnFocus = null;
    const inQuestion = this.renderRoot.querySelector(".ask")?.contains(focusedElement());
    if (back && inQuestion) void this.updateComplete.then(() => back.focus());
  }

  static override styles = [
    base,
    css`
      :host {
        display: block;
      }
      /* The question: its text, then the two answers sharing a row, the
         whole standing forward like the title bar it replaces. */
      .ask {
        position: relative;
        z-index: 1;
        box-shadow: var(--mx-raise);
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
        gap: var(--mx-gap);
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
      .hidden {
        display: none;
      }
    `,
  ];

  override render() {
    const q = this.question;
    return html`
      <div class=${q ? "hidden" : ""}><slot></slot></div>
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

customElements.get("mx-ask") ?? customElements.define("mx-ask", Ask);
