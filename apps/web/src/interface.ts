/**
 * The drawing interface: connects the @minxel/ui components in index.html
 * to the document, and keeps the tool state they control (which color,
 * brush, size and rotation the pen draws with, and whether the eyedropper
 * is armed). main.ts asks it what to draw with; drawing-level actions
 * (library, files) go back to main.ts through `InterfaceHost`.
 *
 * Layout (docs/ui-design.md): top left, the wordmark, library, actions menu,
 * full screen and the drawing's name; top right, layers, brushes and the
 * current color (which opens the palette); the right edge, the side bar:
 * size, the hotbar (eyedropper, eraser, brush shortcuts), rotation, and
 * optionally undo/redo. Panels open beside the side bar and close when the
 * drawing is tapped, unless pinned.
 */
import type { Brush, MinxelCore, MinxelDocument } from "@minxel/core";
import type { Renderer } from "@minxel/render";
import {
  type Brushes,
  cssColor,
  type IconButton,
  type Layers,
  type Menu,
  type Palette,
  type Panel,
  PanelGroup,
  type Toggle,
  type VSlider,
} from "@minxel/ui";
import { PRESETS, type Preset } from "./brushes";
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
   * A pointer went down on the canvas. Closes unpinned panels; if the
   * eyedropper is armed, picks the color there and returns true (the
   * pointer is used up: no stroke).
   */
  canvasPointer(docX: number, docY: number): boolean;
  /** Bring every component up to date with the document. */
  render(): void;
}

/** The size slider: 0–1 → 1–120 px, squared so small sizes get most of the travel. */
const MAX_SIZE = 120;
const sizeFrom = (t: number) => Math.max(1, Math.round(1 + t * t * (MAX_SIZE - 1)));
const sliderFrom = (size: number) => Math.sqrt((size - 1) / (MAX_SIZE - 1));
/** The hotbar's brush shortcuts (customizable later: docs/ui-design.md). */
const SHORTCUTS = ["pixel", "round"];

/** Interface settings kept between visits (this browser only). */
interface Settings {
  grid: boolean;
  undoButtons: boolean;
}
const SETTINGS_KEY = "minxel-harness-settings";
function loadSettings(): Settings {
  const defaults: Settings = { grid: true, undoButtons: false };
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

  // ----- tool state -------------------------------------------------------------

  let color = host.startColor;
  /** The color the eraser toggle returns to. */
  let pencilColor = color === 0 ? 8 : color;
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
  };
  const group = new PanelGroup(Object.values(panels));
  const palette = el<Palette>("palette");
  const brushes = el<Brushes>("brushes");
  const layers = el<Layers>("layers");
  const sizeSlider = el<VSlider>("size");
  const rotationSlider = el<VSlider>("rotation");
  const eyedropButton = el<IconButton>("eyedropper");
  const eraserButton = el<IconButton>("eraser");
  const currentColor = el<HTMLButtonElement>("current-color");

  currentColor.onclick = () => group.toggle(panels.palette);
  el("open-brushes").onclick = () => group.toggle(panels.brushes);
  el("open-layers").onclick = () => group.toggle(panels.layers);
  el("open-actions").onclick = () => group.toggle(panels.actions);
  el("open-library").onclick = () => host.showLibrary();

  // ----- full screen ----------------------------------------------------------------
  // Like a video player's button: the page takes the whole screen, browser
  // bars and all gone. Safari before 16.4 only knows the webkit-prefixed
  // names. Browsers that can't do it at all (iPhone Safari, for one) don't
  // get the button.

  const fullscreenButton = el<IconButton>("fullscreen");
  const prefixed = document as Document & {
    webkitFullscreenEnabled?: boolean;
    webkitFullscreenElement?: Element | null;
    webkitExitFullscreen?: () => void;
  };
  const root = document.documentElement as HTMLElement & {
    webkitRequestFullscreen?: () => void;
  };
  const isFullscreen = () =>
    Boolean(document.fullscreenElement ?? prefixed.webkitFullscreenElement);
  fullscreenButton.hidden = !(document.fullscreenEnabled || prefixed.webkitFullscreenEnabled);
  fullscreenButton.onclick = () => {
    // The standard calls return promises that reject if the browser says no
    // (it only allows this right after a tap); nothing to do then.
    const ignore = () => {};
    if (isFullscreen()) {
      if (document.exitFullscreen) document.exitFullscreen().catch(ignore);
      else prefixed.webkitExitFullscreen?.();
    } else if (root.requestFullscreen) {
      root.requestFullscreen().catch(ignore);
    } else {
      root.webkitRequestFullscreen?.();
    }
  };
  // Leaving can also happen without the button (Esc, a system gesture).
  for (const type of ["fullscreenchange", "webkitfullscreenchange"]) {
    document.addEventListener(type, () => render());
  }

  // ----- brushes ------------------------------------------------------------------

  /** Each preset's preview: a short wave drawn with it by the real engine. */
  const previews = new Map(PRESETS.map((p) => [p.name, drawPreview(host.core, p.brush)]));

  function choosePreset(p: Preset) {
    preset = p;
    size = p.brush.size;
    sizeSlider.value = sliderFrom(size);
    eyedropper = false;
    render();
  }
  brushes.addEventListener("select", (e) => {
    const p = PRESETS.find((x) => x.name === (e as CustomEvent<{ name: string }>).detail.name);
    if (p) choosePreset(p);
  });
  brushes.addEventListener("pixel-perfect", (e) => {
    pixelPerfect = (e as CustomEvent<{ on: boolean }>).detail.on;
    render();
  });

  // ----- side bar -----------------------------------------------------------------

  sizeSlider.value = sliderFrom(size);
  sizeSlider.addEventListener("slide", (e) => {
    size = sizeFrom((e as CustomEvent<{ value: number }>).detail.value);
    render();
    showTip(sizeSlider);
  });
  rotationSlider.value = 0.5;
  rotationSlider.addEventListener("slide", (e) => {
    rotation = Math.round(((e as CustomEvent<{ value: number }>).detail.value - 0.5) * 360);
    render();
    showTip(rotationSlider);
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
      const ink = doc.palette().find((c) => c.index === (color || pencilColor))?.color ?? 0;
      const tip = drawTip(host.core, currentBrush(), rotation, ink);
      tipCanvas.width = tip.width;
      tipCanvas.height = tip.height;
      tipCanvas.getContext("2d")?.putImageData(tip, 0, 0);
      const onScreen = tip.width * renderer.viewport.scale;
      const shown = Math.min(TIP_MAX, Math.max(TIP_MIN, onScreen));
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

  eyedropButton.onclick = () => {
    eyedropper = !eyedropper;
    render();
  };
  // The eraser is drawing with transparent (index 0); off again returns to
  // the color it left.
  eraserButton.onclick = () => {
    color = color === 0 ? pencilColor : 0;
    eyedropper = false;
    render();
  };

  // Brush shortcuts, after the eyedropper and eraser.
  const hotbar = el("hotbar");
  for (const name of SHORTCUTS) {
    const p = PRESETS.find((x) => x.name === name);
    if (!p) continue;
    const button = document.createElement("button");
    button.className = "shortcut";
    button.dataset.preset = name;
    button.title = `${name} brush`;
    const preview = previews.get(name);
    if (preview) button.append(preview.cloneNode(true) as HTMLCanvasElement);
    // Cloning a canvas copies its size but not its pixels: copy those too.
    const clone = button.querySelector("canvas");
    if (clone && preview) clone.getContext("2d")?.drawImage(preview, 0, 0);
    button.onclick = () => choosePreset(p);
    hotbar.append(button);
  }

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
  palette.addEventListener("select", (e) =>
    selectColor((e as CustomEvent<{ index: number }>).detail.index),
  );
  palette.addEventListener("add", () =>
    act(() => {
      // A copy of the current color, selected, with the editor open to change it.
      const current = doc.palette().find((c) => c.index === color)?.color ?? 0x000000;
      selectColor(doc.addColor(current));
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
    if (color === 0) return; // transparent isn't a palette color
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

  type LayerEvent = CustomEvent<{ id: number; visible: boolean; step: number }>;
  layers.addEventListener("select", (e) => act(() => doc.selectLayer((e as LayerEvent).detail.id)));
  layers.addEventListener("visibility", (e) => {
    const { id, visible } = (e as LayerEvent).detail;
    act(() => doc.setLayerVisible(id, visible));
  });
  layers.addEventListener("move", (e) => {
    const { id, step } = (e as LayerEvent).detail;
    const ids = doc.layers().map((l) => l.id);
    const to = ids.indexOf(id) + step;
    if (to >= 0 && to < ids.length) act(() => doc.moveLayer(id, to));
  });
  layers.addEventListener("rename", (e) => {
    const { id } = (e as LayerEvent).detail;
    const current = doc.layers().find((l) => l.id === id);
    const name = prompt("Layer name", current?.name);
    if (name !== null) act(() => doc.renameLayer(id, name));
  });
  layers.addEventListener("delete", (e) => act(() => doc.deleteLayer((e as LayerEvent).detail.id)));
  el("add-layer").onclick = () => act(() => doc.addLayer());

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
    group.closeUnpinned();
    if (id === "save") host.save(true);
    else if (id === "save-flat") host.save(false);
    else if (id === "export") host.exportPng(choice ? Number.parseInt(choice, 10) : 1);
    else if (id === "import") host.importFile();
    else if (id === "new") host.newDrawing();
    else if (id === "settings") group.toggle(panels.settings);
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

  function render() {
    if (doc.isEditing) return; // nothing changes mid-stroke
    const listed = doc.palette();
    // If the pencil's color was removed, fall back to the eraser.
    if (color !== 0 && !listed.some((c) => c.index === color)) color = 0;
    const preview = source.previewing;
    palette.colors = listed.map((c) =>
      preview && c.index === preview.index ? { ...c, color: preview.color } : c,
    );
    palette.active = color;
    const shown = palette.colors.find((c) => c.index === color);
    currentColor.style.background = shown ? cssColor(shown.color) : "";
    currentColor.classList.toggle("transparent", color === 0);
    el<IconButton>("edit-color").active = palette.editing;

    brushes.brushes = PRESETS.map((p) => ({ name: p.name, preview: previews.get(p.name) ?? null }));
    brushes.active = preset.name;
    brushes.pixelPerfect = pixelPerfect;
    for (const b of hotbar.querySelectorAll<HTMLElement>(".shortcut")) {
      b.classList.toggle("active", b.dataset.preset === preset.name && color !== 0 && !eyedropper);
    }
    eyedropButton.active = eyedropper;
    eraserButton.active = color === 0;

    // Layers, top of the stack first (the engine lists them bottom first).
    layers.layers = [...doc.layers()].reverse();
    layers.active = doc.activeLayer;

    sizeSlider.label = `${size}px`;
    rotationSlider.label = `${rotation}°`;

    gridToggle.on = settings.grid;
    renderer.grid = settings.grid;
    undoToggle.on = settings.undoButtons;
    el("undo-redo").hidden = !settings.undoButtons;
    const depth = doc.historyDepth;
    el<IconButton>("undo").toggleAttribute("disabled", depth.undo === 0);
    el<IconButton>("redo").toggleAttribute("disabled", depth.redo === 0);

    const full = isFullscreen();
    fullscreenButton.icon = full ? "contract" : "expand";
    fullscreenButton.label = full ? "leave full screen" : "full screen";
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
      group.closeUnpinned();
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

/**
 * One dab of `brush` at full pressure, turned by `rotation` degrees, in
 * color `ink` (0xRRGGBB): the tip preview's picture. Drawn by the real
 * engine on a scratch document just big enough to hold any turn of the tip
 * (its diagonal), so what it shows is exactly what a tap would paint.
 */
function drawTip(core: MinxelCore, brush: Brush, rotation: number, ink: number): ImageData {
  const side = Math.ceil(brush.size * Math.SQRT2) + 2;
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
