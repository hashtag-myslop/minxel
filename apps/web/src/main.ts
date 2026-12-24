/**
 * DEBUG HARNESS for the core engine (see the note in index.html).
 *
 * Wires plain DOM controls to a MinxelDocument so the history chains can be
 * tested by hand: draw with a 1-pixel pencil, edit the palette, rearrange
 * layers, and watch which chain undo and redo act on.
 *
 * Pattern: every user action goes through `act()`, which runs it, shows any
 * engine error, and re-renders everything from the document. The document is
 * the single source of truth: this file keeps almost no state of its own, so
 * the screen can't drift out of sync with the engine.
 */
import { loadCore, type MinxelDocument } from "@minxel/core";

/** Paintbunny's default palette, for continuity with the old project. */
const START_PALETTE = [
  0xffffff, 0xf5c86e, 0xe67d55, 0xbe3228, 0x64734b, 0x4b4678, 0x3c2837, 0x000000,
];
const WIDTH = 128;
const HEIGHT = 96;

/** Look up an element by id. Throws early and clearly if the HTML changes. */
function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
}

const hex = (color: number) => `#${color.toString(16).padStart(6, "0")}`;

async function main() {
  const core = await loadCore();
  const doc = core.createDocument({ width: WIDTH, height: HEIGHT, colors: START_PALETTE });

  const canvas = $<HTMLCanvasElement>("canvas");
  canvas.width = WIDTH;
  canvas.height = HEIGHT;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("no 2D canvas");

  const picker = $<HTMLInputElement>("picker");

  // The only harness-side state: which color the pencil uses (0 = eraser).
  let color = 8; // black, the last START_PALETTE entry

  // ----- actions ------------------------------------------------------------

  /** Run an action, report engine errors, then redraw everything. */
  function act(action: () => void) {
    try {
      action();
      $("status").textContent = "";
    } catch (error) {
      $("status").textContent = error instanceof Error ? error.message : String(error);
    }
    render();
  }

  const pickerColor = () => Number.parseInt(picker.value.slice(1), 16);

  $("undo").onclick = () => act(() => doc.undo());
  $("redo").onclick = () => act(() => doc.redo());

  $("add-color").onclick = () =>
    act(() => {
      color = doc.addColor(pickerColor());
    });
  $("set-color").onclick = () => act(() => doc.setColor(color, pickerColor()));
  $("remove-color").onclick = () => act(() => doc.removeColor(color));

  $("add-layer").onclick = () => act(() => doc.addLayer());
  $("delete-layer").onclick = () => act(() => doc.deleteLayer(doc.activeLayer));
  $("layer-up").onclick = () => act(() => moveActiveLayer(doc, +1));
  $("layer-down").onclick = () => act(() => moveActiveLayer(doc, -1));
  $("rename-layer").onclick = () => {
    const current = doc.layers().find((l) => l.id === doc.activeLayer);
    const name = prompt("Layer name", current?.name);
    if (name !== null) act(() => doc.renameLayer(doc.activeLayer, name));
  };

  // Keyboard: Cmd/Ctrl+Z undo, Shift+Cmd/Ctrl+Z or Ctrl+Y redo.
  document.addEventListener("keydown", (e) => {
    if (!(e.metaKey || e.ctrlKey)) return;
    const key = e.key.toLowerCase();
    if (key === "z") {
      e.preventDefault();
      act(() => (e.shiftKey ? doc.redo() : doc.undo()));
    } else if (key === "y") {
      e.preventDefault();
      act(() => doc.redo());
    }
  });

  // ----- drawing ------------------------------------------------------------
  // One stroke = one edit = one undo step. Pen samples are joined with
  // straight 1-pixel lines, computed in the engine.

  let last: { x: number; y: number } | null = null;
  let penSeen = false; // once a pen is used, ignore touches (palm rejection)

  /** Pointer position → canvas pixel. */
  const toPixel = (e: PointerEvent) => {
    const rect = canvas.getBoundingClientRect();
    return {
      x: Math.floor(((e.clientX - rect.left) / rect.width) * WIDTH),
      y: Math.floor(((e.clientY - rect.top) / rect.height) * HEIGHT),
    };
  };

  canvas.addEventListener("pointerdown", (e) => {
    if (e.pointerType === "pen") penSeen = true;
    if ((e.pointerType === "touch" && penSeen) || last) return;
    canvas.setPointerCapture(e.pointerId);
    const p = toPixel(e);
    act(() => {
      doc.beginEdit();
      doc.drawLine(p.x, p.y, p.x, p.y, color);
      last = p;
    });
  });

  canvas.addEventListener("pointermove", (e) => {
    if (!last || !canvas.hasPointerCapture(e.pointerId)) return;
    // All samples since the last event, not just the latest (see the pen test spike).
    const samples = e.getCoalescedEvents?.() ?? [e];
    for (const sample of samples.length ? samples : [e]) {
      const p = toPixel(sample);
      doc.drawLine(last.x, last.y, p.x, p.y, color);
      last = p;
    }
    scheduleRender();
  });

  const endStroke = (e: PointerEvent) => {
    if (!last || !canvas.hasPointerCapture(e.pointerId)) return;
    last = null;
    act(() => doc.endEdit());
  };
  canvas.addEventListener("pointerup", endStroke);
  canvas.addEventListener("pointercancel", endStroke);

  // ----- rendering ----------------------------------------------------------

  // While drawing, redraw at most once per frame however many events arrive.
  let renderQueued = false;
  function scheduleRender() {
    if (renderQueued) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      render();
    });
  }

  function render() {
    // Canvas: the engine's CPU composite, straight into the 2D canvas.
    const rgba = doc.compositeRgba();
    const pixels = new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.length);
    ctx?.putImageData(new ImageData(pixels, WIDTH, HEIGHT), 0, 0);

    // Skip the rest mid-stroke: panels can't change while drawing.
    if (doc.isEditing) return;

    // Toolbar: which chain undo/redo act on, and how deep it is.
    const chain = doc.activeChain;
    const depth = doc.historyDepth;
    const layerName = (id: number) => doc.layers().find((l) => l.id === id)?.name ?? "?";
    $("chain").textContent =
      (chain.kind === "layer" ? `layer "${layerName(chain.layerId)}"` : chain.kind) +
      `  (${depth.undo} undo / ${depth.redo} redo)`;
    $<HTMLButtonElement>("undo").disabled = depth.undo === 0;
    $<HTMLButtonElement>("redo").disabled = depth.redo === 0;

    // Palette. If the pencil's color was removed, fall back to the eraser.
    const palette = doc.palette();
    if (color !== 0 && !palette.some((c) => c.index === color)) color = 0;
    const swatches = $("palette");
    swatches.replaceChildren(
      ...palette.map(({ index, color: rgb }) => {
        const b = document.createElement("button");
        b.className = `swatch${index === color ? " active" : ""}`;
        b.style.background = hex(rgb);
        b.title = `index ${index}`;
        b.onclick = () => {
          color = index;
          picker.value = hex(rgb);
          render();
        };
        return b;
      }),
    );
    const eraser = document.createElement("button");
    eraser.className = `swatch eraser${color === 0 ? " active" : ""}`;
    eraser.title = "eraser (index 0)";
    eraser.onclick = () => {
      color = 0;
      render();
    };
    swatches.append(eraser);

    // Layers, top of the stack first (the engine lists them bottom first).
    $("layers").replaceChildren(
      ...doc
        .layers()
        .reverse()
        .map((layer) => {
          const row = document.createElement("div");
          row.className = `layer${layer.id === doc.activeLayer ? " active" : ""}`;
          const visible = document.createElement("input");
          visible.type = "checkbox";
          visible.checked = layer.visible;
          visible.title = "visible (not recorded in history)";
          visible.onchange = () => act(() => doc.setLayerVisible(layer.id, visible.checked));
          const select = document.createElement("button");
          select.textContent = layer.name;
          select.onclick = () => act(() => doc.selectLayer(layer.id));
          row.append(visible, select);
          return row;
        }),
    );
  }

  picker.value = hex(START_PALETTE[START_PALETTE.length - 1] ?? 0);
  render();
}

/** Move the active layer one step up (+1) or down (-1) the stack. */
function moveActiveLayer(doc: MinxelDocument, step: number) {
  const ids = doc.layers().map((l) => l.id);
  const target = ids.indexOf(doc.activeLayer) + step;
  if (target >= 0 && target < ids.length) doc.moveLayer(doc.activeLayer, target);
}

main().catch((error: unknown) => {
  document.body.textContent = `failed to start: ${String(error)}`;
  console.error(error);
});
