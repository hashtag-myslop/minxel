/**
 * Keeps a set of panels behaving as one: opening one closes the others
 * unless they're pinned, and tapping the drawing closes every unpinned panel
 * (Procreate's behavior; pins are the old minxel's).
 */
import type { Panel } from "./panel";

export class PanelGroup {
  readonly #panels: readonly Panel[];

  constructor(panels: readonly Panel[]) {
    this.#panels = panels;
  }

  /** Open `panel` (closing the unpinned others), or close it if it's open. */
  toggle(panel: Panel) {
    const opening = !panel.open;
    this.closeUnpinned();
    panel.open = opening || panel.pinned;
  }

  /** Close every panel that isn't pinned. */
  closeUnpinned() {
    for (const p of this.#panels) if (!p.pinned) p.open = false;
  }

  /** Whether any panel is showing. */
  get anyOpen() {
    return this.#panels.some((p) => p.open);
  }
}
