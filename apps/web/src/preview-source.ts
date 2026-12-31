/**
 * What the renderer draws: the document, with one palette color optionally
 * replaced for a moment, or a whole palette swap shown before it's made.
 *
 * The color editor recolors the drawing *while* its sliders move (minxel's
 * point), but each recolor recorded in the document is an undo step, and a
 * drag makes hundreds of moves. So during a drag the new color is only
 * previewed here, in what the renderer sees, and recorded in the document
 * once, when the drag ends: one undo step per drag.
 *
 * A palette swap (palette-swap.ts) is previewed the same way: while its
 * panel is open the drawing shows the new colors, and the document only
 * changes when "swap" is tapped.
 *
 * Everything else passes straight through to the document.
 */
import type { MinxelDocument } from "@minxel/core";
import type { RenderSource } from "@minxel/render";
import { previewPalette, type SwapPreview } from "./palette-swap";

export class PreviewSource implements RenderSource {
  readonly #doc: MinxelDocument;
  #preview: { index: number; color: number } | null = null;
  #swap: SwapPreview | null = null;
  /** Counts preview changes; added to the document's palette version. */
  #previewVersion = 0;

  constructor(doc: MinxelDocument) {
    this.#doc = doc;
  }

  /** Show palette `index` as `color` (0xRRGGBB) until `clear`. */
  preview(index: number, color: number) {
    this.#preview = { index, color };
    this.#previewVersion++;
  }

  /** The color being previewed, if any. */
  get previewing(): { readonly index: number; readonly color: number } | null {
    return this.#preview;
  }

  clear() {
    if (!this.#preview) return;
    this.#preview = null;
    this.#previewVersion++;
  }

  /** Show the drawing as `swap` would make it (null: as it is). */
  previewSwap(swap: SwapPreview | null) {
    if (!swap && !this.#swap) return;
    this.#swap = swap;
    this.#previewVersion++;
  }

  get width() {
    return this.#doc.width;
  }
  get height() {
    return this.#doc.height;
  }
  layers() {
    return this.#doc.layers();
  }
  get layersVersion() {
    return this.#doc.layersVersion;
  }
  // Both counters only ever grow, so their sum changes whenever either does:
  // the renderer re-uploads the palette after a document change or a preview.
  get paletteVersion() {
    return this.#doc.paletteVersion + this.#previewVersion;
  }
  paletteRgba() {
    const rgba = this.#doc.paletteRgba();
    if (this.#swap) previewPalette(rgba, this.#doc.resolveTable(), this.#swap);
    if (this.#preview) {
      const { index, color } = this.#preview;
      const entry = [(color >> 16) & 255, (color >> 8) & 255, color & 255, 255];
      // Every index showing this color: itself, and removed colors that
      // were replaced by it.
      const resolve = this.#doc.resolveTable();
      for (let i = 1; i < 256; i++) {
        if (resolve[i] === index) rgba.set(entry, i * 4);
      }
    }
    return rgba;
  }
  takeDirtyTiles() {
    return this.#doc.takeDirtyTiles();
  }
  tileView(layerId: number, tile: number) {
    return this.#doc.tileView(layerId, tile);
  }
  // The selection, for the renderer's ants (passed through as is).
  get selectionVersion() {
    return this.#doc.selectionVersion;
  }
  selectionMask() {
    return this.#doc.selectionMask();
  }
  get isTransforming() {
    return this.#doc.isTransforming;
  }
}
