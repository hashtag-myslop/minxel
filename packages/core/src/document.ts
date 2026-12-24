/**
 * MinxelDocument: a typed, friendlier face for the engine's WasmDocument.
 *
 * The generated binding speaks in plain numbers and typed arrays, because
 * that's what crosses the JS↔WASM boundary cheaply. This class assembles them
 * into shapes that are pleasant to use (arrays of objects, a discriminated
 * union for the active chain), and documents the rules in one place.
 *
 * Errors: any engine call that fails throws a JS `Error` whose message comes
 * from minxel-core (e.g. "can't delete the last layer").
 *
 * Memory: the document lives in WebAssembly memory, which JavaScript's
 * garbage collector can't see. Call {@link MinxelDocument.dispose} when you're
 * done with a document, or it stays allocated until the page closes.
 */
import type { WasmDocument } from "../wasm/minxel_wasm.js";

/** A palette entry. `color` is `0xRRGGBB`. */
export interface PaletteColor {
  readonly index: number;
  readonly color: number;
}

export interface LayerInfo {
  readonly id: number;
  readonly name: string;
  readonly visible: boolean;
}

/**
 * Which history chain undo and redo act on. The most recent kind of action
 * decides: drawing on or selecting a layer → that layer's chain; palette
 * edits → "palette"; adding, deleting, moving or renaming layers → "layers".
 */
export type Chain =
  | { readonly kind: "layer"; readonly layerId: number }
  | { readonly kind: "palette" }
  | { readonly kind: "layers" };

/** Undo and redo depth of the active chain. */
export interface HistoryDepth {
  readonly undo: number;
  readonly redo: number;
}

/*
 * Numbers passed to these methods must be exact integers in range (palette
 * indices 0–255, colors 0x000000–0xFFFFFF, existing layer ids). Anything else,
 * including NaN or 1.5, throws. The binding layer checks, so a bad value can't
 * silently wrap around to a different color or layer.
 */
export class MinxelDocument {
  // `#` makes the field truly private (enforced at runtime, not just by TS).
  #wasm: WasmDocument;

  /** Use `MinxelCore.createDocument` rather than calling this directly. */
  constructor(wasm: WasmDocument) {
    this.#wasm = wasm;
  }

  get width(): number {
    return this.#wasm.width;
  }

  get height(): number {
    return this.#wasm.height;
  }

  // ----- palette ------------------------------------------------------------

  /** Colors shown in the palette, in index order. Removed colors are left out. */
  palette(): PaletteColor[] {
    // One call into the engine: packed pairs [index, color, index, color, …].
    const packed = this.#wasm.listedColors();
    const colors: PaletteColor[] = [];
    for (let i = 0; i + 1 < packed.length; i += 2) {
      colors.push({ index: packed[i] ?? 0, color: packed[i + 1] ?? 0 });
    }
    return colors;
  }

  /** Add a color (`0xRRGGBB`) and return its palette index. */
  addColor(color: number): number {
    return this.#wasm.addColor(color);
  }

  /** Change a color. Every pixel using it changes with it, instantly. */
  setColor(index: number, color: number): void {
    this.#wasm.setColor(index, color);
  }

  /**
   * Remove a color from the palette (the list a color picker should offer).
   * Pixels already painted with it keep their color, and the engine still
   * accepts the index for drawing, which replaying old strokes and an
   * eyedropper rely on. Keeping removed colors out of pickers is the UI's job.
   */
  removeColor(index: number): void {
    this.#wasm.removeColor(index);
  }

  // ----- layers -------------------------------------------------------------

  /** All layers, bottom first. */
  layers(): LayerInfo[] {
    // Three calls returning parallel arrays: entry i of each is the same layer.
    const ids = this.#wasm.layerIds();
    const names = this.#wasm.layerNames();
    const visibility = this.#wasm.layerVisibility();
    return Array.from(ids, (id, i) => ({
      id,
      name: names[i] ?? "",
      visible: visibility[i] === 1,
    }));
  }

  /** The layer that drawing goes to. */
  get activeLayer(): number {
    return this.#wasm.activeLayer();
  }

  /** Make a layer active, and its history the active chain. */
  selectLayer(id: number): void {
    this.#wasm.selectLayer(id);
  }

  /** Show or hide a layer. Not recorded in history. */
  setLayerVisible(id: number, visible: boolean): void {
    this.#wasm.setLayerVisible(id, visible);
  }

  /** Add an empty layer above the active one, make it active, return its id. */
  addLayer(): number {
    return this.#wasm.addLayer();
  }

  /** Delete a layer. Undo (on the "layers" chain) restores it, history and all. */
  deleteLayer(id: number): void {
    this.#wasm.deleteLayer(id);
  }

  /** Move a layer to `position` in the stack (0 = bottom). */
  moveLayer(id: number, position: number): void {
    this.#wasm.moveLayer(id, position);
  }

  renameLayer(id: number, name: string): void {
    this.#wasm.renameLayer(id, name);
  }

  // ----- pixel edits --------------------------------------------------------
  // An edit is usually one stroke: beginEdit, then any number of setPixel or
  // drawLine calls, then endEdit. The whole edit is one undo step. Most other
  // operations throw while an edit is open.

  beginEdit(): void {
    this.#wasm.beginEdit();
  }

  /** Set one pixel to a palette index (0 = transparent, i.e. erase). */
  setPixel(x: number, y: number, color: number): void {
    this.#wasm.setPixel(x, y, color);
  }

  /** One-pixel line from (x0, y0) to (x1, y1), both ends included. */
  drawLine(x0: number, y0: number, x1: number, y1: number, color: number): void {
    this.#wasm.drawLine(x0, y0, x1, y1, color);
  }

  /** Close the edit. Returns whether any pixel actually changed. */
  endEdit(): boolean {
    return this.#wasm.endEdit();
  }

  get isEditing(): boolean {
    return this.#wasm.isEditing();
  }

  // ----- history ------------------------------------------------------------

  get activeChain(): Chain {
    const kind = this.#wasm.activeChainKind();
    switch (kind) {
      case "layer":
        return { kind, layerId: this.#wasm.activeChainLayer() ?? this.activeLayer };
      case "palette":
      case "layers":
        return { kind };
      default:
        throw new Error(`unknown history chain kind "${kind}"`);
    }
  }

  /** How many steps the active chain can undo and redo. */
  get historyDepth(): HistoryDepth {
    const [undo = 0, redo = 0] = this.#wasm.activeChainLengths();
    return { undo, redo };
  }

  /** Undo on the active chain. Returns whether anything was undone. */
  undo(): boolean {
    return this.#wasm.undo();
  }

  /** Redo on the active chain. Returns whether anything was redone. */
  redo(): boolean {
    return this.#wasm.redo();
  }

  // ----- output -------------------------------------------------------------

  /**
   * All visible layers flattened to RGBA (4 bytes per pixel, top row first).
   * Transparent where no layer has paint. In a browser:
   * `new ImageData(new Uint8ClampedArray(doc.compositeRgba().buffer), doc.width)`.
   */
  compositeRgba(): Uint8Array<ArrayBuffer> {
    // The generated type says `Uint8Array<ArrayBufferLike>`, which allows
    // shared memory, and browser APIs like ImageData reject that. But
    // wasm-bindgen always copies a returned Vec<u8> into a fresh, unshared
    // ArrayBuffer, so the narrower type is accurate.
    return this.#wasm.compositeRgba() as Uint8Array<ArrayBuffer>;
  }

  /** Free the document's WebAssembly memory. The object is unusable afterwards. */
  dispose(): void {
    this.#wasm.free();
  }
}
