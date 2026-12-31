// Vitest tests: run in Node against the real compiled .wasm, no browser needed.
// The Rust tests already cover the engine's logic in depth. These check that
// the JS side is wired correctly: values convert properly, errors become
// exceptions, and the wrapper's shapes are right.
import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import {
  maxBrushSize,
  maxFillGap,
  maxPaletteFileBytes,
  maxSpeck,
  maxTextureScale,
  maxTextureSide,
  maxTipBoxPx,
  tileSize,
} from "../wasm/minxel_wasm.js";
import {
  type Brush,
  decodeTexels,
  encodeTexels,
  type FillSource,
  loadCore,
  MAX_BRUSH_SIZE,
  MAX_FILL_GAP,
  MAX_PALETTE_FILE_BYTES,
  MAX_SPECK,
  MAX_TEXTURE_SCALE,
  MAX_TEXTURE_SIDE,
  MAX_TIP_BOX_PX,
  type MinxelCore,
  TILE_SIZE,
} from "./index";

// Node's fetch can't load file:// URLs, so read the .wasm bytes ourselves and
// pass them in. (Browsers don't need this step.)
const wasmBytes = readFileSync(new URL("../wasm/minxel_wasm_bg.wasm", import.meta.url));

/** The history chains the tests undo: the first layer's, and the palette's. */
const LAYER_1 = { kind: "layer", layerId: 1 } as const;
const PALETTE = { kind: "palette" } as const;

const INK = 0x222034;
const RED = 0xbe3228;

let core: MinxelCore;
beforeAll(async () => {
  core = await loadCore(wasmBytes);
});

describe("loadCore", () => {
  it("reports the engine version", () => {
    expect(core.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("returns the same instance when called again", async () => {
    expect(await loadCore(wasmBytes)).toBe(core);
  });
});

describe("MinxelDocument", () => {
  const newDoc = () => core.createDocument({ width: 16, height: 8, colors: [INK, RED] });

  it("starts with one layer and the given palette", () => {
    const doc = newDoc();
    expect(doc.width).toBe(16);
    expect(doc.layers()).toEqual([
      {
        id: 1,
        name: "Layer 1",
        visible: true,
        lock: "none",
        reference: false,
        role: "none",
        group: false,
        parent: null,
        folded: false,
        shown: true,
      },
    ]);
    expect(doc.palette()).toEqual([
      { index: 1, color: INK },
      { index: 2, color: RED },
    ]);
    doc.dispose();
  });

  it("can start on a background layer, filled or empty", () => {
    const doc = core.createDocument({ width: 16, height: 8, colors: [INK, RED], background: 2 });
    expect(doc.layers().map((l) => l.name)).toEqual(["Background", "Layer 1"]);
    expect(doc.colorAt(15, 7)).toBe(2);
    doc.dispose();
    // 0: transparent, an empty layer already named.
    const empty = core.createDocument({ width: 16, height: 8, colors: [INK], background: 0 });
    expect(empty.layers().map((l) => l.name)).toEqual(["Background", "Layer 1"]);
    expect(empty.colorAt(0, 0)).toBe(0);
    empty.dispose();
    // Only a palette index.
    expect(() =>
      core.createDocument({ width: 4, height: 4, colors: [INK], background: 2 }),
    ).toThrow();
    expect(() =>
      core.createDocument({ width: 4, height: 4, colors: [INK], background: 1.5 }),
    ).toThrow();
  });

  it("selects, and transforms what's selected as one undo step", () => {
    const doc = newDoc();
    const layer = { kind: "layer", layerId: doc.activeLayer } as const;
    doc.beginEdit();
    doc.setPixel(1, 1, 2);
    doc.setPixel(2, 1, 1);
    doc.endEdit();
    expect(doc.selectionMask()).toBeNull();
    const v = doc.selectionVersion;
    doc.selectRect({ x: 1, y: 1 }, { x: 2, y: 2 }); // just (1, 1)
    expect(doc.selectionVersion).not.toBe(v);
    expect(doc.selectionBounds()).toEqual({ x: 1, y: 1, width: 1, height: 1 });
    expect(doc.selectionMask()?.[1 * 16 + 1]).toBe(255);
    expect(doc.beginTransform()).toEqual({ x: 1, y: 1, width: 1, height: 1 });
    expect(doc.isTransforming).toBe(true);
    doc.setTransform({ a: 1, b: 0, c: 0, d: 1, e: 4, f: 2 });
    expect(doc.colorAt(5, 3)).toBe(2);
    expect(doc.colorAt(1, 1)).toBe(0);
    expect(doc.colorAt(2, 1)).toBe(1); // not selected: stays
    expect(() => doc.setTransform({ a: 0, b: 0, c: 0, d: 0, e: 0, f: 0 })).toThrow();
    expect(doc.commitTransform()).toBe(true);
    expect(doc.selectionBounds()).toEqual({ x: 5, y: 3, width: 1, height: 1 });
    expect(doc.undo(layer)).toBe(true);
    expect(doc.colorAt(1, 1)).toBe(2);
    // A lasso, then nothing.
    doc.selectPolygon([
      { x: 0, y: 0 },
      { x: 4, y: 0 },
      { x: 0, y: 4 },
    ]);
    expect(doc.selectionBounds()).toEqual({ x: 0, y: 0, width: 3, height: 3 });
    doc.selectNone();
    expect(doc.selectionBounds()).toBeNull();
    doc.dispose();
  });

  it("fills a region, seeing one layer or all visible ones", () => {
    const doc = newDoc(); // 16×8
    // A vertical ink line down column 8 on the first layer.
    doc.beginEdit();
    doc.drawLine(8, 0, 8, 7, 1);
    doc.endEdit();
    const top = doc.addLayer();
    const redAt = (x: number) => doc.compositeRgba()[x * 4] === 0xbe;
    // The new layer alone is empty: the fill covers it, line and all.
    doc.beginEdit();
    doc.fill(2, 2, 2);
    expect(doc.endEdit()).toBe(true);
    expect([redAt(2), redAt(8), redAt(12)]).toEqual([true, true, true]);
    doc.undo({ kind: "layer", layerId: top });
    // Seeing everything visible, the line below holds it to the left.
    doc.beginEdit();
    doc.fill(2, 2, 2, { source: "visible" });
    doc.endEdit();
    expect([redAt(2), redAt(8), redAt(12)]).toEqual([true, false, false]);
    // Every pixel of the color seen there, connected or not: the right
    // side shows nothing too, so it's filled; the line isn't.
    doc.undo({ kind: "layer", layerId: top });
    doc.beginEdit();
    doc.fill(2, 2, 2, { source: "visible", extent: "everywhere" });
    doc.endEdit();
    expect([redAt(2), redAt(8), redAt(12)]).toEqual([true, false, true]);
    // Whole pixels only.
    doc.beginEdit();
    expect(() => doc.fill(2.5, 2, 2)).toThrow("invalid coordinate");
    // Closing gaps: a 12×12 outline broken by a one-pixel gap holds a fill
    // in only with gaps closed. (Its own document: see the engine's tests
    // for the rules.)
    const boxed = core.createDocument({ width: 16, height: 16, colors: [INK, RED] });
    boxed.beginEdit();
    for (let i = 2; i <= 13; i++) {
      for (const [x, y] of [
        [i, 2],
        [i, 13],
        [2, i],
        [13, i],
      ] as const) {
        if (!(x === 13 && y === 8)) boxed.setPixel(x, y, 1); // the gap: (13, 8)
      }
    }
    boxed.endEdit();
    const boxedLayer = boxed.activeLayer;
    const redOutside = () => boxed.colorAt(15, 15) === 2;
    boxed.beginEdit();
    boxed.fill(7, 7, 2);
    boxed.endEdit();
    expect(redOutside()).toBe(true);
    boxed.undo({ kind: "layer", layerId: boxedLayer });
    boxed.beginEdit();
    boxed.fill(7, 7, 2, { closeGaps: 2 });
    boxed.endEdit();
    expect(redOutside()).toBe(false);
    expect(() => boxed.fill(7, 7, 2, { closeGaps: MAX_FILL_GAP + 1 })).toThrow("invalid gap size");
    boxed.dispose();
    // A choice the engine doesn't know is refused, not guessed at.
    expect(() => doc.fill(2, 2, 2, { source: "all" as FillSource })).toThrow("unknown fill source");
    doc.cancelEdit();
    doc.dispose();
  });

  it("draws, composites, and undoes each chain on its own", () => {
    const doc = newDoc();
    doc.beginEdit();
    doc.drawLine(0, 0, 3, 0, 1);
    expect(doc.endEdit()).toBe(true);

    // Recolor: the stroke changes color without touching pixel data.
    doc.setColor(1, RED);
    expect(Array.from(doc.compositeRgba().subarray(0, 4))).toEqual([0xbe, 0x32, 0x28, 255]);

    doc.undo(PALETTE); // back to ink; the line stays
    expect(Array.from(doc.compositeRgba().subarray(0, 4))).toEqual([0x22, 0x20, 0x34, 255]);
    expect(doc.historyDepth(PALETTE)).toEqual({ undo: 0, redo: 1 });
    expect(doc.historyDepth(LAYER_1)).toEqual({ undo: 1, redo: 0 });
    expect(doc.historyDepth({ kind: "layers" })).toEqual({ undo: 0, redo: 0 });
    expect(doc.undo(LAYER_1)).toBe(true); // and now the line

    // The layers chain, by itself: adding a layer, undone and redone.
    const added = doc.addLayer();
    expect(doc.undo({ kind: "layers" })).toBe(true);
    expect(doc.layers().map((l) => l.id)).toEqual([1]);
    expect(doc.redo({ kind: "layers" })).toBe(true);
    expect(doc.layers().map((l) => l.id)).toEqual([1, added]);
    // A layer that doesn't exist has no chain: undoing it is an error, and
    // it reports no steps (so a button for it would just be greyed out).
    expect(() => doc.undo({ kind: "layer", layerId: 99 })).toThrow("no layer with id 99");
    expect(doc.historyDepth({ kind: "layer", layerId: 99 })).toEqual({ undo: 0, redo: 0 });
    doc.dispose();
  });

  it("splits a layer by color as one undoable step", () => {
    const doc = core.createDocument({ width: 16, height: 16, colors: [INK, RED] });
    const source = doc.activeLayer;
    doc.beginEdit();
    doc.setPixel(1, 1, 1);
    doc.setPixel(2, 2, 2);
    doc.endEdit();
    const pieces = doc.splitLayerByColor(source);
    expect(pieces).toHaveLength(2);
    expect(doc.layers().map((l) => l.id)).toEqual(pieces);
    expect(doc.layers()[0]?.name).toBe("Layer 1 #222034");
    expect(doc.activeLayer).toBe(pieces[1]);
    doc.undo({ kind: "layers" });
    expect(doc.layers().map((l) => l.id)).toEqual([source]);
    // One color: nothing to split.
    doc.undo({ kind: "layer", layerId: source });
    doc.beginEdit();
    doc.setPixel(1, 1, 1);
    doc.endEdit();
    expect(doc.splitLayerByColor(source)).toEqual([]);
    doc.dispose();
  });

  it("duplicates a layer and merges one down, each one undoable step", () => {
    const doc = core.createDocument({ width: 16, height: 16, colors: [INK, RED] });
    const bottom = doc.activeLayer;
    doc.beginEdit();
    doc.setPixel(1, 1, 1);
    doc.endEdit();
    // Duplicate: a copy above, selected, with an empty history.
    const copy = doc.duplicateLayer(bottom);
    expect(doc.layers().map((l) => l.id)).toEqual([bottom, copy]);
    expect(doc.layers()[1]?.name).toBe("Layer 1 copy");
    expect(doc.activeLayer).toBe(copy);
    expect(doc.historyDepth({ kind: "layer", layerId: copy })).toEqual({ undo: 0, redo: 0 });
    // Paint red on the copy, then merge it down: the red on top.
    doc.beginEdit();
    doc.setPixel(1, 1, 2);
    doc.setPixel(2, 2, 2);
    doc.endEdit();
    const merged = doc.mergeLayerDown(copy);
    expect(doc.layers().map((l) => l.id)).toEqual([merged]);
    expect(doc.layers()[0]?.name).toBe("Layer 1");
    expect([doc.colorAt(1, 1), doc.colorAt(2, 2)]).toEqual([2, 2]);
    // Undo brings both back; the bottom one can't merge down.
    doc.undo({ kind: "layers" });
    expect(doc.layers().map((l) => l.id)).toEqual([bottom, copy]);
    expect(() => doc.mergeLayerDown(bottom)).toThrow("no layer below");
    doc.dispose();
  });

  it("groups layers: hidden together, moved in and out, one level deep", () => {
    const doc = newDoc();
    const bottom = doc.activeLayer;
    doc.beginEdit();
    doc.setPixel(1, 1, 1);
    doc.endEdit();
    const top = doc.addLayer();
    const group = doc.groupLayer(top);
    const shape = () => doc.layers().map((l) => [l.id, l.parent, l.group]);
    expect(shape()).toEqual([
      [bottom, null, false],
      [top, group, false],
      [group, null, true],
    ]);
    // Hiding the group hides what's in it; its own setting stays.
    doc.setLayerVisible(group, false);
    const inside = doc.layers()[1];
    expect([inside?.visible, inside?.shown]).toEqual([true, false]);
    doc.setLayerVisible(group, true);
    // Out of the group, to the bottom; back in.
    doc.moveLayer(top, 0, null);
    expect(doc.layers()[0]?.parent).toBe(null);
    doc.moveLayer(top, 1, group);
    expect(doc.layers()[1]?.parent).toBe(group);
    expect(() => doc.groupLayer(top)).toThrow("groups can't go inside groups");
    // Folding is saved with the drawing.
    doc.setGroupFolded(group, true);
    const loaded = core.openDocument(doc.save());
    expect(loaded.layers()[2]?.folded).toBe(true);
    loaded.dispose();
    // Drawing needs a layer, not a group.
    doc.selectLayer(group);
    expect(() => doc.beginEdit()).toThrow("a group is selected");
    doc.ungroup(group);
    expect(doc.layers().map((l) => l.parent)).toEqual([null, null]);
    doc.dispose();
  });

  it("marks reference layers, which a fill can see from another layer", () => {
    const doc = core.createDocument({ width: 16, height: 16, colors: [INK, RED] });
    const lines = doc.activeLayer;
    doc.beginEdit();
    for (let y = 0; y < 16; y++) doc.setPixel(8, y, 1);
    doc.endEdit();
    const flats = doc.addLayer();
    doc.beginEdit();
    expect(() => doc.fill(2, 2, 2, { source: "reference" })).toThrow("no visible reference layers");
    doc.cancelEdit();
    doc.setLayerReference(lines, true);
    expect(doc.layers().map((l) => l.reference)).toEqual([true, false]);
    doc.beginEdit();
    doc.fill(2, 2, 2, { source: "reference" });
    doc.endEdit();
    doc.setLayerVisible(lines, false);
    expect([doc.colorAt(2, 2), doc.colorAt(12, 2)]).toEqual([2, 0]);
    expect(doc.activeLayer).toBe(flats);
    doc.dispose();
  });

  it("colorizes: working layers, a preview, apply and undo", () => {
    const doc = core.createDocument({ width: 16, height: 8, colors: [INK, RED] });
    const lines = doc.activeLayer;
    doc.beginEdit();
    for (let y = 0; y < 8; y++) doc.setPixel(8, y, 1);
    doc.endEdit();
    expect(() => doc.startColorize()).toThrow("no visible reference layers");
    doc.setLayerReference(lines, true);
    doc.startColorize();
    expect(doc.colorizeOn).toBe(true);
    expect(doc.layers().map((l) => l.role)).toEqual(["flats", "none", "blockers", "hints"]);
    // A red hint on the left (the hints layer is selected).
    doc.beginEdit();
    doc.setPixel(2, 2, 2);
    doc.endEdit();
    const preview = doc.layers()[0]?.id ?? 0;
    doc.colorizePreview({ specks: 4 });
    doc.setLayerVisible(preview, true);
    doc.setLayerVisible(lines, false);
    expect(doc.colorAt(0, 0)).toBe(2);
    expect(() => doc.colorizePreview({ specks: MAX_SPECK + 1 })).toThrow("invalid speck size");
    doc.setLayerVisible(lines, true); // (hidden lineart isn't seen)
    const flats = doc.applyColorize();
    expect(doc.colorizeOn).toBe(false);
    expect(doc.activeLayer).toBe(flats);
    doc.undo({ kind: "layers" });
    expect(doc.colorizeOn).toBe(true);
    doc.cancelColorize();
    expect(doc.layers().map((l) => l.id)).toEqual([lines]);
    doc.dispose();
  });

  it("leaves a hidden layer alone: no drawing, undo or redo", () => {
    const doc = newDoc();
    doc.beginEdit();
    doc.setPixel(0, 0, 1);
    doc.endEdit();
    doc.setLayerVisible(1, false);
    expect(doc.historyDepth(LAYER_1)).toEqual({ undo: 0, redo: 0 });
    expect(() => doc.undo(LAYER_1)).toThrow("can't undo, selected layer is hidden");
    expect(() => doc.beginEdit()).toThrow("can't draw, selected layer is hidden");
    doc.setLayerVisible(1, true);
    expect(doc.historyDepth(LAYER_1)).toEqual({ undo: 1, redo: 0 });
    expect(doc.undo(LAYER_1)).toBe(true);
    doc.dispose();
  });

  it("locks layers: full refuses every change, alpha only recolors", () => {
    const doc = newDoc();
    doc.beginEdit();
    doc.setPixel(0, 0, 1);
    doc.endEdit();
    expect(doc.layers()[0]?.lock).toBe("none");

    doc.setLayerLock(1, "full");
    expect(doc.layers()[0]?.lock).toBe("full");
    expect(doc.historyDepth(LAYER_1)).toEqual({ undo: 0, redo: 0 });
    expect(() => doc.undo(LAYER_1)).toThrow("can't undo, selected layer is locked");
    expect(() => doc.beginEdit()).toThrow("can't draw, selected layer is locked");

    doc.setLayerLock(1, "alpha");
    // The dot added paint, so undoing it is refused; drawing only recolors.
    expect(() => doc.undo(LAYER_1)).toThrow("would add or remove paint");
    doc.beginEdit();
    expect(() => doc.setPixel(0, 0, 0)).toThrow("can't erase, selected layer is alpha-locked");
    doc.drawLine(0, 0, 3, 0, 2);
    doc.endEdit();
    expect(Array.from(doc.compositeRgba().subarray(0, 8))).toEqual([
      0xbe, 0x32, 0x28, 255, 0, 0, 0, 0,
    ]);
    // Under an alpha lock only the next step is counted (it's allowed).
    expect(doc.historyDepth(LAYER_1)).toEqual({ undo: 1, redo: 0 });
    expect(doc.undo(LAYER_1)).toBe(true);

    // Locks are saved.
    const again = core.openDocument(doc.save());
    expect(again.layers()[0]?.lock).toBe("alpha");
    expect(() => doc.setLayerLock(1, "half" as never)).toThrow("invalid layer lock");
    again.dispose();
    doc.dispose();
  });

  it("paints through a texture the engine reads from base64", () => {
    // Bytes survive the trip (any length, every value), and the engine
    // reads what TS wrote: a tiled checker shows through a stroke.
    const bytes = Uint8Array.from({ length: 70000 }, (_, i) => i % 256);
    expect(decodeTexels(encodeTexels(bytes))).toEqual(bytes);
    const doc = newDoc();
    const texture = { width: 2, height: 2, texels: encodeTexels(Uint8Array.of(1, 0, 0, 1)) };
    doc.beginStroke(
      { tip: [{ x: 0, y: 0, radius: 0.5 }], size: 6, texture: { ...texture, mode: "tile" } },
      1,
    );
    doc.addSamples([{ x: 5, y: 5, pressure: 1, rotation: 0, time: 0 }]);
    doc.endStroke();
    const rgba = doc.compositeRgba();
    const alpha = (x: number, y: number) => rgba[(y * doc.width + x) * 4 + 3];
    expect(alpha(4, 4)).toBe(255); // (4 + 4) even: painted
    expect(alpha(5, 4)).toBe(0); // odd: the texture's gap
    // A bad texture is refused with the engine's reason.
    expect(
      core.brushProblem({ tip: [{ x: 0, y: 0 }], size: 3, texture: { ...texture, width: 3 } }),
    ).toMatch("texels don't match");
    doc.dispose();
  });

  it("rejects numbers that would otherwise wrap around", () => {
    const doc = newDoc();
    doc.beginEdit();
    // 257 would wrap to palette index 1, 256 to 0 (erase), NaN to 0.
    expect(() => doc.setPixel(0, 0, 257)).toThrow("invalid palette index: 257");
    expect(() => doc.setPixel(0, 0, 256)).toThrow("invalid palette index");
    expect(() => doc.setPixel(0, 0, 1.5)).toThrow("invalid palette index: 1.5");
    expect(() => doc.setPixel(0, 0, Number.POSITIVE_INFINITY)).toThrow(
      "invalid palette index: Infinity",
    );
    expect(() => doc.drawLine(Number.NaN, 0, 3, 0, 1)).toThrow("invalid coordinate");
    doc.endEdit();
    // 2**32 + 1 would wrap to layer id 1.
    expect(() => doc.deleteLayer(2 ** 32 + 1)).toThrow("invalid layer id");
    expect(() => doc.addColor(0x1000000)).toThrow("invalid color");
    expect(() => core.createDocument({ width: 4, height: 4, colors: [Number.NaN] })).toThrow(
      "invalid color",
    );
    doc.dispose();
  });

  it("reports dirty tiles and views tile bytes in place", () => {
    expect(TILE_SIZE).toBe(tileSize()); // the TS constant matches the engine
    expect(MAX_BRUSH_SIZE).toBe(maxBrushSize());
    expect(MAX_FILL_GAP).toBe(maxFillGap());
    expect(MAX_PALETTE_FILE_BYTES).toBe(maxPaletteFileBytes());
    expect(MAX_SPECK).toBe(maxSpeck());
    expect(MAX_TIP_BOX_PX).toBe(maxTipBoxPx());
    expect(MAX_TEXTURE_SIDE).toBe(maxTextureSide());
    expect(MAX_TEXTURE_SCALE).toBe(maxTextureScale());
    const doc = core.createDocument({ width: 100, height: 70, colors: [INK] }); // 2×2 tiles
    expect(doc.tileView(1, 1)).toBeUndefined(); // empty tile
    doc.beginEdit();
    doc.setPixel(65, 2, 1); // tile 1, row 2, column 1
    doc.endEdit();
    expect(doc.takeDirtyTiles()).toEqual([{ layerId: 1, tile: 1 }]);
    expect(doc.takeDirtyTiles()).toEqual([]);
    const view = doc.tileView(1, 1);
    expect(view?.length).toBe(64 * 64);
    expect(view?.[2 * 64 + 1]).toBe(1);
    expect(() => doc.tileView(1, 4)).toThrow("invalid tile index");
    doc.dispose();
  });

  it("tracks palette and layer versions", () => {
    const doc = newDoc();
    const [palette, layers] = [doc.paletteVersion, doc.layersVersion];
    doc.setColor(1, RED);
    expect(doc.paletteVersion).not.toBe(palette);
    doc.addLayer();
    expect(doc.layersVersion).not.toBe(layers);
    expect(Array.from(doc.paletteRgba().subarray(4, 8))).toEqual([0xbe, 0x32, 0x28, 255]);
    doc.dispose();
  });

  it("cancels an edit without recording it", () => {
    const doc = newDoc();
    doc.beginEdit();
    doc.setPixel(0, 0, 1);
    doc.cancelEdit();
    expect(doc.isEditing).toBe(false);
    expect(doc.historyDepth(LAYER_1).undo).toBe(0);
    expect(Array.from(doc.compositeRgba().subarray(0, 4))).toEqual([0, 0, 0, 0]);
    doc.dispose();
  });

  it("saves and reopens a document with its history", () => {
    const doc = newDoc();
    doc.beginEdit();
    doc.drawLine(0, 0, 5, 0, 1);
    doc.endEdit();
    const layer2 = doc.addLayer();
    doc.beginEdit();
    doc.setPixel(3, 3, 2);
    doc.endEdit();
    const revision = doc.revision;
    const bytes = doc.save();
    expect(Array.from(bytes.subarray(0, 2))).toEqual([0x50, 0x4b]); // "PK": a zip file

    const copy = core.openDocument(bytes);
    expect(copy.layers()).toEqual(doc.layers());
    expect(Array.from(copy.compositeRgba())).toEqual(Array.from(doc.compositeRgba()));
    expect(copy.activeLayer).toBe(layer2);
    copy.undo({ kind: "layer", layerId: layer2 }); // history came along: the dot goes
    expect(copy.compositeRgba()[(3 * 16 + 3) * 4 + 3]).toBe(0);
    expect(doc.revision).toBe(revision); // saving doesn't count as a change
    doc.dispose();
    copy.dispose();
  });

  it("explains why a file can't be opened", () => {
    expect(() => core.openDocument(new Uint8Array([1, 2, 3]))).toThrow("not a .minxel file");
    const bytes = newDoc().save();
    expect(() => core.openDocument(bytes, { maxMemory: 100 })).toThrow("too large to open safely");
  });

  it("paints brush strokes as one undo step", () => {
    const doc = core.createDocument({ width: 64, height: 64, colors: [INK] });
    const round = { tip: [{ x: 0, y: 0, radius: 0.5 }], size: 8 };
    const pen = (x: number, y: number) => ({ x, y, pressure: 1, rotation: 0, time: 0 });
    doc.beginStroke(round, 1);
    doc.addSamples([pen(10, 10), pen(30, 10)]);
    doc.addSamples([pen(50, 10)]);
    expect(doc.endStroke()).toBe(true);
    const alphaAt = (x: number, y: number) => doc.compositeRgba()[(y * 64 + x) * 4 + 3];
    expect(alphaAt(30, 10)).toBe(255);
    doc.undo(LAYER_1);
    expect(alphaAt(30, 10)).toBe(0);
    expect(() => doc.beginStroke({ tip: [], size: 8 }, 1)).toThrow("invalid brush");
    // A seed is a whole number from 0 to 2³² − 1.
    doc.beginStroke(round, 1, 2 ** 32 - 1);
    doc.cancelStroke();
    expect(() => doc.beginStroke(round, 1, -1)).toThrow("invalid stroke seed");
    expect(() => doc.beginStroke(round, 1, 2 ** 32)).toThrow("invalid stroke seed");
    expect(() => doc.beginStroke(round, 1, 0.5)).toThrow("invalid stroke seed");
    doc.dispose();
  });

  it("paints the golden strokes exactly as the native build does", () => {
    // The same fixture the Rust test crates/minxel-core/tests/golden_strokes.rs
    // checks natively. Equal hashes prove the WebAssembly build paints
    // bit-identical pixels (brush determinism, docs/brush-engine.md §7).
    const golden = JSON.parse(
      readFileSync(
        new URL("../../../crates/minxel-core/tests/golden-strokes.json", import.meta.url),
        "utf8",
      ),
    ) as {
      width: number;
      height: number;
      batch: number;
      seed: number;
      hashes: string[];
      brushes: Brush[];
      samples: [number, number, number, number, number][];
    };
    const samples = golden.samples.map(([x, y, pressure, rotation, time]) => ({
      x,
      y,
      pressure,
      rotation,
      time,
    }));
    // FNV-1a, 64-bit, in BigInt (a 64-bit product doesn't fit a JS number).
    const fnv1a = (bytes: Uint8Array) => {
      let hash = 0xcbf29ce484222325n;
      for (const byte of bytes) hash = BigInt.asUintN(64, (hash ^ BigInt(byte)) * 0x100000001b3n);
      return hash.toString(16).padStart(16, "0");
    };
    const hashes = golden.brushes.map((brush) => {
      const doc = core.createDocument({
        width: golden.width,
        height: golden.height,
        colors: [INK],
      });
      doc.beginStroke(brush, 1, golden.seed);
      for (let i = 0; i < samples.length; i += golden.batch) {
        doc.addSamples(samples.slice(i, i + golden.batch));
      }
      doc.endStroke();
      // The layer's palette indices, row by row, copied out of its tiles
      // (an empty tile has no view: all zeros).
      const indices = new Uint8Array(golden.width * golden.height);
      const tilesAcross = Math.ceil(golden.width / TILE_SIZE);
      const tilesDown = Math.ceil(golden.height / TILE_SIZE);
      for (let tile = 0; tile < tilesAcross * tilesDown; tile++) {
        const view = doc.tileView(doc.activeLayer, tile);
        if (!view) continue;
        const left = (tile % tilesAcross) * TILE_SIZE;
        const top = Math.floor(tile / tilesAcross) * TILE_SIZE;
        for (let y = top; y < Math.min(top + TILE_SIZE, golden.height); y++) {
          for (let x = left; x < Math.min(left + TILE_SIZE, golden.width); x++) {
            indices[y * golden.width + x] = view[(y - top) * TILE_SIZE + (x - left)] ?? 0;
          }
        }
      }
      doc.dispose();
      return fnv1a(indices);
    });
    expect(hashes).toEqual(golden.hashes);
  });

  it("saves without history and exports indexed PNGs", () => {
    const doc = newDoc();
    doc.beginEdit();
    doc.setPixel(1, 1, 2);
    doc.endEdit();
    const flat = core.openDocument(doc.save({ history: false }));
    expect(flat.historyDepth(LAYER_1)).toEqual({ undo: 0, redo: 0 });
    expect(flat.historyDepth(PALETTE)).toEqual({ undo: 0, redo: 0 });
    expect(Array.from(flat.compositeRgba())).toEqual(Array.from(doc.compositeRgba()));
    const png = doc.exportPng({ scale: 2 });
    // The PNG signature, then the IHDR chunk: width and height, big-endian.
    expect(Array.from(png.slice(1, 4))).toEqual([0x50, 0x4e, 0x47]); // "PNG"
    const view = new DataView(png.buffer, png.byteOffset);
    expect([view.getUint32(16), view.getUint32(20)]).toEqual([32, 16]);
    expect(png[25]).toBe(3); // color type 3: indexed
    expect(() => doc.exportPng({ scale: 0 })).toThrow("can't export");
    // A 16×8 canvas already fits a 128 px thumbnail: full size, same pixels.
    const thumb = doc.thumbnail();
    expect([thumb.width, thumb.height, thumb.rgba.length]).toEqual([16, 8, 16 * 8 * 4]);
    expect(Array.from(thumb.rgba.slice((1 * 16 + 1) * 4, (1 * 16 + 1) * 4 + 4))).toEqual([
      190, 50, 40, 255,
    ]);
    flat.dispose();
    doc.dispose();
  });

  it("replaces a removed color, finds colors in use and picks them", () => {
    const doc = newDoc();
    doc.beginEdit();
    doc.drawLine(0, 0, 3, 0, 2); // red
    doc.endEdit();
    expect(doc.colorInUse(2)).toBe(true);
    expect(doc.colorInUse(1)).toBe(false);
    expect(doc.colorAt(1.7, 0.2)).toBe(2); // fractions round down
    expect(doc.colorAt(Number.NaN, 0)).toBe(0);
    expect(doc.colorAt(-1, 0)).toBe(0);

    doc.removeColorReplacing(2, 1); // red → ink
    expect(doc.palette()).toEqual([{ index: 1, color: INK }]);
    expect(doc.colorAt(1, 0)).toBe(1);
    expect(doc.resolveTable()[2]).toBe(1);
    expect(Array.from(doc.compositeRgba().subarray(0, 4))).toEqual([0x22, 0x20, 0x34, 255]);
    expect(() => doc.removeColorReplacing(1, 2)).toThrow();

    doc.undo(PALETTE); // one step brings red and its pixels back
    expect(doc.colorAt(1, 0)).toBe(2);
    expect(doc.resolveTable()[2]).toBe(2);
    doc.dispose();
  });

  it("makes per-layer thumbnails and reports per-layer changes", () => {
    const doc = newDoc(); // 16×8
    const bottom = doc.activeLayer;
    const before = doc.layerVersion(bottom);
    doc.beginEdit();
    doc.drawLine(0, 0, 0, 0, 2); // one red pixel, top left
    doc.endEdit();
    expect(doc.layerVersion(bottom)).not.toBe(before);
    expect(doc.layerVersions().get(bottom)).toBe(doc.layerVersion(bottom));
    const top = doc.addLayer();
    const t = doc.layerThumbnail(bottom, 8); // 16×8 → 8×4, 2×2 blocks
    expect([t.width, t.height, t.rgba.length]).toEqual([8, 4, 8 * 4 * 4]);
    expect(Array.from(t.rgba.subarray(0, 4))).toEqual([0xbe, 0x32, 0x28, 255]);
    expect(Array.from(doc.layerThumbnail(top, 8).rgba.subarray(0, 4))).toEqual([0, 0, 0, 0]);
    expect(() => doc.layerThumbnail(999)).toThrow("no layer");
    doc.dispose();
  });

  it("swaps palettes as one palette step", () => {
    const doc = core.createDocument({ width: 4, height: 4, colors: [0x000000, 0xffffff] });
    doc.beginEdit();
    doc.setPixel(0, 0, 2); // white
    doc.endEdit();
    const sunset = [0xff4000, 0xfff0e0];
    const targets = core.suggestPaletteMapping([0x000000, 0xffffff], sunset, "nearest");
    expect(targets).toEqual([1, 2]);
    expect(core.suggestPaletteMapping([0x000000, 0xffffff], sunset, "position")).toEqual([1, 2]);
    doc.swapPalette(sunset, [1, 2], targets);
    expect(doc.palette().map((c) => c.color)).toEqual(sunset);
    // The white pixel shows the new near-white.
    expect(doc.paletteRgba()[doc.colorAt(0, 0) * 4 + 2]).toBe(0xe0);
    doc.undo({ kind: "palette" });
    expect(doc.palette().map((c) => c.color)).toEqual([0x000000, 0xffffff]);
    // A mapping missing a listed color: refused.
    expect(() => doc.swapPalette(sunset, [1], [1])).toThrow("can't swap palettes");
    doc.dispose();
  });

  it("reads and writes palette files", () => {
    const colors = [0x102030, 0xffeedd, 0x000000];
    for (const format of ["hex", "gpl", "png"] as const) {
      const bytes = core.writePalette(colors, format, "Mine");
      const file = core.readPalette(bytes);
      expect(file.colors).toEqual(colors);
      expect(file.name).toBe(format === "gpl" ? "Mine" : null);
    }
    expect(() => core.readPalette(new TextEncoder().encode("hello"))).toThrow(
      "can't read palette: line 1",
    );
    expect(() => core.writePalette([], "hex", "")).toThrow("1 to 255 colors");
  });

  it("checks brushes without a document", () => {
    expect(core.brushProblem({ tip: [{ x: 0, y: 0, radius: 0.5 }], size: 10 })).toBeNull();
    expect(core.brushProblem({ tip: [], size: 10 })).toContain("1 to 256 points");
    expect(core.brushProblem({ tip: [{ x: 0, y: 0 }], size: 5000 })).toContain("size");
  });

  it("outlines tips as the engine fills them", () => {
    const square = [
      { x: -0.5, y: -0.5 },
      { x: 0.5, y: -0.5 },
      { x: 0.5, y: 0.5 },
      { x: -0.5, y: 0.5 },
    ];
    expect(Array.from(core.tipOutline(square, 100))).toEqual([
      -0.5, -0.5, 0.5, -0.5, 0.5, 0.5, -0.5, 0.5,
    ]);
    // A rounded corner becomes many points, more for a bigger tip box.
    const rounded = square.map((p, i) => (i === 0 ? { ...p, radius: 0.3 } : p));
    expect(core.tipOutline(rounded, 1000).length).toBeGreaterThan(
      core.tipOutline(rounded, 10).length,
    );
    expect(() => core.tipOutline([], 100)).toThrow("1 to 256 points");
  });

  it("throws engine errors as exceptions", () => {
    const doc = newDoc();
    expect(() => doc.deleteLayer(doc.activeLayer)).toThrow("can't delete the last layer");
    expect(() => core.createDocument({ width: 0, height: 1 })).toThrow("invalid canvas size");
    doc.dispose();
  });
});
