/**
 * Styles several components share. Lit components each have their own
 * isolated styles (shadow DOM), so shared rules are written once here and
 * included in each component's `static styles`.
 */
import { css } from "lit";

/** Basics: the identity font, sharp corners, no browser button chrome. */
export const base = css`
  :host {
    font-family: var(--mx-font);
    font-weight: 600;
    color: var(--mx-text);
    -webkit-user-select: none;
    user-select: none;
  }
  :host,
  * {
    border-radius: 0; /* sharp corners, everywhere */
    box-sizing: border-box;
    /* No double-tap or pinch zoom of the page from inside a component (as
       the page's own rule, index.html: touch-action isn't inherited, and
       the page's rule doesn't reach into shadow DOM). Parts that take
       drags say touch-action: none, which wins, being more specific. */
    touch-action: pan-x pan-y;
  }
  button {
    font: inherit;
    border: none;
    padding: 0;
    background: none;
    color: inherit;
    cursor: pointer;
  }
  :focus-visible {
    outline: 2px solid var(--mx-focus);
    outline-offset: 1px;
  }
  /* Ionicons' styling hooks: most icons are solid shapes, a few (like
     "add") are stroked lines that rely on these classes. */
  .ionicon {
    fill: currentColor;
    stroke: currentColor;
  }
  .ionicon-fill-none {
    fill: none;
  }
  .ionicon-stroke-width {
    stroke-width: 32px;
  }
`;

/** A round slider handle: the one round thing, because it's grabbed. */
export const handle = css`
  .handle {
    position: absolute;
    width: 22px;
    height: 22px;
    margin: -11px 0 0 -11px;
    border-radius: 50%;
    box-shadow: var(--mx-handle-shadow);
    pointer-events: none;
  }
`;

/**
 * Send a custom event from `from` that crosses shadow DOM boundaries.
 * Events bubble, so a host listening on a shared ancestor hears every
 * component: names that more than one component could send are prefixed
 * with what they're about (`color-select`, `tile-select`, `layer-select`).
 */
export function emit<T>(from: HTMLElement, name: string, detail?: T) {
  from.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
}
