/**
 * Palette swap (owner, 2026-12-29/31; redrawn 2027-01-02): bring a palette
 * from the library into the open drawing, each of the drawing's colors
 * becoming one of the new palette's.
 *
 * The "palette swap" panel (index.html, `#swap-panel`) opens from the
 * palette library ("swap into this drawing"). It shows:
 * - **how to match**: `nearest` (each old color becomes the new color that
 *   looks closest) or `in order` (first to first, second to second);
 *   either starts the mapping over;
 * - **the map** (`<mx-swap-map>`, @minxel/ui): the drawing's colors on the
 *   left, the new palette on the right (transparent, which erases, at its
 *   top), a line from each old color to the one it becomes. Drag a line's
 *   start to another new color, or tap an old color and then a new one;
 * - **cancel · swap**.
 *
 * While it's open the drawing shows the swap as it would be (through the
 * renderer's `PreviewSource`: nothing changes in the document until
 * "swap"). Swapping is one palette undo step, and no layer is touched (the
 * engine's `swap_palette`): the new colors become the palette, in their
 * order, the old ones removed with the new ones standing in for them.
 *
 * The matching itself (OKLab distance, or position) is the engine's
 * (`MinxelCore.suggestPaletteMapping`), so every host suggests the same.
 * The preview's palette table is worked out by preview-source.ts's
 * `previewPalette`.
 */
import type { MinxelCore, MinxelDocument, PaletteMapping } from "@minxel/core";
import type { Panel, SwapMap } from "@minxel/ui";
import type { SavedPalette } from "./palette-library";
import type { SwapPreview } from "./preview-source";

/** The page's elements the panel uses (index.html, `#swap-panel`). */
export interface PaletteSwapElements {
  panel: Panel;
  /** `nearest` / `in order`: buttons with `data-by`. */
  by: HTMLElement;
  /** The mapping, drawn and changed. */
  map: SwapMap;
  apply: HTMLButtonElement;
  cancel: HTMLButtonElement;
}

/** What the panel needs from the app. */
export interface PaletteSwapSetup {
  core: MinxelCore;
  doc: MinxelDocument;
  /** Run a document change, report errors, re-render (main.ts's `act`). */
  act(action: () => void): void;
  /** Show the swap on the drawing (null: stop). */
  preview(swap: SwapPreview | null): void;
  /** Say something (that the palette changed while the panel was open). */
  report(message: string): void;
}

/** A swap being set up: the drawing's colors when it opened, the new
 *  palette, how it was matched, and the mapping (the user's changes
 *  included: for each old color, a position in the new palette plus one,
 *  or 0 to erase it). */
interface Session {
  readonly old: readonly { readonly index: number; readonly color: number }[];
  readonly palette: SavedPalette;
  /** The document's palette version when it opened (see `#apply`). */
  readonly paletteVersion: number;
  by: PaletteMapping;
  targets: number[];
}

/**
 * The "palette swap" panel (see the module docs). `open(palette)` starts a
 * swap into the drawing; the app's panel group closes it like the others,
 * and closing it (however it happens) stops the preview.
 */
export class PaletteSwapPanel {
  readonly #el: PaletteSwapElements;
  readonly #setup: PaletteSwapSetup;
  #session: Session | null = null;

  constructor(elements: PaletteSwapElements, setup: PaletteSwapSetup) {
    this.#el = elements;
    this.#setup = setup;
    for (const button of elements.by.querySelectorAll<HTMLElement>("[data-by]")) {
      button.addEventListener("click", () => {
        const s = this.#session;
        if (!s) return;
        s.by = button.dataset.by === "position" ? "position" : "nearest";
        // Matching again starts the mapping over (changes made by hand go).
        s.targets = this.#suggest(s.old, s.palette, s.by);
        this.#show();
      });
    }
    elements.map.addEventListener("swap-map", (e) => {
      const s = this.#session;
      const { index, target } = (e as CustomEvent<{ index: number; target: number }>).detail;
      if (!s || index >= s.targets.length) return;
      s.targets[index] = target;
      this.#show();
    });
    elements.apply.addEventListener("click", () => this.#apply());
    elements.cancel.addEventListener("click", () => this.close());
    elements.panel.addEventListener("keydown", (e) => {
      if (e.key === "Escape") this.close();
    });
    // However the panel closes (cancel, swap, another panel, a tap on the
    // drawing), the preview stops with it.
    new MutationObserver(() => {
      if (!elements.panel.open && this.#session) {
        this.#session = null;
        setup.preview(null);
      }
    }).observe(elements.panel, { attributes: true, attributeFilter: ["open"] });
  }

  /** Start swapping `palette` into the drawing: matched by look, at first. */
  open(palette: SavedPalette): void {
    const { doc } = this.#setup;
    const old = doc.palette().map(({ index, color }) => ({ index, color }));
    this.#session = {
      old,
      palette,
      paletteVersion: doc.paletteVersion,
      by: "nearest",
      targets: this.#suggest(old, palette, "nearest"),
    };
    // The map's two lists, set once per swap (setting them again would
    // clear what's picked there).
    this.#el.map.from = old.map((c) => c.color);
    this.#el.map.to = palette.colors;
    this.#show();
    this.#el.panel.open = true;
  }

  close(): void {
    this.#el.panel.open = false; // (the observer stops the preview)
  }

  #suggest(old: Session["old"], palette: SavedPalette, by: PaletteMapping): number[] {
    return this.#setup.core.suggestPaletteMapping(
      old.map((c) => c.color),
      palette.colors,
      by,
    );
  }

  #apply(): void {
    const s = this.#session;
    if (!s) return;
    const { doc } = this.#setup;
    // The palette changed while the panel was open (a keyboard undo, say):
    // the map and the preview were made for colors that may be gone or
    // recolored. Show the palette as it is and let the user look again,
    // rather than swap something other than what was shown. (The engine
    // refuses a mapping missing a listed color anyway; this catches a
    // recolor too.) Changes made by hand are kept for colors still there
    // as they were.
    if (doc.paletteVersion !== s.paletteVersion) {
      const kept = new Map(s.old.map((c, k) => [`${c.index}:${c.color}`, s.targets[k] ?? 0]));
      this.open(s.palette);
      const now = this.#session;
      if (now) {
        now.by = s.by;
        now.old.forEach((c, k) => {
          const target = kept.get(`${c.index}:${c.color}`);
          if (target !== undefined) now.targets[k] = target;
        });
        this.#show();
      }
      this.#setup.report("the palette changed: check the swap again");
      return;
    }
    const { colors } = s.palette;
    const listed = s.old.map((c) => c.index);
    const { targets } = s;
    this.#setup.act(() => {
      doc.swapPalette(colors, listed, targets);
      // Closed only once it's made: a refused swap (no room in the
      // palette, say) leaves the panel open, the mapping as it was, and
      // `act` shows why.
      this.close();
    });
  }

  /** Bring the elements and the preview up to date with the session. */
  #show(): void {
    const s = this.#session;
    if (!s) return;
    const el = this.#el;
    for (const button of el.by.querySelectorAll<HTMLElement>("[data-by]")) {
      button.setAttribute("aria-pressed", String(button.dataset.by === s.by));
    }
    el.map.targets = [...s.targets]; // (a new array: Lit redraws on a new value)
    this.#setup.preview({
      listed: s.old.map((c) => c.index),
      colors: s.palette.colors,
      targets: s.targets,
    });
  }
}
