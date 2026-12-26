/**
 * Keeps a set of panels behaving as one: opening one closes the others
 * unless they're pinned, and tapping the drawing closes every unpinned panel
 * (Procreate's behavior; pins are the old minxel's). A panel's own button
 * always closes it, pinned or not (it stays pinned for next time).
 */
import type { Panel } from "./panel";

export class PanelGroup {
  readonly #panels: readonly Panel[];

  constructor(panels: readonly Panel[]) {
    this.#panels = panels;
  }

  /** Open `panel` (closing the unpinned others), or close it if it's open. */
  toggle(panel: Panel) {
    if (panel.open) {
      panel.open = false;
    } else {
      this.closeUnpinned();
      panel.open = true;
    }
  }

  /** Close every panel that isn't pinned. */
  closeUnpinned() {
    for (const p of this.#panels) if (!p.pinned) p.open = false;
  }
}
