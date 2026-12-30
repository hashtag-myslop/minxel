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
    /* No double-tap zoom of the page from inside a component (as the
       page's own rule, index.html: touch-action isn't inherited, and the
       page's rule doesn't reach into shadow DOM). Pinch stays, to undo a
       zoom. Parts that take drags say touch-action: none, which wins,
       being more specific (and cancel touchend: noTapZoom). */
    touch-action: manipulation;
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
    /* Just outside the element; a negative --mx-focus-offset draws it just
       inside, where something around it clips (the layer rows). Custom
       properties inherit into shadow DOM, so a host can set it. */
    outline-offset: var(--mx-focus-offset, 1px);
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
 * For surfaces drawn on with pointer events (canvases, editors): listen on
 * `touchend` with this, and a quick second tap can't zoom the page. iPad's
 * WebKit doesn't always honour `touch-action: none` (inside shadow DOM, in
 * a scrolling box), but a touch whose default is cancelled never becomes a
 * double-tap zoom. Pointer events are unaffected; what's lost is the tap's
 * synthesized mouse events, which these surfaces don't use, and with them
 * the tap taking focus away from a text field, so that's done here: the
 * field is left (committing what was typed) and the keyboard goes away.
 */
export function noTapZoom(e: Event) {
  e.preventDefault();
  let focused = document.activeElement;
  while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
  const typing =
    focused instanceof HTMLInputElement ||
    focused instanceof HTMLTextAreaElement ||
    (focused instanceof HTMLElement && focused.isContentEditable);
  if (typing) (focused as HTMLElement).blur();
}

/**
 * Send a custom event from `from` that crosses shadow DOM boundaries.
 * Events bubble, so a host listening on a shared ancestor hears every
 * component: names that more than one component could send are prefixed
 * with what they're about (`color-select`, `tile-select`, `layer-select`).
 */
export function emit<T>(from: HTMLElement, name: string, detail?: T) {
  from.dispatchEvent(new CustomEvent(name, { detail, bubbles: true, composed: true }));
}

/**
 * The nearest ancestor of `el` that scrolls vertically (and has more to
 * show than fits), if any: what a drag near the edge should scroll along.
 */
export function scrollParent(el: Element): HTMLElement | null {
  for (let p = el.parentElement; p; p = p.parentElement) {
    const overflow = getComputedStyle(p).overflowY;
    if ((overflow === "auto" || overflow === "scroll") && p.scrollHeight > p.clientHeight) {
      return p;
    }
  }
  return null;
}
