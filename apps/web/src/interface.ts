/**
 * The drawing interface: connects the @minxel/ui components in index.html
 * to the document, and keeps the tool state they control (which color,
 * brush, size and rotation the pen draws with, and whether the eyedropper
 * is armed). main.ts asks it what to draw with; drawing-level actions
 * (library, files) go back to main.ts through `InterfaceHost`.
 *
 * Layout (docs/ui-design.md): top left, the wordmark, library, actions menu
 * and the drawing's name; top right, layers, brushes and the
 * current color (which opens the palette); the right edge, the side bar:
 * size, the hotbar (shortcuts the user arranges: eyedropper, eraser,
 * brushes; see hotbar.ts), rotation, and
 * optionally undo/redo. Panels open beside the side bar and close when the
 * drawing is tapped.
 */
import { type Brush, MAX_BRUSH_SIZE, type MinxelCore, type MinxelDocument } from "@minxel/core";
import type { Renderer } from "@minxel/render";
import {
  type Brushes,
  cssColor,
  type Hotbar,
  type HotbarSlot,
  type IconButton,
  type IconName,
  type Layers,
  type Menu,
  type Palette,
  type Panel,
  PanelGroup,
  type Toggle,
  type VSlider,
} from "@minxel/ui";
import { PRESETS, type Preset } from "./brushes";
import {
  brushId,
  brushName,
  cleanHotbar,
  DEFAULT_HOTBAR,
  HOTBAR_MAX,
  moveShortcut,
} from "./hotbar";
import type { PreviewSource } from "./preview-source";

/** What the interface needs from its page. */
export interface InterfaceHost {
  core: MinxelCore;
  doc: MinxelDocument;
  renderer: Renderer;
  source: PreviewSource;
  /** Run a document change, report errors, and re-render the interface. */
  act(action: () => void): void;
  /** The pencil's palette index to start with. */
  startColor: number;
  showLibrary(): void;
  newDrawing(): void;
  importFile(): void;
  save(history: boolean): void;
  exportPng(scale: number): void;
}

export interface Interface {
  /** The pencil's palette index (0 erases). */
  readonly color: number;
  /** The brush to draw with: the preset, at the chosen size. */
  brush(): Brush;
  /** The brush rotation slider, in degrees. */
  readonly rotation: number;
  /**
   * A pointer went down on the canvas. Closes the panels; if the
   * eyedropper is armed, picks the color there and returns true (the
   * pointer is used up: no stroke).
   */
  canvasPointer(docX: number, docY: number): boolean;
  /** Bring every component up to date with the document. */
  render(): void;
}

/**
 * The size slider's top: half the drawing's longest side, so a big canvas
 * gets big brushes and a small one keeps its whole travel for small sizes.
 * At least 32, at most the engine's limit. (Typed sizes may go past it, up
 * to the limit; the handle then sits at the top.)
 */
const slidableMax = (width: number, height: number) =>
  Math.min(MAX_BRUSH_SIZE, Math.max(32, Math.round(Math.max(width, height) / 2)));
/**
 * Slider position (0–1) ↔ size (1 px to `max`), on a logarithmic curve:
 * each bit of travel multiplies the size by the same factor, so going from
 * 2 to 4 px takes as much travel as 100 to 200. That keeps fine control of
 * small sizes however high the top is.
 */
const sizeFrom = (t: number, max: number) => Math.max(1, Math.round(max ** t));
const sliderFrom = (size: number, max: number) =>
  Math.min(1, Math.log(Math.max(1, size)) / Math.log(max));
/** A typed rotation, wrapped into the slider's range: −180° to 180°. */
const wrapDegrees = (degrees: number) => ((((Math.round(degrees) + 180) % 360) + 360) % 360) - 180;
/** Interface settings kept between visits (this browser only). */
interface Settings {
  grid: boolean;
  undoButtons: boolean;
  /** Hotbar shortcut ids, top first (hotbar.ts). Cleaned before use. */
  hotbar: string[];
}
const SETTINGS_KEY = "minxel-harness-settings";
function loadSettings(): Settings {
  const defaults: Settings = { grid: true, undoButtons: false, hotbar: [...DEFAULT_HOTBAR] };
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") };
  } catch {
    return defaults;
  }
}

const el = <T extends HTMLElement>(id: string) => {
  const found = document.getElementById(id);
  if (!found) throw new Error(`missing #${id}`);
  return found as T;
};

export function createInterface(host: InterfaceHost): Interface {
  const { doc, renderer, source, act } = host;
  const maxSize = slidableMax(doc.width, doc.height);

  // ----- tool state -------------------------------------------------------------

  // The pen's palette index (0: the eraser). It may be any color the
  // document has, listed in the palette or not: the eyedropper can pick a
  // removed color that still shows in the drawing, and painting with it is
  // allowed (architecture.md, "Removed colors can still be painted with").
  // `render()` keeps it pointing at a real color (see `usable`).
  let color = host.startColor;
  /** The color the eraser toggle returns to (0 only if the palette is empty). */
  let pencilColor = color !== 0 ? color : (doc.palette()[0]?.index ?? 0);
  let preset: Preset = PRESETS.find((p) => p.name === "round") ?? (PRESETS[0] as Preset);
  let size = preset.brush.size;
  let rotation = 0;
  let pixelPerfect = true;
  let eyedropper = false;
  const settings = loadSettings();
  const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));

  // ----- elements ---------------------------------------------------------------

  const panels = {
    palette: el<Panel>("palette-panel"),
    brushes: el<Panel>("brushes-panel"),
    layers: el<Panel>("layers-panel"),
    actions: el<Panel>("actions-panel"),
    settings: el<Panel>("settings-panel"),
    hotbarAdd: el<Panel>("hotbar-panel"),
  };
  const group = new PanelGroup(Object.values(panels));
  const palette = el<Palette>("palette");
  const brushes = el<Brushes>("brushes");
  const layers = el<Layers>("layers");
  const sizeSlider = el<VSlider>("size");
  const rotationSlider = el<VSlider>("rotation");
  const hotbar = el<Hotbar>("hotbar");
  const currentColor = el<HTMLButtonElement>("current-color");

  currentColor.onclick = () => group.toggle(panels.palette);
  el("open-brushes").onclick = () => group.toggle(panels.brushes);
  el("open-layers").onclick = () => {
    group.toggle(panels.layers);
    render(); // its thumbnails are only kept up to date while it's open
  };
  el("open-actions").onclick = () => group.toggle(panels.actions);
  el("open-library").onclick = () => host.showLibrary();

  // ----- brushes ------------------------------------------------------------------

  /** Each preset's preview: a short wave drawn with it by the real engine. */
  const previews = new Map(PRESETS.map((p) => [p.name, drawPreview(host.core, p.brush)]));
  brushes.brushes = PRESETS.map((p) => ({ name: p.name, preview: previews.get(p.name) ?? null }));

  function choosePreset(p: Preset) {
    preset = p;
    size = p.brush.size;
    sizeSlider.value = sliderFrom(size, maxSize);
    eyedropper = false;
    render();
  }
  brushes.addEventListener("brush-select", (e) => {
    const p = PRESETS.find((x) => x.name === (e as CustomEvent<{ name: string }>).detail.name);
    if (p) choosePreset(p);
  });
  brushes.addEventListener("pixel-perfect", (e) => {
    pixelPerfect = (e as CustomEvent<{ on: boolean }>).detail.on;
    render();
  });

  // ----- side bar -----------------------------------------------------------------

  type ValueEvent = CustomEvent<{ value: number }>;
  sizeSlider.value = sliderFrom(size, maxSize);
  sizeSlider.addEventListener("slide", (e) => {
    size = sizeFrom((e as ValueEvent).detail.value, maxSize);
    render();
    showTip(sizeSlider);
  });
  // A typed size: whole pixels, 1 to the engine's limit.
  sizeSlider.addEventListener("enter", (e) => {
    size = Math.min(MAX_BRUSH_SIZE, Math.max(1, Math.round((e as ValueEvent).detail.value)));
    sizeSlider.value = sliderFrom(size, maxSize);
    render();
  });
  rotationSlider.value = 0.5;
  rotationSlider.addEventListener("slide", (e) => {
    rotation = Math.round(((e as ValueEvent).detail.value - 0.5) * 360);
    render();
    showTip(rotationSlider);
  });
  rotationSlider.addEventListener("enter", (e) => {
    rotation = wrapDegrees((e as ValueEvent).detail.value);
    rotationSlider.value = rotation / 360 + 0.5;
    render();
  });
  for (const slider of [sizeSlider, rotationSlider]) {
    slider.addEventListener("slide-end", hideTip);
  }

  // The tip preview: while either slider moves, one dab of the brush as it
  // stands (size, rotation, color), drawn by the real engine and shown beside
  // the slider at the size it would land on the canvas at the current zoom
  // and view rotation. Tips too small to make out are enlarged (pixelated)
  // to a minimum, and huge ones shrunk to fit.
  const tipPreview = el("tip-preview");
  const tipCanvas = tipPreview.querySelector("canvas") as HTMLCanvasElement;
  const TIP_MIN = 32; // CSS px: the smallest the preview shows a tip
  const TIP_MAX = 200; // CSS px: the largest
  let tipFrame = 0;
  /** Draw the preview at the next frame (once, however many moves come first). */
  function showTip(slider: VSlider) {
    if (tipFrame) return;
    tipFrame = requestAnimationFrame(() => {
      tipFrame = 0;
      // The pen's color, or for the eraser the color it returns to.
      const ink = colorOf(color || pencilColor);
      const brush = currentBrush();
      const onScreen = tipSide(brush.size) * renderer.viewport.scale;
      const shown = Math.min(TIP_MAX, Math.max(TIP_MIN, onScreen));
      // Never draw more tip pixels than the preview can show: a big tip that
      // will be shrunk to fit is drawn at that smaller size to begin with
      // (a 1024 px tip would otherwise cost ~8 MB and several ms per frame).
      const detail = Math.min(1, (shown * devicePixelRatio) / tipSide(brush.size));
      const tip = drawTip(host.core, { ...brush, size: brush.size * detail }, rotation, ink);
      tipCanvas.width = tip.width;
      tipCanvas.height = tip.height;
      tipCanvas.getContext("2d")?.putImageData(tip, 0, 0);
      tipCanvas.style.width = tipCanvas.style.height = `${shown}px`;
      tipCanvas.style.transform = `rotate(${renderer.viewport.rotation}rad)`;
      // Beside the slider, centred on it.
      tipPreview.hidden = false;
      const box = slider.getBoundingClientRect();
      tipPreview.style.top = `${box.top + box.height / 2 - tipPreview.offsetHeight / 2}px`;
    });
  }
  function hideTip() {
    cancelAnimationFrame(tipFrame);
    tipFrame = 0;
    tipPreview.hidden = true;
  }

  // ----- hotbar ------------------------------------------------------------------
  // The shortcuts live in `settings.hotbar` as ids (hotbar.ts); here they
  // become <mx-hotbar> slots, and slot taps become tool changes.

  /**
   * The tools a shortcut can be for, besides brushes: how each looks, when
   * it shows as in use, and what tapping it does. A new tool (fill, …) is
   * one more entry here.
   */
  interface Tool {
    label: string;
    icon: IconName;
    active(): boolean;
    use(): void;
  }
  const TOOLS: Record<string, Tool> = {
    eyedropper: {
      label: "eyedropper",
      icon: "eyedrop",
      active: () => eyedropper,
      use: () => {
        eyedropper = !eyedropper;
      },
    },
    eraser: {
      label: "eraser",
      icon: "eraser",
      active: () => color === 0,
      // The eraser is drawing with transparent (index 0); off again returns
      // to the color it left.
      use: () => {
        color = color === 0 ? pencilColor : 0;
        eyedropper = false;
      },
    },
  };
  /** Brush previews as image URLs: an <img> can show one in many places. */
  const brushImages = new Map(PRESETS.map((p) => [p.name, previews.get(p.name)?.toDataURL()]));
  /** Every id a shortcut may have, in the order "add" offers them. */
  const allShortcuts = [...Object.keys(TOOLS), ...PRESETS.map((p) => brushId(p.name))];
  settings.hotbar = cleanHotbar(settings.hotbar, new Set(allShortcuts));

  /** What a shortcut looks like on the bar, and whether it's in use now. */
  function slotFor(id: string): HotbarSlot {
    const name = brushName(id);
    if (name !== null) {
      const active = preset.name === name && color !== 0 && !eyedropper;
      return { id, label: `${name} brush`, image: brushImages.get(name), active };
    }
    const tool = TOOLS[id];
    return { id, label: tool?.label ?? id, icon: tool?.icon ?? "brush", active: tool?.active() };
  }

  /** A shortcut was tapped. */
  function useShortcut(id: string) {
    const name = brushName(id);
    const brush = name === null ? undefined : PRESETS.find((p) => p.name === name);
    if (brush) {
      // A brush shortcut also leaves the eraser: it's for drawing.
      if (color === 0) color = pencilColor;
      choosePreset(brush);
    } else {
      TOOLS[id]?.use();
    }
    render();
  }

  function setHotbar(ids: string[]) {
    settings.hotbar = ids;
    saveSettings();
    render();
  }

  /** Add a shortcut to the end of the bar, if it isn't there and there's room. */
  function addShortcut(id: string) {
    if (settings.hotbar.includes(id) || settings.hotbar.length >= HOTBAR_MAX) return;
    setHotbar([...settings.hotbar, id]);
  }

  function editHotbar(editing: boolean) {
    hotbar.editing = editing;
    if (!editing) panels.hotbarAdd.open = false;
    render();
  }

  hotbar.addEventListener("hotbar-use", (e) =>
    useShortcut((e as CustomEvent<{ id: string }>).detail.id),
  );
  hotbar.addEventListener("hotbar-edit", (e) =>
    editHotbar((e as CustomEvent<{ editing: boolean }>).detail.editing),
  );
  hotbar.addEventListener("hotbar-remove", (e) => {
    const { id } = (e as CustomEvent<{ id: string }>).detail;
    setHotbar(settings.hotbar.filter((x) => x !== id));
  });
  hotbar.addEventListener("hotbar-move", (e) => {
    const { id, to } = (e as CustomEvent<{ id: string; to: number }>).detail;
    setHotbar(moveShortcut(settings.hotbar, id, to));
  });

  // "+" while editing: a panel of everything not on the bar yet.
  const hotbarMenu = el<Menu>("hotbar-menu");
  hotbar.addEventListener("hotbar-add", () => {
    if (!panels.hotbarAdd.open) group.toggle(panels.hotbarAdd);
  });
  hotbarMenu.addEventListener("choose", (e) => {
    addShortcut((e as CustomEvent<{ id: string }>).detail.id);
    // Nothing left to add, or no room: the panel has done its job.
    if (settings.hotbar.length >= HOTBAR_MAX || hotbarMenu.items.length === 0) {
      panels.hotbarAdd.open = false;
    }
  });

  // From the brushes panel: put the selected brush on the bar.
  const brushToHotbar = el<IconButton>("brush-to-hotbar");
  brushToHotbar.onclick = () => addShortcut(brushId(preset.name));

  el("undo").onclick = () => act(() => doc.undo());
  el("redo").onclick = () => act(() => doc.redo());

  // ----- palette ------------------------------------------------------------------

  /** Select a color to draw with (0 = transparent, the eraser). */
  function selectColor(index: number) {
    color = index;
    if (index !== 0) pencilColor = index;
    eyedropper = false;
    render();
  }
  type ColorEvent = CustomEvent<{ index: number; color: number; original: number }>;
  palette.addEventListener("color-select", (e) =>
    selectColor((e as CustomEvent<{ index: number }>).detail.index),
  );
  palette.addEventListener("add", () =>
    act(() => {
      // A copy of the current color, selected, with the editor open to change it.
      selectColor(doc.addColor(colorOf(color)));
      palette.editing = true;
    }),
  );
  palette.addEventListener("preview", (e) => {
    const { index, color: rgb } = (e as ColorEvent).detail;
    source.preview(index, rgb);
    render();
  });
  palette.addEventListener("commit", (e) => {
    const { index, color: rgb } = (e as ColorEvent).detail;
    source.clear();
    act(() => doc.setColor(index, rgb));
  });
  palette.addEventListener("revert", (e) => {
    const { index, original } = (e as ColorEvent).detail;
    source.clear();
    act(() => doc.setColor(index, original));
    palette.restartEditing();
  });
  palette.addEventListener("add-new", (e) => {
    const { index, color: rgb, original } = (e as ColorEvent).detail;
    source.clear();
    act(() => {
      // The edited swatch goes back as it was; the new color is added.
      doc.setColor(index, original);
      selectColor(doc.addColor(rgb));
    });
    palette.restartEditing();
  });
  const editColor = el<IconButton>("edit-color");
  editColor.onclick = () => {
    palette.replacing = 0; // editing replaces an open "replace with…" question
    palette.editing = !palette.editing;
    render();
  };

  // Removing a color. If the drawing uses it, the palette first asks what
  // should take its place (another color, or transparent); otherwise it just
  // goes. Either way it's one undo step on the palette chain.
  el("remove-color").onclick = () => {
    // Only palette colors can be removed: not transparent, and not a removed
    // color the eyedropper picked up.
    if (!doc.palette().some((c) => c.index === color)) return;
    if (doc.colorInUse(color)) {
      palette.editing = false;
      palette.replacing = color;
      render();
    } else {
      removeColor(color, () => doc.removeColor(color));
    }
  };
  palette.addEventListener("replace", (e) => {
    const { index, replacement } = (e as CustomEvent<{ index: number; replacement: number }>)
      .detail;
    palette.replacing = 0;
    removeColor(index, () => doc.removeColorReplacing(index, replacement), replacement);
  });
  palette.addEventListener("cancel-replace", () => {
    palette.replacing = 0;
    render();
  });
  /**
   * Remove color `index` with `remove`, then select what the pen should
   * draw with next: the replacement, if one was chosen, or else the color
   * beside it in the palette, so the pen keeps drawing.
   */
  function removeColor(index: number, remove: () => void, replacement = 0) {
    const listed = doc.palette().map((c) => c.index);
    const at = listed.indexOf(index);
    const neighbor = listed[at + 1] ?? listed[at - 1] ?? 0;
    act(() => {
      remove();
      if (color === index) selectColor(replacement || neighbor);
    });
  }

  // ----- layers -------------------------------------------------------------------

  type LayerEvent = CustomEvent<{ id: number; visible: boolean; to: number; name: string }>;
  layers.addEventListener("layer-select", (e) => {
    panels.layers.dismiss(); // a delete question was about the old selection
    act(() => doc.selectLayer((e as LayerEvent).detail.id));
  });
  layers.addEventListener("layer-visibility", (e) => {
    const { id, visible } = (e as LayerEvent).detail;
    act(() => doc.setLayerVisible(id, visible));
  });
  layers.addEventListener("layer-move", (e) => {
    // `to` counts rows from the top; the engine counts positions from the
    // bottom of the stack.
    const { id, to } = (e as LayerEvent).detail;
    const count = doc.layers().length;
    act(() => doc.moveLayer(id, count - 1 - to));
  });
  layers.addEventListener("layer-rename", (e) => {
    const { id, name } = (e as LayerEvent).detail;
    act(() => doc.renameLayer(id, name));
  });
  el("add-layer").onclick = () => act(() => doc.addLayer());
  // Deleting asks first, in the panel's title bar, where the button was.
  el("delete-layer").onclick = async () => {
    const id = doc.activeLayer;
    const name = doc.layers().find((l) => l.id === id)?.name ?? "this layer";
    if (await panels.layers.ask(`delete “${name}”?`, "delete")) {
      act(() => doc.deleteLayer(id));
    }
  };

  // Layer thumbnails: one canvas per layer, kept here and shown by the list
  // (the same canvas, redrawn in place). Each remembers what it was drawn
  // from, the layer's pixel version and the palette version, so a stroke
  // redraws only its own layer's thumbnail. Only while the panel is open:
  // nobody sees them otherwise, and big layers cost a few ms each.
  const thumbnails = new Map<number, { canvas: HTMLCanvasElement; drawn: string }>();
  /** The box a thumbnail fits in, in CSS px (layers.ts `.thumb`). */
  const THUMB_BOX = { width: 60, height: 45 };

  function thumbnailFor(id: number): HTMLCanvasElement {
    let entry = thumbnails.get(id);
    if (!entry) {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 0; // empty until first drawn
      entry = { canvas, drawn: "" };
      thumbnails.set(id, entry);
    }
    return entry.canvas;
  }

  /** Redraw the thumbnails whose layer (or the palette) changed since they were drawn. */
  function refreshThumbnails(ids: readonly number[]) {
    // Drawn at the screen's real pixels, then shown at exactly that size:
    // any CSS scaling of a pixel-art thumbnail would drop thin lines.
    const dpr = window.devicePixelRatio || 1;
    // The engine shrinks by a whole-number step to fit a longest side. Pick
    // the smallest step that fits the box both ways, then ask for the
    // longest side that step gives (so wide and tall canvases both fill it
    // as far as whole steps allow).
    const step = Math.max(
      1,
      Math.ceil(doc.width / (THUMB_BOX.width * dpr)),
      Math.ceil(doc.height / (THUMB_BOX.height * dpr)),
    );
    const side = Math.ceil(Math.max(doc.width, doc.height) / step);
    for (const id of ids) {
      const entry = thumbnails.get(id);
      if (!entry) continue;
      const key = `${doc.layerVersion(id)}:${doc.paletteVersion}:${side}`;
      if (entry.drawn === key) continue;
      entry.drawn = key;
      const t = doc.layerThumbnail(id, side);
      entry.canvas.width = t.width;
      entry.canvas.height = t.height;
      entry.canvas.style.width = `${t.width / dpr}px`;
      entry.canvas.style.height = `${t.height / dpr}px`;
      const pixels = new Uint8ClampedArray(t.rgba.buffer);
      entry.canvas.getContext("2d")?.putImageData(new ImageData(pixels, t.width), 0, 0);
    }
    // Forget layers that are gone (a deleted layer brought back by undo
    // just gets a new thumbnail).
    for (const id of thumbnails.keys()) if (!ids.includes(id)) thumbnails.delete(id);
  }

  // ----- actions and settings -----------------------------------------------------

  const menu = el<Menu>("actions-menu");
  menu.items = [
    { id: "save", label: "save .minxel", icon: "save" },
    { id: "save-flat", label: "save without history", icon: "save" },
    { id: "export", label: "export png", icon: "download", choices: ["2×", "4×", "8×", "16×"] },
    { id: "import", label: "import…", icon: "open" },
    { id: "new", label: "new drawing", icon: "add" },
    { id: "settings", label: "settings", icon: "settings" },
  ];
  menu.addEventListener("choose", (e) => {
    const { id, choice } = (e as CustomEvent<{ id: string; choice?: string }>).detail;
    group.closeAll();
    if (id === "save") host.save(true);
    else if (id === "save-flat") host.save(false);
    else if (id === "export") host.exportPng(choice ? Number.parseInt(choice, 10) : 1);
    else if (id === "import") host.importFile();
    else if (id === "new") host.newDrawing();
    else if (id === "settings") group.toggle(panels.settings);
  });

  const settingsMenu = el<Menu>("settings-menu");
  settingsMenu.items = [{ id: "edit-hotbar", label: "edit hotbar", icon: "edit" }];
  settingsMenu.addEventListener("choose", (e) => {
    if ((e as CustomEvent<{ id: string }>).detail.id === "edit-hotbar") {
      group.closeAll();
      editHotbar(true);
    }
  });

  const gridToggle = el<Toggle>("grid-toggle");
  gridToggle.addEventListener("switch", (e) => {
    settings.grid = (e as CustomEvent<{ on: boolean }>).detail.on;
    saveSettings();
    render();
  });
  const undoToggle = el<Toggle>("undo-toggle");
  undoToggle.addEventListener("switch", (e) => {
    settings.undoButtons = (e as CustomEvent<{ on: boolean }>).detail.on;
    saveSettings();
    render();
  });

  // ----- rendering --------------------------------------------------------------

  /**
   * Make a pen color safe to draw with. Colors are kept even when they've
   * left the palette (see `color` above), except:
   * - one removed *with a replacement* shows as the replacement, so the pen
   *   takes the replacement (what the user sees is what they get);
   * - an index with no color at all (a stale or damaged stored index, or a
   *   color replaced by transparency) becomes the first palette color.
   */
  function usable(index: number): number {
    if (index === 0) return 0;
    // Out-of-range or non-integer indices read `undefined` here: no color.
    const shows = doc.resolveTable()[index] ?? 0;
    return shows !== 0 ? shows : (doc.palette()[0]?.index ?? 0);
  }

  /** The color index `index` shows as, 0xRRGGBB, including a live preview. */
  function colorOf(index: number): number {
    const rgba = source.paletteRgba();
    const o = index * 4;
    return ((rgba[o] ?? 0) << 16) | ((rgba[o + 1] ?? 0) << 8) | (rgba[o + 2] ?? 0);
  }

  let shownLayersVersion = -1;
  let shownSlotsKey = "";
  let shownHotbarList: readonly string[] | null = null;

  function render() {
    if (doc.isEditing) return; // nothing changes mid-stroke
    color = usable(color);
    pencilColor = usable(pencilColor);
    const listed = doc.palette();
    const preview = source.previewing;
    palette.colors = listed.map((c) =>
      preview && c.index === preview.index ? { ...c, color: preview.color } : c,
    );
    palette.active = color;
    currentColor.style.background = color === 0 ? "" : cssColor(colorOf(color));
    currentColor.classList.toggle("transparent", color === 0);
    el<IconButton>("edit-color").active = palette.editing;

    brushes.active = preset.name;
    brushes.pixelPerfect = pixelPerfect;
    // The hotbar and its "add" list, handed over only when they changed
    // (render() also runs on every slider move; new arrays would make the
    // components redraw each time).
    const slots = settings.hotbar.map(slotFor);
    const slotsKey = JSON.stringify(slots.map((s) => [s.id, s.active]));
    if (slotsKey !== shownSlotsKey) {
      shownSlotsKey = slotsKey;
      hotbar.slots = slots;
    }
    hotbar.full = settings.hotbar.length >= HOTBAR_MAX;
    if (settings.hotbar !== shownHotbarList) {
      shownHotbarList = settings.hotbar;
      // The "add" panel offers what isn't on the bar.
      hotbarMenu.items = allShortcuts
        .filter((id) => !settings.hotbar.includes(id))
        .map((id) => {
          const slot = slotFor(id);
          return { id, label: slot.label, icon: slot.icon, image: slot.image };
        });
    }
    const brushOnBar = settings.hotbar.includes(brushId(preset.name));
    brushToHotbar.toggleAttribute("disabled", brushOnBar || hotbar.full);
    brushToHotbar.label = brushOnBar
      ? "on the hotbar"
      : hotbar.full
        ? "the hotbar is full"
        : `add ${preset.name} to the hotbar`;

    // Layers, top of the stack first (the engine lists them bottom first).
    // Re-read only when they changed: render() also runs on every slider move.
    if (doc.layersVersion !== shownLayersVersion) {
      shownLayersVersion = doc.layersVersion;
      layers.layers = [...doc.layers()]
        .reverse()
        .map((l) => ({ ...l, thumbnail: thumbnailFor(l.id) }));
    }
    if (panels.layers.open) refreshThumbnails(layers.layers.map((l) => l.id));
    layers.active = doc.activeLayer;
    // The engine refuses to delete the last layer.
    el("delete-layer").toggleAttribute("disabled", layers.layers.length <= 1);

    sizeSlider.label = `${size}px`;
    rotationSlider.label = `${rotation}°`;

    gridToggle.on = settings.grid;
    renderer.grid = settings.grid;
    undoToggle.on = settings.undoButtons;
    el("undo-redo").hidden = !settings.undoButtons;
    const depth = doc.historyDepth;
    el<IconButton>("undo").toggleAttribute("disabled", depth.undo === 0);
    el<IconButton>("redo").toggleAttribute("disabled", depth.redo === 0);
  }

  /** The brush to draw with: the preset, at the chosen size. */
  const currentBrush = (): Brush => ({ ...preset.brush, size, pixelPerfect });

  return {
    get color() {
      return color;
    },
    brush: currentBrush,
    get rotation() {
      return rotation;
    },
    canvasPointer(x, y) {
      group.closeAll();
      // A tap on the drawing ends hotbar editing, and is used up doing so
      // (no stray stroke while arranging).
      if (hotbar.editing) {
        editHotbar(false);
        return true;
      }
      // A tap on the drawing also dismisses an unanswered "replace with…".
      if (palette.replacing !== 0) {
        palette.replacing = 0;
        render();
      }
      if (!eyedropper) return false;
      selectColor(doc.colorAt(x, y));
      return true;
    },
    render,
  };
}

/** The side of `drawTip`'s square for a tip of `size`: its diagonal, plus a margin. */
const tipSide = (size: number) => Math.ceil(size * Math.SQRT2) + 2;

/**
 * One dab of `brush` at full pressure, turned by `rotation` degrees, in
 * color `ink` (0xRRGGBB): the tip preview's picture. Drawn by the real
 * engine on a scratch document just big enough to hold any turn of the tip,
 * so what it shows is exactly what a tap would paint.
 */
function drawTip(core: MinxelCore, brush: Brush, rotation: number, ink: number): ImageData {
  const side = tipSide(brush.size);
  const doc = core.createDocument({ width: side, height: side, colors: [ink] });
  try {
    doc.beginStroke(brush, 1);
    doc.addSamples([{ x: side / 2, y: side / 2, pressure: 1, rotation, time: 0 }]);
    doc.endStroke();
    return new ImageData(new Uint8ClampedArray(doc.compositeRgba()), side);
  } finally {
    doc.dispose();
  }
}

/**
 * A brush preview: a short wave stroked with `brush` (at a size that fits)
 * on a small document, by the real engine, copied into a canvas.
 */
function drawPreview(core: MinxelCore, brush: Brush): HTMLCanvasElement {
  const [w, h] = [36, 15];
  const doc = core.createDocument({ width: w, height: h, colors: [0x3c2837] });
  try {
    doc.beginStroke({ ...brush, size: Math.min(brush.size, 5) }, 1);
    const samples = Array.from({ length: 13 }, (_, i) => ({
      x: 3 + i * 2.5,
      y: h / 2 + Math.sin(i / 2) * 4,
      pressure: 0.4 + 0.6 * Math.sin((i / 12) * Math.PI),
      rotation: 30,
      time: i * 16,
    }));
    doc.addSamples(samples);
    doc.endStroke();
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const pixels = new Uint8ClampedArray(doc.compositeRgba());
    canvas.getContext("2d")?.putImageData(new ImageData(pixels, w), 0, 0);
    return canvas;
  } finally {
    doc.dispose();
  }
}
