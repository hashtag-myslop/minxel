/**
 * Palette swap (owner, 2026-12-29/31): bring a palette from the library
 * into the open drawing, each of the drawing's colors becoming one of the
 * new palette's.
 *
 * The "palette swap" panel (index.html, `#swap-panel`) opens from the
 * palette library ("swap into this drawing"). It shows:
 * - **how to match**: `nearest` (each old color becomes the new color that
 *   looks closest) or `in order` (first to first, second to second);
 * - **the pairs**: each of the drawing's colors over the color it becomes,
 *   butted together like the palette. Tap one to change it;
 * - **the new palette** (with transparent, which erases): tapping a color
 *   gives it to the selected pair, and moves on to the next pair, so a
 *   whole mapping can be tapped out quickly;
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
 * The preview's palette table is worked out by `previewPalette`, a plain
 * function tested in palette-swap.test.ts.
 */
import type { MinxelCore, MinxelDocument, PaletteMapping } from "@minxel/core";
import type { Palette, Panel } from "@minxel/ui";
import type { SavedPalette } from "./palette-library";

/** A swap being looked at: the drawing's colors, and what each becomes. */
export interface SwapPreview {
  /** The drawing's listed palette indices, in order (`doc.palette()`). */
  readonly listed: readonly number[];
  /** The new palette, `0xRRGGBB`. */
  readonly colors: readonly number[];
  /** For each of `listed`, a position in `colors` plus one; 0: erased. */
  readonly targets: readonly number[];
}

/**
 * The palette table (`rgba`, 256 RGBA entries, the document's) as it would
 * be after `swap`: every index showing one of the listed colors (itself,
 * or a removed color replaced by it: `resolve`, the document's resolve
 * table) shows its target instead, or nothing for 0. Changes `rgba` in
 * place, and returns it.
 */
export function previewPalette(
  rgba: Uint8Array<ArrayBuffer>,
  resolve: Uint8Array,
  swap: SwapPreview,
): Uint8Array<ArrayBuffer> {
  // Which pair each listed index is (`listed` is short: a map beats
  // searching it for each of the 256 indices).
  const pair = new Map(swap.listed.map((index, k) => [index, k]));
  for (let i = 1; i < 256; i++) {
    const k = pair.get(resolve[i] ?? 0);
    if (k === undefined) continue; // shows nothing, or isn't listed
    const target = swap.targets[k] ?? 0;
    const color = swap.colors[target - 1];
    rgba.set(
      color === undefined || target === 0
        ? [0, 0, 0, 0]
        : [(color >> 16) & 255, (color >> 8) & 255, color & 255, 255],
      i * 4,
    );
  }
  return rgba;
}

/** The page's elements the panel uses (index.html, `#swap-panel`). */
export interface PaletteSwapElements {
  panel: Panel;
  /** `nearest` / `in order`: buttons with `data-by`. */
  by: HTMLElement;
  /** Where the pairs go (filled here). */
  pairs: HTMLElement;
  /** The new palette, to pick each pair's color from. */
  palette: Palette;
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
 *  palette, how pairs were matched, and the mapping (the user's changes
 *  included). */
interface Session {
  readonly old: readonly { readonly index: number; readonly color: number }[];
  readonly palette: SavedPalette;
  /** The document's palette version when it opened (see `#apply`). */
  readonly paletteVersion: number;
  by: PaletteMapping;
  targets: number[];
  /** The selected pair (which `palette` gives a color to). */
  selected: number;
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
    elements.palette.fixed = true; // pick from it; it isn't edited here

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
    elements.palette.addEventListener("color-select", (e) => {
      const s = this.#session;
      if (!s || s.old.length === 0) return;
      s.targets[s.selected] = (e as CustomEvent<{ index: number }>).detail.index;
      // On to the next pair (staying on the last).
      s.selected = Math.min(s.selected + 1, s.old.length - 1);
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
      selected: 0,
    };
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
    // The palette changed while the panel was open (an undo, say): the
    // pairs were made for colors that may be gone. Start over from the
    // palette as it is, rather than swap something else than was shown.
    if (doc.paletteVersion !== s.paletteVersion) {
      this.open(s.palette);
      this.#setup.report("the palette changed: check the swap again");
      return;
    }
    const { colors } = s.palette;
    const { targets } = s;
    this.close();
    this.#setup.act(() => doc.swapPalette(colors, targets));
  }

  /** Bring the elements and the preview up to date with the session. */
  #show(): void {
    const s = this.#session;
    if (!s) return;
    const el = this.#el;
    for (const button of el.by.querySelectorAll<HTMLElement>("[data-by]")) {
      button.setAttribute("aria-pressed", String(button.dataset.by === s.by));
    }
    const css = (color: number) => `#${color.toString(16).padStart(6, "0")}`;
    el.pairs.replaceChildren(
      ...s.old.map((c, k) => {
        const target = s.targets[k] ?? 0;
        const becomes = s.palette.colors[target - 1];
        const button = document.createElement("button");
        button.className = k === s.selected ? "swap-pair active" : "swap-pair";
        const was = document.createElement("span");
        was.style.background = css(c.color);
        const now = document.createElement("span");
        if (becomes === undefined) now.className = "transparent";
        else now.style.background = css(becomes);
        button.append(was, now);
        button.title = `${css(c.color)} → ${becomes === undefined ? "transparent" : css(becomes)}`;
        button.addEventListener("click", () => {
          s.selected = k;
          this.#show();
        });
        return button;
      }),
    );
    // The new palette, its swatches numbered as targets are (position + 1),
    // showing the selected pair's.
    el.palette.colors = s.palette.colors.map((color, j) => ({ index: j + 1, color }));
    el.palette.active = s.targets[s.selected] ?? 0;
    el.apply.disabled = s.old.length === 0;
    this.#setup.preview({
      listed: s.old.map((c) => c.index),
      colors: s.palette.colors,
      targets: s.targets,
    });
  }
}
