/**
 * MinxelDocument: a typed, friendlier face for the engine's WasmDocument.
 *
 * The generated binding speaks in plain numbers and typed arrays, because
 * that's what crosses the JS↔WASM boundary cheaply. This class assembles them
 * into shapes that are pleasant to use (arrays of objects, a discriminated
 * union naming a history chain), and documents the rules in one place.
 *
 * Errors: any engine call that fails throws a JS `Error` whose message comes
 * from minxel-core (e.g. "can't delete the last layer").
 *
 * Memory: the document lives in WebAssembly memory, which JavaScript's
 * garbage collector can't see. Call {@link MinxelDocument.dispose} when you're
 * done with a document, or it stays allocated until the page closes.
 */
import type { WasmDocument } from "../wasm/minxel_wasm.js";
import type { Brush, StrokeSample } from "./brush";

/** A palette entry. `color` is `0xRRGGBB`. */
export interface PaletteColor {
  readonly index: number;
  readonly color: number;
}

/**
 * What a layer's lock allows:
 * - `"none"`: anything;
 * - `"alpha"`: drawing only recolors pixels that already show paint (a
 *   color replaced by transparency shows nothing, so counts as empty);
 *   erasing is refused (painting with such a color is erasing too), and so
 *   is an undo or redo that would add or remove paint;
 * - `"full"`: no change to its pixels at all, undo and redo included.
 *
 * Refusals throw with a message for the user ("can't erase, selected layer
 * is alpha-locked"). Layer-list actions (rename, move, delete) still work.
 */
export type LayerLock = "none" | "alpha" | "full";

/** The engine's numbers for locks, in `LayerLock` order: 0 none, 1 alpha, 2 full. */
const LOCKS: readonly LayerLock[] = ["none", "alpha", "full"];

/**
 * A colorize working layer's role (`MinxelDocument.startColorize`): "hints"
 * (color scribbled into areas), "blockers" (temporary lines that close
 * gaps), "flats" (the preview); "none" for an ordinary layer.
 */
export type LayerRole = "none" | "hints" | "blockers" | "flats";

/** The engine's numbers for roles, in `LayerRole` order. */
const ROLES: readonly LayerRole[] = ["none", "hints", "blockers", "flats"];

/** Colorize's choices. */
export interface ColorizeOptions {
  /** Close gaps in the lines up to this many pixels wide (default 0: don't). */
  readonly closeGaps?: number;
  /** Unhinted areas smaller than this many pixels merge into their neighbors (default 0). */
  readonly specks?: number;
}

export interface LayerInfo {
  readonly id: number;
  readonly name: string;
  readonly visible: boolean;
  readonly lock: LayerLock;
  /** A reference layer: lineart that fills can see from other layers. */
  readonly reference: boolean;
  /** A colorize working layer's role, or "none". */
  readonly role: LayerRole;
  /**
   * A layer group: a heading for the layers just below it (those whose
   * `parent` it is), with no pixels of its own. Its visibility and lock
   * apply to every layer in it. One level deep.
   */
  readonly group: boolean;
  /** The id of the group the layer is in, or null. */
  readonly parent: number | null;
  /** A group shown folded shut in a layer list (saved with the drawing). */
  readonly folded: boolean;
  /**
   * Whether it shows on the canvas: it and its group are visible (`visible`
   * is its own setting alone). What to draw, and what fills see, by.
   */
  readonly shown: boolean;
}

/**
 * One of the document's history chains, named to `undo`, `redo` and
 * `historyDepth`: a layer's own (its pixel edits); "palette" (adding,
 * recoloring, removing and replacing colors); or "layers" (adding,
 * deleting, moving and renaming layers). Each undoes independently: which
 * control undoes which chain is the host's choice.
 */
export type Chain =
  | { readonly kind: "layer"; readonly layerId: number }
  | { readonly kind: "palette" }
  | { readonly kind: "layers" };

/** Width and height of a tile, in pixels. Tiles are numbered row by row. */
export const TILE_SIZE = 64;

/**
 * The largest brush `size` the engine accepts, in document pixels. (Like
 * `TILE_SIZE`, a plain constant so it's usable before the engine loads; a
 * test checks it matches the engine.)
 */
export const MAX_BRUSH_SIZE = 1024;

/** The widest gap a fill closes (`FillOptions.closeGaps`), in pixels. (A
 * plain constant, checked against the engine by a test.) */
export const MAX_FILL_GAP = 32;

/** The biggest specks colorize merges (`ColorizeOptions.specks`), in
 * pixels. (A plain constant, checked against the engine by a test.) */
export const MAX_SPECK = 1024;

/**
 * The most pixels one tip unit may cover in a brush (its size, at the
 * pressure and squash that make it biggest): also the finest `tipOutline`
 * draws curves for. (A plain constant too; a test checks it.)
 */
export const MAX_TIP_BOX_PX = 2048;

/** A tile whose pixels changed. See {@link MinxelDocument.takeDirtyTiles}. */
export interface DirtyTile {
  readonly layerId: number;
  /** Tile number: column `tile % tilesAcross`, row `tile / tilesAcross`. */
  readonly tile: number;
}

/** How many steps a chain can undo and redo right now. */
export interface HistoryDepth {
  readonly undo: number;
  readonly redo: number;
}

/** A chain as the engine takes it: its kind, and a layer id (0 if none). */
function chainArgs(chain: Chain): [kind: string, layer: number] {
  return [chain.kind, chain.kind === "layer" ? chain.layerId : 0];
}

/**
 * A minxel document: palette, layers and their history chains.
 *
 * Numbers passed to its methods must be exact integers in range:
 * - palette indices 0–255 (0 = transparent), colors 0x000000–0xFFFFFF
 * - layer ids that exist, layer positions from 0 (bottom) to count − 1
 * - pixel coordinates: any integer for `setPixel` (off-canvas is ignored);
 *   `drawLine` endpoints within ±1,048,576 (2^20) on each axis
 *
 * A number outside its range, a fraction, NaN or ±Infinity throws. The binding
 * layer checks, so a bad number can't silently wrap around to a different color
 * or layer. TypeScript's types keep out non-numbers; untyped JS callers should
 * know that JS converts values like `null`, `true` or `"1"` to numbers (0, 1, 1)
 * before the check.
 *
 * When the active layer is removed (deleted, or its add undone), the layer
 * that was below it becomes active, or the new bottom layer if it was at the
 * bottom.
 */
export class MinxelDocument {
  // `#` makes the field truly private (enforced at runtime, not just by TS).
  #wasm: WasmDocument;
  // The engine's memory, needed to view tile bytes in place (see tileView).
  #memory: WebAssembly.Memory;

  /** Use `MinxelCore.createDocument` rather than calling this directly. */
  constructor(wasm: WasmDocument, memory: WebAssembly.Memory) {
    this.#wasm = wasm;
    this.#memory = memory;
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

  /**
   * Remove a color and show `replacement` wherever it was used: another
   * palette color, or 0 to erase it. One palette change: a single undo
   * brings back the color and everything painted with it. (The pixels keep
   * their index; the removed color just points at its replacement, so they
   * also follow later changes to the replacement's color.)
   */
  removeColorReplacing(index: number, replacement: number): void {
    this.#wasm.removeColorReplacing(index, replacement);
  }

  /**
   * Swap the palette for `colors` (`0xRRGGBB`, 1 to 255 of them): they
   * become the palette, in their order, and each color listed now shows
   * as one of them: palette index `listed[k]` as `colors[targets[k] - 1]`,
   * or erased for 0. `listed` must hold every listed color once (the
   * indices of `palette()`), so a mapping made for an older palette is
   * refused. `MinxelCore.suggestPaletteMapping` suggests targets.
   *
   * One palette undo step, and no layer is touched (old colors are
   * recolored in place or removed with replacements: see the engine's
   * `Document::swap_palette`). Throws if the mapping doesn't fit, or
   * there aren't enough free palette slots.
   */
  swapPalette(
    colors: readonly number[],
    listed: readonly number[],
    targets: readonly number[],
  ): void {
    this.#wasm.swapPalette(
      Float64Array.from(colors),
      Float64Array.from(listed),
      Float64Array.from(targets),
    );
  }

  /**
   * Where each palette index's pixels get their color: entry `i` is `i`
   * itself, or for a color removed with a replacement, the replacement's
   * index (0: transparent). 256 entries.
   */
  resolveTable(): Uint8Array {
    return this.#wasm.resolveTable();
  }

  /**
   * Whether any pixel on any layer, hidden ones included, shows this color.
   * Scans the painted parts of every layer: fine for a button press, too
   * slow for every frame.
   */
  colorInUse(index: number): boolean {
    return this.#wasm.colorInUse(index);
  }

  /**
   * The palette index showing at document point (x, y), fractions rounded
   * down: the topmost visible layer's paint there, or 0 (transparent) if
   * there's none or the point is off the canvas. What an eyedropper picks.
   */
  colorAt(x: number, y: number): number {
    return this.#wasm.colorAt(x, y);
  }

  // ----- layers -------------------------------------------------------------

  /** All layers, bottom first. */
  layers(): LayerInfo[] {
    // Calls returning parallel arrays: entry i of each is the same layer.
    const ids = this.#wasm.layerIds();
    const names = this.#wasm.layerNames();
    const visibility = this.#wasm.layerVisibility();
    const locks = this.#wasm.layerLocks();
    const references = this.#wasm.layerReferences();
    const roles = this.#wasm.layerRoles();
    const groups = this.#wasm.layerGroups();
    const parents = this.#wasm.layerParents();
    const folded = this.#wasm.layerFolded();
    const shown = this.#wasm.layerShown();
    return Array.from(ids, (id, i) => ({
      id,
      name: names[i] ?? "",
      visible: visibility[i] === 1,
      lock: LOCKS[locks[i] ?? 0] ?? "none",
      reference: references[i] === 1,
      role: ROLES[roles[i] ?? 0] ?? "none",
      group: groups[i] === 1,
      parent: parents[i] || null, // (0: none)
      folded: folded[i] === 1,
      shown: shown[i] === 1,
    }));
  }

  /** The layer that drawing goes to. */
  get activeLayer(): number {
    return this.#wasm.activeLayer();
  }

  /** Make a layer active: the one drawing goes to. */
  selectLayer(id: number): void {
    this.#wasm.selectLayer(id);
  }

  /**
   * Show or hide a layer. Not recorded in history. Hidden layers can't be
   * drawn on, so the layer being drawn on can't be hidden mid-stroke.
   */
  setLayerVisible(id: number, visible: boolean): void {
    this.#wasm.setLayerVisible(id, visible);
  }

  /**
   * Lock or unlock a layer (see `LayerLock`). Not recorded in history (undo
   * never unlocks), but saved with the document. The layer being drawn on
   * can't change lock mid-stroke.
   */
  setLayerLock(id: number, lock: LayerLock): void {
    this.#wasm.setLayerLock(id, LOCKS.indexOf(lock));
  }

  /**
   * Make a layer a reference layer or not: lineart that a fill seeing
   * "reference" finds its area in, whichever layer it paints. Not recorded in
   * history (like a lock), but saved with the document.
   */
  setLayerReference(id: number, reference: boolean): void {
    this.#wasm.setLayerReference(id, reference);
  }

  /**
   * Add an empty layer above the active one (in its group, if any; with a
   * group selected, at the group's top), make it active, return its id.
   */
  addLayer(): number {
    return this.#wasm.addLayer();
  }

  /**
   * Delete a layer, or a group with its layers. If it was active, the layer
   * below it becomes active. Undo (on the "layers" chain) restores it,
   * history and all. Refused if no layer of pixels would be left.
   */
  deleteLayer(id: number): void {
    this.#wasm.deleteLayer(id);
  }

  /**
   * Split a layer into one layer per color on it (as colors show: a
   * replaced color goes with its replacement; transparent ones are left
   * out). The pieces take its place, in palette order from the bottom, named
   * after it and their color; if it was active, the top piece is. One
   * step on the "layers" chain: undo brings the layer back, history and all.
   * Returns the pieces' ids, bottom first: empty, changing nothing, if it has
   * fewer than two colors.
   */
  splitLayerByColor(id: number): number[] {
    return Array.from(this.#wasm.splitLayerByColor(id));
  }

  /**
   * Duplicate a layer: a copy of its pixels just above it, named "‹name›
   * copy", with its visibility, lock and reference mark, and an empty
   * history; the copy is selected. A group is copied whole, its layers
   * with it. One step on the "layers" chain. Not for colorize's working
   * layers. Returns the copy's id.
   */
  duplicateLayer(id: number): number {
    return this.#wasm.duplicateLayer(id);
  }

  /**
   * Merge a layer down: paint it over the layer below into one layer, in
   * the lower one's place with its name and reference mark (the upper
   * one's mark goes with it), selected, with an empty history.
   * One step on the "layers" chain: undo brings both back, histories and
   * all. Refused (with a message saying why) for the bottom layer (of the
   * drawing, or of its group), onto a group, if either layer is hidden, if
   * the lower one is locked, and for colorize's working layers.
   *
   * For a group, merge the group: its layers as they stack, into one layer
   * in its place, named after it. Refused if it or a layer in it is hidden,
   * or it's empty. Returns the merged layer's id.
   */
  mergeLayerDown(id: number): number {
    return this.#wasm.mergeLayerDown(id);
  }

  // ----- colorize -----------------------------------------------------------
  // Flat colors behind lineart, all at once (the engine's `colorize`
  // module). A session is three working layers (`LayerInfo.role`): hints
  // and blockers at the top, drawn on like any layer, and the flats preview
  // under the lineart. Starting, applying and cancelling are one step each on
  // the "layers" chain; the session is saved with the document.

  /** Whether a colorize session is on. */
  get colorizeOn(): boolean {
    return this.#wasm.colorizeOn();
  }

  /**
   * Start colorize: add the working layers and select the hints layer. The
   * preview starts hidden (and fully locked: it's made, not drawn on).
   * Refused with no visible reference layer, or a session already on.
   */
  startColorize(): void {
    this.#wasm.startColorize();
  }

  /**
   * Work out the flats into the preview layer, outside history. Showing it
   * is the host's (`setLayerVisible`). Takes a moment on big canvases.
   */
  colorizePreview(options: ColorizeOptions = {}): void {
    this.#wasm.colorizePreview(options.closeGaps ?? 0, options.specks ?? 0);
  }

  /**
   * Finish colorize: the flats as a new ordinary layer where the preview
   * was, selected, and the working layers gone; one undo step. Returns the
   * new layer's id.
   */
  applyColorize(options: ColorizeOptions = {}): number {
    return this.#wasm.applyColorize(options.closeGaps ?? 0, options.specks ?? 0);
  }

  /** Stop colorize without a result: the working layers go (one undo step). */
  cancelColorize(): void {
    this.#wasm.cancelColorize();
  }

  /**
   * Move a layer, or a group with its layers, so it ends up at `position`
   * (0 = bottom; for a group, where the group itself ends up, its layers
   * just below), in group `parent` (null: in none). One step on the
   * "layers" chain. Refused if that would put a group in a group, or a
   * layer in a group apart from the group's other layers.
   */
  moveLayer(id: number, position: number, parent: number | null): void {
    this.#wasm.moveLayer(id, position, parent ?? 0);
  }

  /**
   * Put a layer in a new group of its own, just above it ("Group N");
   * more go in by `moveLayer`. The layer stays selected. One step on the
   * "layers" chain. Refused for a group or a layer already in one (one
   * level deep), and colorize's working layers. Returns the group's id.
   */
  groupLayer(id: number): number {
    return this.#wasm.groupLayer(id);
  }

  /**
   * Take a group away, its layers staying where they are, in no group.
   * One step on the "layers" chain.
   */
  ungroup(id: number): void {
    this.#wasm.ungroup(id);
  }

  /** Show a group folded shut or open in the layer list. Saved; not history. */
  setGroupFolded(id: number, folded: boolean): void {
    this.#wasm.setGroupFolded(id, folded);
  }

  renameLayer(id: number, name: string): void {
    this.#wasm.renameLayer(id, name);
  }

  // ----- pixel edits --------------------------------------------------------
  // An edit is usually one stroke: beginEdit, then any number of setPixel or
  // drawLine calls, then endEdit. The whole edit is one undo step. Most other
  // operations throw while an edit is open. During a brush stroke, setPixel,
  // drawLine and endEdit throw too: a stroke's pixels come only from its
  // samples (so a recorded stroke replays exactly), and it ends with
  // endStroke.

  /**
   * Start an edit on the active layer. Throws if that layer is hidden or
   * fully locked (with a message fit to show the user).
   */
  beginEdit(): void {
    this.#wasm.beginEdit();
  }

  /**
   * Set one pixel to a palette index (0 = transparent, i.e. erase). Erasing
   * throws on an alpha-locked layer; so does `drawLine`'s.
   */
  setPixel(x: number, y: number, color: number): void {
    this.#wasm.setPixel(x, y, color);
  }

  /** One-pixel line from (x0, y0) to (x1, y1), both ends included. */
  drawLine(x0: number, y0: number, x1: number, y1: number, color: number): void {
    this.#wasm.drawLine(x0, y0, x1, y1, color);
  }

  /**
   * Bucket fill: paint the region around pixel (x, y) (whole numbers) with
   * a palette index (0 erases). The region is every pixel reachable by
   * steps up, down, left or right (never diagonally, so a one-pixel
   * diagonal line holds it in) through the same color, as shown (removed
   * colors count as their replacements).
   *
   * `options.source`: where the region is found, `"layer"` (the active
   * layer alone, the default) or `"visible"` (everything visible, so
   * lineart on another layer holds the fill in). Either way only the active
   * layer is painted. `options.extent`: `"connected"` (the region, the
   * default) or `"everywhere"` (every pixel of the tapped color, connected
   * or not). `options.closeGaps`: close gaps in the lines around the
   * region up to this many pixels wide (0, the default: don't; connected
   * fills only; whole, at most `MAX_FILL_GAP`), so a lineart with a small
   * break still holds the fill in.
   *
   * Inside an edit (`beginEdit`, then `endEdit` or `cancelEdit`), so a
   * host can open it on pen-down and take it back if the touch becomes a
   * pinch. Erasing throws on an alpha-locked layer; filling there only
   * recolors paint. A point off the canvas fills nothing.
   */
  fill(x: number, y: number, color: number, options: FillOptions = {}): void {
    this.#wasm.fill(
      x,
      y,
      color,
      options.source ?? "layer",
      options.extent ?? "connected",
      options.closeGaps ?? 0,
    );
  }

  /**
   * Close the edit. Returns whether any pixel actually changed. An edit that
   * changed nothing acts like `cancelEdit`: nothing is recorded.
   */
  endEdit(): boolean {
    return this.#wasm.endEdit();
  }

  // ----- brush strokes --------------------------------------------------------
  // A stroke is an edit (one undo step) painted by the brush engine:
  // beginStroke, then addSamples as pen input arrives (any batch sizes, the
  // result is the same), then endStroke or cancelStroke.

  /**
   * Start a brush stroke on the active layer, painting palette index
   * `color` (0 erases). Throws if that layer is hidden or fully locked, or
   * alpha-locked and this would erase (with a message fit to show the user).
   * An alpha-locked layer's strokes only recolor its paint.
   *
   * `seed` (a whole number, 0 to 2³² − 1) picks the stroke's rotation
   * jitter and scatter, if the brush has any; the same seed repeats them
   * exactly. Give each drawn stroke its own (`randomSeed`); pictures and
   * previews can leave it at 0, so they hold still as they're redrawn.
   */
  beginStroke(brush: Brush, color: number, seed = 0): void {
    this.#wasm.beginStroke(JSON.stringify(brush), color, seed);
  }

  /** Feed pen samples to the stroke in progress. */
  addSamples(samples: readonly StrokeSample[]): void {
    // Packed five numbers per sample: one call into the engine per batch.
    const packed = new Float64Array(samples.length * 5);
    let i = 0;
    for (const s of samples) {
      packed[i++] = s.x;
      packed[i++] = s.y;
      packed[i++] = s.pressure;
      packed[i++] = s.rotation;
      packed[i++] = s.time;
    }
    this.#wasm.addSamples(packed);
  }

  /** Finish the stroke. Returns whether any pixel changed. */
  endStroke(): boolean {
    return this.#wasm.endStroke();
  }

  /** Abandon the stroke: its pixels go back, nothing is recorded. */
  cancelStroke(): void {
    this.#wasm.cancelStroke();
  }

  /**
   * Abandon the edit: every pixel it changed goes back, and nothing is
   * recorded.
   */
  cancelEdit(): void {
    this.#wasm.cancelEdit();
  }

  get isEditing(): boolean {
    return this.#wasm.isEditing();
  }

  // ----- selection ------------------------------------------------------------
  //
  // Which pixels are selected: the document's, not a layer's, so it stays
  // while layers are selected, locked or unlocked. How the user is working,
  // like the view: not history, not saved. Refused (throws) mid-edit.

  /**
   * Select the rectangle between two corners (pixel edges, canvas pixels,
   * rounded to whole pixels), combined with the selection by `mode`.
   */
  selectRect(from: Point, to: Point, mode: SelectMode = "replace"): void {
    this.#wasm.selectRect(from.x, from.y, to.x, to.y, mode);
  }

  /**
   * Select the pixels whose centers are inside a polygon (a lasso's path,
   * canvas pixels, closed back to its start; a path that crosses itself
   * leaves out what it crosses twice), combined by `mode`.
   */
  selectPolygon(points: readonly Point[], mode: SelectMode = "replace"): void {
    this.#wasm.selectPolygon(Float64Array.from(points.flatMap((p) => [p.x, p.y])), mode);
  }

  selectAll(): void {
    this.#wasm.selectAll();
  }

  selectNone(): void {
    this.#wasm.selectNone();
  }

  /** Select what isn't, unselect what is (nothing selected: everything). */
  invertSelection(): void {
    this.#wasm.invertSelection();
  }

  /** The selection's bounds, or null for nothing selected. */
  selectionBounds(): PixelRect | null {
    return rectOf(this.#wasm.selectionBounds());
  }

  /**
   * The selection, one byte per canvas pixel (255 selected, 0 not), rows
   * top to bottom; null for nothing selected. For a renderer's mask: read
   * it again when `selectionVersion` changes.
   */
  selectionMask(): Uint8Array | null {
    const mask = this.#wasm.selectionMask();
    return mask.length > 0 ? mask : null;
  }

  /** Bumped whenever the selection changes. */
  get selectionVersion(): number {
    return this.#wasm.selectionVersion();
  }

  // ----- transforms -----------------------------------------------------------
  //
  // `beginTransform` lifts the selected pixels of the active layer (the whole
  // layer with nothing selected); `setTransform` places them by a map, as
  // often as they move; `commitTransform` keeps the result as one undo step
  // on the layer (the selection moving along), `cancelTransform` puts it all
  // back. In between the document is mid-edit: most else is refused.

  /**
   * Start a transform. Returns the rectangle lifted (the selection's
   * bounds, or the layer's painted pixels'), for the host's handles. Throws
   * on a hidden, locked or group layer, or an empty layer with nothing
   * selected.
   */
  beginTransform(): PixelRect {
    const rect = rectOf(this.#wasm.beginTransform());
    if (!rect) throw new Error("beginTransform returned no rectangle");
    return rect;
  }

  /**
   * Place the lifted pixels by `m` (canvas pixels to canvas pixels: the
   * identity leaves them where they were). Nearest neighbor: no new
   * colors, and flips, quarter turns and whole-pixel moves come out exact.
   * Throws for a map that squashes them flat or isn't numbers.
   */
  setTransform(m: Affine): void {
    this.#wasm.setTransform(m.a, m.b, m.c, m.d, m.e, m.f);
  }

  /** Keep the transform. Returns whether any pixel changed. */
  commitTransform(): boolean {
    return this.#wasm.commitTransform();
  }

  cancelTransform(): void {
    this.#wasm.cancelTransform();
  }

  get isTransforming(): boolean {
    return this.#wasm.isTransforming();
  }

  // ----- history ------------------------------------------------------------

  /**
   * How many steps `chain` can undo and redo right now: none on a hidden or
   * fully locked layer (their pixels can't change), when the next step
   * would be refused, or for a layer that doesn't exist. On an
   * alpha-locked layer, at most 1 each: whether the next step keeps the
   * paint, so it's allowed.
   */
  historyDepth(chain: Chain): HistoryDepth {
    const [undo = 0, redo = 0] = this.#wasm.availableSteps(...chainArgs(chain));
    return { undo, redo };
  }

  /**
   * Undo on `chain`, and nothing else. Returns whether anything was undone.
   * Undoing a layer add follows the same selection rule as deleting: if the
   * removed layer was active, the layer below it becomes active. Throws if
   * the chain is a hidden or locked layer's and the step is refused (see
   * `LayerLock`), with a message fit to show the user; so does `redo`.
   */
  undo(chain: Chain): boolean {
    return this.#wasm.undo(...chainArgs(chain));
  }

  /** Redo on `chain`. Returns whether anything was redone. */
  redo(chain: Chain): boolean {
    return this.#wasm.redo(...chainArgs(chain));
  }

  // ----- saving -------------------------------------------------------------

  /**
   * The whole document as `.minxel` file bytes (a zip: manifest, one indexed
   * PNG per layer, and every history chain). See docs/file-format.md.
   * Throws during a stroke: end or cancel the edit first.
   *
   * `{ history: false }` saves the same picture, palette and layers without
   * any undo/redo (and so without deleted layers, which live in history):
   * for handing a finished piece on, or a smaller file. This document keeps
   * its own history either way.
   */
  save(options: { history?: boolean } = {}): Uint8Array<ArrayBuffer> {
    // A fresh copy out of engine memory (see compositeRgba).
    const bytes =
      options.history === false ? this.#wasm.toBytesWithoutHistory() : this.#wasm.toBytes();
    return bytes as Uint8Array<ArrayBuffer>;
  }

  /**
   * Increases on every change worth saving: finished strokes, undo/redo,
   * palette and layer changes, the active layer. An autosaver remembers the
   * value it last saved and saves again when it differs. Reading it consumes
   * nothing, unlike `takeDirtyTiles`.
   */
  get revision(): number {
    return this.#wasm.revision();
  }

  // ----- change tracking (for renderers) ------------------------------------
  // A renderer keeps a GPU copy of the document and needs to know what to
  // update. Versions say "the palette / the layer list changed"; dirty tiles
  // say which 64×64 blocks of pixels changed.

  /**
   * Changes whenever any palette slot changes (a color, or whether it's
   * listed). Compare with the last value seen.
   */
  get paletteVersion(): number {
    return this.#wasm.paletteVersion();
  }

  /**
   * Changes whenever layers are added, removed, moved, renamed, shown or
   * hidden, or locked or unlocked.
   */
  get layersVersion(): number {
    return this.#wasm.layersVersion();
  }

  /**
   * Tiles whose pixels changed since the last call. Calling clears the list,
   * so only one consumer (one renderer) should call this per document.
   */
  takeDirtyTiles(): DirtyTile[] {
    const packed = this.#wasm.takeDirtyTiles();
    const tiles: DirtyTile[] = [];
    for (let i = 0; i + 1 < packed.length; i += 2) {
      tiles.push({ layerId: packed[i] ?? 0, tile: packed[i + 1] ?? 0 });
    }
    return tiles;
  }

  /**
   * The palette as 256 RGBA entries (1024 bytes), one per palette index.
   * Removed colors that were replaced hold their replacement's color.
   * Alpha is 0 (transparent) for index 0, missing slots and colors replaced
   * by transparency, and 255 for everything else.
   */
  paletteRgba(): Uint8Array<ArrayBuffer> {
    // A fresh copy, like compositeRgba (see the note there).
    return this.#wasm.paletteRgba() as Uint8Array<ArrayBuffer>;
  }

  /**
   * A tile's 64×64 palette indices, viewed directly inside the engine's memory
   * (no copy), or `undefined` if the tile is empty (all transparent).
   *
   * The view is only valid until the next call into the engine, on any
   * document, even a read like `layers()`. Changes can replace or free tiles,
   * and any call that allocates can grow the engine's memory, which detaches
   * every existing view. Use it immediately (e.g. pass it straight to WebGL)
   * and don't keep it.
   */
  tileView(layerId: number, tile: number): Uint8Array<ArrayBuffer> | undefined {
    const address = this.#wasm.tilePtr(layerId, tile);
    if (address === 0) return undefined;
    // `memory.buffer` is re-read on every call because growth replaces it.
    return new Uint8Array(this.#memory.buffer as ArrayBuffer, address, TILE_SIZE * TILE_SIZE);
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

  /**
   * The visible layers flattened into an 8-bit indexed PNG file: the
   * document's palette is the PNG's palette, index 0 transparent, so any
   * viewer shows the true colors and pixel-art tools read the palette back.
   * `scale` (a whole number, default 1, up to 64) enlarges each pixel to a
   * block, for sharing small pixel art; the image may be at most 64 Mpx.
   * Throws during a stroke.
   */
  exportPng(options: { scale?: number } = {}): Uint8Array<ArrayBuffer> {
    return this.#wasm.exportPng(options.scale ?? 1) as Uint8Array<ArrayBuffer>;
  }

  /**
   * A small preview of the visible layers, for document lists: the canvas
   * shrunk by a whole-number step to fit within `maxSide` (default 128)
   * pixels. Each preview pixel shows paint from its block of the canvas if
   * there is any (so thin lines survive), in exact palette colors. Cost
   * grows with the painted pixels: tiny for sketches, ~10 ms per fully
   * painted 2048² layer, ~170 ms per fully painted 8192² layer (native;
   * slower in WebAssembly), so make one when a list needs it rather than
   * on every save. Draw it with
   * `new ImageData(new Uint8ClampedArray(t.rgba.buffer), t.width)`.
   */
  thumbnail(maxSide = 128): { width: number; height: number; rgba: Uint8Array<ArrayBuffer> } {
    const [width = 0, height = 0] = this.#wasm.thumbnailSize(maxSide);
    const rgba = this.#wasm.thumbnailRgba(maxSide) as Uint8Array<ArrayBuffer>;
    return { width, height, rgba };
  }

  /**
   * A small preview of one layer, whether shown or hidden, made the same way
   * and the same size as `thumbnail` (for a layer list). Costs about as much
   * as that layer's painted pixels: remake it only when `layerVersion`
   * (or the palette) has changed. A group's is its layers together (those
   * switched on, whether or not the group is): remake it when one of
   * theirs changes, or one is switched on or off, or moves in or out.
   */
  layerThumbnail(
    layerId: number,
    maxSide = 64,
  ): { width: number; height: number; rgba: Uint8Array<ArrayBuffer> } {
    const [width = 0, height = 0] = this.#wasm.thumbnailSize(maxSide);
    const rgba = this.#wasm.layerThumbnailRgba(layerId, maxSide) as Uint8Array<ArrayBuffer>;
    return { width, height, rgba };
  }

  /**
   * A number that changes whenever this layer's pixels change (strokes,
   * undo, redo). Compare it with one seen earlier; the value itself means
   * nothing. Reading it is free and consumes nothing.
   */
  layerVersion(layerId: number): number {
    return this.#wasm.layerVersion(layerId);
  }

  /**
   * `layerVersion` for every layer at once (layer id → version): one call
   * into the engine, for hosts that check all their layers often.
   */
  layerVersions(): Map<number, number> {
    const packed = this.#wasm.layerVersions();
    const versions = new Map<number, number>();
    for (let i = 0; i + 1 < packed.length; i += 2) {
      versions.set(packed[i] ?? 0, packed[i + 1] ?? 0);
    }
    return versions;
  }

  /** Free the document's WebAssembly memory. The object is unusable afterwards. */
  dispose(): void {
    this.#wasm.free();
  }
}

/**
 * A fresh seed for a stroke's jitter and scatter (`beginStroke`): any whole
 * number from 0 to 2³² − 1. Not secret, just different each stroke.
 */
export function randomSeed(): number {
  return Math.floor(Math.random() * 2 ** 32);
}

/** A point in canvas pixels. */
export interface Point {
  x: number;
  y: number;
}

/** A rectangle of whole canvas pixels. */
export interface PixelRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * How a new selection shape combines with what's selected: the shape
 * alone, the two together, or the selection without the shape.
 */
export type SelectMode = "replace" | "add" | "subtract";

/**
 * A map of the plane, (x, y) → (a·x + c·y + e, b·x + d·y + f): the six
 * numbers of a 2D canvas transform or `DOMMatrix`, in that order.
 */
export interface Affine {
  a: number;
  b: number;
  c: number;
  d: number;
  e: number;
  f: number;
}

/** `[x, y, width, height]` from the engine, or null for an empty array. */
function rectOf(r: Uint32Array): PixelRect | null {
  const [x, y, width, height] = r;
  return x === undefined || y === undefined || width === undefined || height === undefined
    ? null
    : { x, y, width, height };
}

/** A fill's choices (`MinxelDocument.fill`), as the engine's `FillOptions`. */
export interface FillOptions {
  /**
   * Where the region is found: the active layer (default), everything
   * visible, or the visible reference layers (refused if there are none).
   */
  readonly source?: FillSource;
  /** How far it reaches: the connected region (default) or every pixel of the color. */
  readonly extent?: FillExtent;
  /** Close gaps in the lines up to this many pixels wide (default 0: don't). */
  readonly closeGaps?: number;
}
/** What a fill looks at to find its region. */
export type FillSource = "layer" | "visible" | "reference";
/** How far a fill reaches. */
export type FillExtent = "connected" | "everywhere";
