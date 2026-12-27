/**
 * Keeps a set of panels behaving as one: opening one closes the others, a
 * panel's own button closes it again, and tapping the drawing closes them
 * all (Procreate's behavior).
 */
import type { Panel } from "./panel";

export class PanelGroup {
  readonly #panels: readonly Panel[];

  constructor(panels: readonly Panel[]) {
    this.#panels = panels;
  }

  /** Open `panel` (closing the others), or close it if it's open. */
  toggle(panel: Panel) {
    const opening = !panel.open;
    this.closeAll();
    panel.open = opening;
  }

  /** Close every panel. */
  closeAll() {
    for (const p of this.#panels) p.open = false;
  }
}
