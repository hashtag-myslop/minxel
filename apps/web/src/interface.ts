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
import {
  type Brush,
  type Chain,
  type ColorizeOptions,
  type FillExtent,
  type FillOptions,
  type FillSource,
  type LayerLock,
  type LayerRole,
  MAX_BRUSH_SIZE,
  MAX_FILL_GAP,
  MAX_SPECK,
  type MinxelCore,
  type MinxelDocument,
  type SelectMode,
} from "@minxel/core";
import type { Renderer } from "@minxel/render";
import {
  cssColor,
  type Hotbar,
  type HotbarSlot,
  ICONS,
  type IconButton,
  type IconName,
  type LayerRow,
  type Layers,
  type Menu,
  type MenuItem,
  type Palette,
  type Panel,
  PanelGroup,
  type Range,
  type Tile,
  type Tiles,
  type Toggle,
  type VSlider,
} from "@minxel/ui";
import { present } from "./arrangement";
import type { BrushLibrary } from "./brush-library";
import { BrushPictures } from "./brush-pictures";
import { createStudio, PAD_ZOOM } from "./brush-studio";
import {
  brushShortcut,
  cleanHotbar,
  DEFAULT_HOTBAR,
  HOTBAR_MAX,
  moveShortcut,
  shortcutBrush,
} from "./hotbar";
import type { PreviewSource } from "./preview-source";
import type { SelectResult, SelectShape } from "./selection-tools";
import { fitThumbnail } from "./thumbnail-fit";
import { TipPreview } from "./tip-preview";
import { TransformSession } from "./transform-session";

/**
 * The history the drawing's own undo controls act on: the active layer's
 * (owner, 2026-12-28). The two-finger and three-finger taps, the keyboard
 * and the side bar's buttons all use it, so they only ever undo drawing.
 * The palette and layers panels have undo and redo buttons for their own
 * histories (`PALETTE_HISTORY`, `LAYERS_HISTORY`).
 */
export function drawingHistory(doc: MinxelDocument): Chain {
  return { kind: "layer", layerId: doc.activeLayer };
}

/** The palette's history: colors added, edited, removed or replaced. */
const PALETTE_HISTORY: Chain = { kind: "palette" };
/** The layer list's history: layers added, deleted, moved or renamed. */
const LAYERS_HISTORY: Chain = { kind: "layers" };

/** What the interface needs from its page. */
export interface InterfaceHost {
  core: MinxelCore;
  /** The brush library, loaded (`BrushLibrary.open`). */
  library: BrushLibrary;
  doc: MinxelDocument;
  renderer: Renderer;
  source: PreviewSource;
  /** Run a document change, report errors, and re-render the interface. */
  act(action: () => void): void;
  /** The pencil's palette index to start with. */
  startColor: number;
  showLibrary(): void;
  newDrawing(): void;
  /** Open the palette library (palette-library.ts) for this drawing. */
  openPaletteLibrary(): void;
  importFile(): void;
  save(history: boolean): void;
  exportPng(scale: number): void;
}

export interface Interface {
  /** The pencil's palette index (0 erases). */
  readonly color: number;
  /** The brush to draw with: the library brush, at the pen's size. */
  brush(): Brush;
  /** What went wrong loading the stored brush library, for the page to show. */
  readonly libraryProblems: readonly string[];
  /**
   * The brush's rotation on the document, in degrees: what the pen paints
   * with. The slider sets the angle *on screen* (owner: brush rotation is
   * independent of the canvas's), so this is the slider minus the view's
   * current turn.
   */
  readonly rotation: number;
  /**
   * A pointer went down on the canvas. Closes the panels; if the
   * eyedropper is armed, picks the color there and returns true (the
   * pointer is used up: no stroke).
   */
  canvasPointer(docX: number, docY: number): boolean;
  /** Bring every component up to date with the document. */
  render(): void;
  /**
   * Whether something covers the drawing (the brush studio): its keyboard
   * shortcuts should wait, as they would change a drawing out of sight.
   */
  readonly busy: boolean;
  /**
   * The fill (bucket) tool, if it's armed: a press on the canvas fills
   * instead of drawing, with these choices (its options bar). Null when it
   * isn't armed.
   */
  readonly fill: FillOptions | null;
  /**
   * The select tool, if it's armed: a press on the canvas drags out
   * `shape`, combined with the selection by `mode`. Null when it isn't.
   */
  readonly select: { shape: SelectShape; mode: SelectMode } | null;
  /**
   * The transform in progress, if any: presses on the canvas work its box
   * (transform-session.ts). Null when there isn't one.
   */
  readonly transform: TransformSession | null;
  /**
   * A select drag ended: select what it shows, combined by `mode`. A tap
   * selects nothing (in "replace" mode; in the others it changes nothing).
   * Throws on a refusal: call inside `act`.
   */
  applySelection(result: SelectResult, mode: SelectMode): void;
  /** Start a transform (the transform tool's tap, or the select bar's). */
  beginTransform(): void;
  /** End the transform in progress, if any: kept (`keep`), or put back. */
  finishTransform(keep: boolean): void;
  /**
   * Undo (or redo) a drawing step: on the selected layer, or, during a
   * transform, the transform's own working steps (owner, 2026-12-30).
   * Every way to undo the drawing comes here: keys, finger taps, buttons.
   */
  stepDrawing(redo: boolean): void;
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
  /**
   * Where the fill tool finds its region: the selected layer, everything
   * visible, or the reference layers (lineart on other layers) (owner,
   * 2026-12-28: the layer by default; all are useful).
   */
  fillSource: FillSource;
  /** How far the fill tool reaches: the connected area, or every pixel of
   * the tapped color (owner, 2026-12-28; connected by default). */
  fillExtent: FillExtent;
  /** Whether the fill tool closes small gaps in lines (owner, 2026-12-29;
   * off by default), and the widest it closes, in pixels. */
  fillCloseGaps: boolean;
  fillGapSize: number;
  /** The select tool's shape (a rectangle or a lasso), and how a new
   *  shape combines with the selection (owner, 2026-12-30; a rectangle,
   *  replacing, to start). */
  selectShape: SelectShape;
  selectMode: SelectMode;
  /** Colorize's own: closing gaps (off by default) and how wide, and the
   *  speck size (unhinted areas smaller than this merge), in pixels. */
  colorizeCloseGaps: boolean;
  colorizeGapSize: number;
  colorizeSpecks: number;
  /** Whether the status line shows the view and autosave info on wider
   * screens (owner, 2026-12-28; on by default). Problems show regardless. */
  statusLine: boolean;
  /** Hotbar shortcut ids, top first (hotbar.ts). Cleaned before use. */
  hotbar: string[];
  /** The brush studio's folded editor sections (brush-studio.ts). */
  studioFolded: string[];
}
/** How long a problem shows under the top row, when the status line sits
 * there (owner, 2026-12-29: "coming forward briefly"). */
const PROBLEM_MS = 4000;
const SETTINGS_KEY = "minxel-harness-settings";
function loadSettings(): Settings {
  const defaults: Settings = {
    grid: true,
    undoButtons: false,
    fillSource: "layer",
    fillExtent: "connected",
    fillCloseGaps: false,
    fillGapSize: 4,
    selectShape: "rect",
    selectMode: "replace",
    colorizeCloseGaps: false,
    colorizeGapSize: 4,
    colorizeSpecks: DEFAULT_SPECKS,
    statusLine: true,
    hotbar: [...DEFAULT_HOTBAR],
    studioFolded: [],
  };
  try {
    return { ...defaults, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") };
  } catch {
    return defaults;
  }
}

/** Colorize's speck size to start with: hatching's gaps, a stray pixel or
 *  two, not small shapes. And the slider's top (the engine takes more). */
const DEFAULT_SPECKS = 16;
const MAX_SPECKS_SETTING = 256;
/** How long after the last change a colorize preview is remade, at the
 *  least: long enough that a burst of strokes remakes it once. (Longer on
 *  big canvases: see `keepPreviewUpToDate`.) */
const PREVIEW_DELAY_MS = 250;

/** A gap size from storage (or a slider), even and in range: in twos, as
 *  the engine's brush has a radius of whole pixels, half the gap rounded
 *  up, so an odd size acts as the even one above it. */
function evenGapSize(value: unknown): number {
  const size = Math.ceil(Number(value) / 2) * 2;
  return Number.isFinite(size) ? Math.min(Math.max(size, 2), MAX_FILL_GAP) : 4;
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
  // The brush library (brush-library.ts) and pictures of its brushes.
  const library = host.library;
  // The library saves after a pause in editing; leaving the page (or iOS
  // putting the tab away) mustn't lose the last edit.
  // Only unsaved edits are written: another tab may have saved since.
  const saveLibrary = () => library.flush();
  window.addEventListener("pagehide", saveLibrary);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") saveLibrary();
  });
  const pictures = new BrushPictures(host.core);
  /** The pen's brush: an id in the library. */
  let brushId = library.brush("round") ? "round" : (library.brushes[0]?.id ?? "");
  /** The pen's size (the side bar's slider); starts at the brush's own. */
  let size = library.brush(brushId)?.settings.size ?? 12;
  let rotation = 0;
  let eyedropper = false;
  /**
   * Whether the fill tool is armed. A mode like the eyedropper (the two
   * exclude each other), but it keeps the color: with the eraser, a fill
   * erases. Choosing a brush leaves it, as it leaves the eyedropper.
   */
  let filling = false;
  /**
   * Whether the select tool is armed: a press on the canvas drags out a
   * selection (main.ts). A mode like fill and the eyedropper (the three
   * exclude each other); choosing a brush leaves it.
   */
  let selecting = false;
  /**
   * The transform in progress (transform-session.ts), if any. While there
   * is one, presses on the canvas work its box, and the drawing's undo and
   * redo step through its working steps (`stepDrawing`). The document is
   * mid-edit meanwhile, so most else waits: using another tool, or leaving
   * the drawing, keeps the transform first.
   */
  let transform: TransformSession | null = null;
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
    fill: el<Panel>("fill-panel"),
    select: el<Panel>("select-panel"),
    colorize: el<Panel>("colorize-panel"),
    // (main.ts opens these two, the library through
    // `host.openPaletteLibrary`, the swap from the library: listed here so
    // opening another panel closes them, as for the rest.)
    palettes: el<Panel>("palettes-panel"),
    swap: el<Panel>("swap-panel"),
  };
  const group = new PanelGroup(Object.values(panels));
  const palette = el<Palette>("palette");
  const brushes = el<Tiles>("brushes");
  const layers = el<Layers>("layers");
  const sizeSlider = el<VSlider>("size");
  const rotationSlider = el<VSlider>("rotation");
  const hotbar = el<Hotbar>("hotbar");
  const currentColor = el<HTMLButtonElement>("current-color");

  currentColor.onclick = () => group.toggle(panels.palette);
  el("open-palette-library").onclick = () => {
    group.closeAll();
    host.openPaletteLibrary();
  };
  el("open-brushes").onclick = () => group.toggle(panels.brushes);
  el("open-layers").onclick = () => {
    group.toggle(panels.layers);
    render(); // its thumbnails are only kept up to date while it's open
  };
  el("open-actions").onclick = () => group.toggle(panels.actions);
  el("open-library").onclick = () => host.showLibrary();

  // ----- brushes ------------------------------------------------------------------

  /** Make library brush `id` the pen's brush, at the brush's own size. */
  function chooseBrush(id: string) {
    const b = library.brush(id);
    if (!b) return;
    brushId = id;
    size = b.settings.size;
    sizeSlider.value = sliderFrom(size, maxSize);
    eyedropper = false;
    filling = false;
    selecting = false;
    finishTransform(true);
    render();
  }
  brushes.addEventListener("tile-select", (e) =>
    chooseBrush((e as CustomEvent<{ id: string }>).detail.id),
  );
  // The brushes' groups fold here too; arranging them is the studio's job.
  brushes.addEventListener("group-open", (e) => {
    const { id, open } = (e as CustomEvent<{ id: string; open: boolean }>).detail;
    library.setGroupOpen("brushes", id, open);
  });

  // The brush studio (brush-studio.ts): the full-screen brush editor.
  const studio = createStudio({
    core: host.core,
    library,
    pictures,
    chooseBrush,
    penBrush: () => currentBrush(),
    ink: () => colorOf(color || pencilColor),
    rotation: () => rotation,
    // Stored settings aren't checked on loading (loadSettings): names only.
    foldedSections: () =>
      Array.isArray(settings.studioFolded)
        ? settings.studioFolded.filter((x) => typeof x === "string")
        : [],
    setFoldedSections: (names) => {
      settings.studioFolded = [...names];
      saveSettings();
    },
  });
  el("edit-brush").onclick = () => {
    group.closeAll();
    studio.open(brushId);
  };

  // Whenever the library changes (in the studio): the pen's brush may be
  // gone, and the hotbar may hold shortcuts to deleted brushes.
  library.onChange(() => {
    if (!library.brush(brushId)) chooseBrush(library.brushes[0]?.id ?? "");
    const cleaned = cleanHotbar(settings.hotbar, new Set(allShortcuts()));
    if (cleaned.length !== settings.hotbar.length) setHotbar(cleaned);
    else render();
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

  // The tip preview (tip-preview.ts): while either slider moves, one dab
  // of the brush beside it, at one draw per frame however many moves come.
  const tipPreview = new TipPreview(el("tip-preview"), el("tip-outline"), host.core);
  let tipFrame = 0;
  function showTip(slider: VSlider) {
    if (tipFrame) return;
    tipFrame = requestAnimationFrame(() => {
      tipFrame = 0;
      // The pen's color, or for the eraser the color it returns to.
      const ink = colorOf(color || pencilColor);
      // In the studio the sliders act on the scratch pad, which is shown at
      // its own zoom and never turned: preview what the pad would paint.
      if (studio.isOpen) {
        tipPreview.show(studio.padBrush(), rotation, ink, { scale: PAD_ZOOM, rotation: 0 }, slider);
      } else {
        tipPreview.show(currentBrush(), docRotation(), ink, renderer.viewport, slider);
      }
    });
  }
  function hideTip() {
    cancelAnimationFrame(tipFrame);
    tipFrame = 0;
    tipPreview.hide();
  }

  // ----- hotbar ------------------------------------------------------------------
  // The shortcuts live in `settings.hotbar` as ids (hotbar.ts); here they
  // become <mx-hotbar> slots, and slot taps become tool changes.

  /**
   * The tools a shortcut can be for, besides brushes: how each looks, when
   * it shows as in use, and what tapping it does. A new tool (fill, …) is
   * one more entry here. In "add to hotbar" they're the "tools" section,
   * with "undo / redo" (`UNDO_REDO`).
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
        if (eyedropper) filling = selecting = false;
      },
    },
    // A press on the canvas fills the region there (main.ts); see
    // `filling`.
    fill: {
      label: "fill",
      icon: "fill",
      active: () => filling,
      use: () => {
        filling = !filling;
        if (filling) eyedropper = selecting = false;
      },
    },
    // A press on the canvas drags out a selection (main.ts); see
    // `selecting`. Its bar picks the shape, and how it combines.
    select: {
      label: "select",
      icon: "select",
      active: () => selecting,
      use: () => {
        selecting = !selecting;
        if (selecting) eyedropper = filling = false;
      },
    },
    // Lifts what's selected on the selected layer (all of it, with nothing
    // selected) to move, scale, turn or flip; tapped again, keeps it.
    transform: {
      label: "transform",
      icon: "transform",
      active: () => transform !== null,
      use: () => (transform ? finishTransform(true) : beginTransform()),
    },
    eraser: {
      label: "eraser",
      icon: "eraser",
      active: () => color === 0,
      // The eraser is drawing with transparent (index 0); off again returns
      // to the color it left.
      use: () => {
        color = color === 0 ? pencilColor : 0;
        eyedropper = selecting = false;
      },
    },
  };
  /**
   * "Undo / redo" in "add to hotbar": not a slot, but the side bar's undo
   * and redo pair, below the rotation slider (owner, 2026-12-28). Adding it
   * shows the pair, as the setting does; while arranging, the pair gets a
   * × like a slot's, which hides it again.
   */
  const UNDO_REDO = "undo-redo";
  function showUndoButtons(on: boolean) {
    settings.undoButtons = on;
    saveSettings();
    render();
  }
  /** Every id a shortcut may have, in the order "add" offers them. */
  const allShortcuts = () => [
    ...Object.keys(TOOLS),
    ...library.brushes.map((b) => brushShortcut(b.id)),
  ];
  settings.hotbar = cleanHotbar(settings.hotbar, new Set(allShortcuts()));

  /** A brush's picture: a stroke made with it (redrawn when it's edited). */
  const pictureOf = (id: string) => {
    const brush = library.resolve(id);
    return brush ? pictures.stroke(brush) : undefined;
  };

  /** What a shortcut looks like on the bar, and whether it's in use now. */
  function slotFor(id: string): HotbarSlot {
    const target = shortcutBrush(id);
    if (target !== null) {
      const active =
        brushId === target && color !== 0 && !eyedropper && !filling && !selecting && !transform;
      const name = library.brush(target)?.name ?? target;
      return { id, label: `${name} brush`, image: pictureOf(target), active };
    }
    const tool = TOOLS[id];
    return { id, label: tool?.label ?? id, icon: tool?.icon ?? "brush", active: tool?.active() };
  }

  /** A shortcut was tapped. */
  function useShortcut(id: string) {
    const target = shortcutBrush(id);
    if (target !== null) {
      // A brush shortcut also leaves the eraser: it's for drawing.
      if (color === 0) color = pencilColor;
      chooseBrush(target);
    } else {
      // Another tool keeps the transform in progress first.
      if (id !== "transform") finishTransform(true);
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
    const { id } = (e as CustomEvent<{ id: string }>).detail;
    if (id === UNDO_REDO) showUndoButtons(true);
    else addShortcut(id);
    // Nothing left that can be added (render() has just refreshed the
    // list): the panel has done its job.
    if (hotbarMenu.items.length === 0) panels.hotbarAdd.open = false;
  });

  // From the brushes panel: put the selected brush on the bar.
  const brushToHotbar = el<IconButton>("brush-to-hotbar");
  brushToHotbar.onclick = () => addShortcut(brushShortcut(brushId));

  // Undo and redo, one pair per history: the side bar's for the drawing
  // (as the gestures), each panel's for its own (`drawingHistory`).
  const historyButtons: [undo: string, redo: string, chain: () => Chain][] = [
    ["undo", "redo", () => drawingHistory(doc)],
    ["palette-undo", "palette-redo", () => PALETTE_HISTORY],
    ["layers-undo", "layers-redo", () => LAYERS_HISTORY],
  ];
  for (const [undo, redo, chain] of historyButtons) {
    // The side bar's pair rests while the hotbar is arranged, as the
    // shortcuts do: there, only its × counts. (The panels' pairs don't.)
    const rests = () => undo === "undo" && hotbar.editing;
    // The side bar's pair is the drawing's: `stepDrawing` (which knows
    // about transforms). The panels' act on their own histories.
    const drawing = undo === "undo";
    el(undo).onclick = () =>
      rests() || (drawing ? stepDrawing(false) : act(() => doc.undo(chain())));
    el(redo).onclick = () =>
      rests() || (drawing ? stepDrawing(true) : act(() => doc.redo(chain())));
  }
  // The side bar pair's ×, shown while arranging the hotbar: hides it.
  const undoRedoRemove = el<HTMLButtonElement>("undo-redo-remove");
  undoRedoRemove.innerHTML = `<span>${ICONS.close}</span>`;
  undoRedoRemove.onclick = () => showUndoButtons(false);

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

  type LayerEvent = CustomEvent<{
    id: number;
    visible: boolean;
    lock: LayerLock;
    reference: boolean;
    to: number;
    parent: number | null;
    folded: boolean;
    name: string;
  }>;
  layers.addEventListener("layer-select", (e) =>
    act(() => doc.selectLayer((e as LayerEvent).detail.id)),
  );
  layers.addEventListener("layer-visibility", (e) => {
    const { id, visible } = (e as LayerEvent).detail;
    act(() => doc.setLayerVisible(id, visible));
  });
  // A lock is saved with the drawing but isn't history (undo never unlocks);
  // the panel asks for the next lock in turn (none → alpha → full).
  layers.addEventListener("layer-lock", (e) => {
    const { id, lock } = (e as LayerEvent).detail;
    act(() => doc.setLayerLock(id, lock));
  });
  // From a row's tray (swipe left): a reference layer is lineart that
  // fills seeing "reference" find their area in, wherever they paint (saved,
  // not history, like a lock); a duplicate is a copy just above, selected
  // (one step in the layers panel's undo).
  layers.addEventListener("layer-reference", (e) => {
    const { id, reference } = (e as LayerEvent).detail;
    act(() => doc.setLayerReference(id, reference));
  });
  layers.addEventListener("layer-duplicate", (e) =>
    act(() => doc.duplicateLayer((e as LayerEvent).detail.id)),
  );
  layers.addEventListener("layer-move", (e) => {
    // `to` counts rows from the top; the engine counts positions from the
    // bottom of the stack. (For a group, both are its own row's place.)
    const { id, to, parent } = (e as LayerEvent).detail;
    const count = doc.layers().length;
    act(() => doc.moveLayer(id, count - 1 - to, parent));
  });
  // A group folded shut or open: saved with the drawing, not history.
  layers.addEventListener("layer-fold", (e) => {
    const { id, folded } = (e as LayerEvent).detail;
    act(() => doc.setGroupFolded(id, folded));
  });
  layers.addEventListener("layer-rename", (e) => {
    const { id, name } = (e as LayerEvent).detail;
    act(() => doc.renameLayer(id, name));
  });
  el("add-layer").onclick = () => act(() => doc.addLayer());
  // The selected layer's other actions (the ones not in its row's tray):
  // ⋯ shows them over the list, and choosing one (or ⋯ again) puts them
  // away.
  const layerMenu = el<Menu>("layer-menu");
  // Closing the panel puts the menu away too (it's for that moment's layer).
  new MutationObserver(() => {
    if (!panels.layers.open) layerMenu.hidden = true;
  }).observe(panels.layers, { attributes: true, attributeFilter: ["open"] });
  // (Never for colorize's working layers: ⋯ rests on them, see render.)
  // What it holds depends on what's selected: a group's actions for a
  // group; for a layer, putting it in a new group (unless it's in one:
  // groups go one level deep), merging down and splitting. Set in render.
  const LAYER_ACTIONS = {
    group: { id: "group", label: "put in a new group", icon: "group" },
    mergeDown: { id: "merge-down", label: "merge down", icon: "mergeDown" },
    split: { id: "split", label: "split by color", icon: "split" },
    mergeGroup: { id: "merge-group", label: "merge group into one layer", icon: "mergeDown" },
    ungroup: { id: "ungroup", label: "ungroup", icon: "open" },
  } satisfies Record<string, MenuItem>;
  /** The menu for the selected layer (see LAYER_ACTIONS). */
  function layerMenuItems(): MenuItem[] {
    const active = doc.layers().find((l) => l.id === doc.activeLayer);
    const a = LAYER_ACTIONS;
    if (active?.group) return [a.mergeGroup, a.ungroup];
    return active?.parent != null ? [a.mergeDown, a.split] : [a.group, a.mergeDown, a.split];
  }
  el("layer-more").onclick = () => {
    layerMenu.hidden = !layerMenu.hidden;
  };
  layerMenu.addEventListener("choose", (e) => {
    const { id } = (e as CustomEvent<{ id: string }>).detail;
    layerMenu.hidden = true;
    // This layer painted over the one below, as one: one step in the
    // layers panel's undo. (The engine says why a merge is refused: the
    // bottom layer, hidden or locked.) A group merges the same way: its
    // layers, flattened, into one in its place.
    if (id === "merge-down" || id === "merge-group") {
      act(() => doc.mergeLayerDown(doc.activeLayer));
    }
    // Groups: a new one holding the selected layer, or the selected one
    // taken away (its layers stay). One undo step each.
    if (id === "group") act(() => doc.groupLayer(doc.activeLayer));
    if (id === "ungroup") act(() => doc.ungroup(doc.activeLayer));
    // One layer per color, in its place (one undo step in the layers
    // history). A layer of one color has nothing to split: say so.
    if (id === "split") {
      act(() => {
        if (doc.splitLayerByColor(doc.activeLayer).length === 0) {
          throw new Error("nothing to split: the layer has fewer than two colors");
        }
      });
    }
  });
  /**
   * The open delete question's layer, and the layer list it was asked
   * about. If either changes before it's answered (another layer selected,
   * an undo, a rename), the question no longer says what it would do, so
   * `render()` takes it away.
   */
  let deleteAsked: { id: number; layersVersion: number } | null = null;
  // Deleting asks first, in the panel's title bar, where the button was.
  el("delete-layer").onclick = async () => {
    const id = doc.activeLayer;
    const name = doc.layers().find((l) => l.id === id)?.name ?? "this layer";
    deleteAsked = { id, layersVersion: doc.layersVersion };
    const yes = await panels.layers.ask(`delete “${name}”?`, "delete");
    deleteAsked = null;
    if (yes) act(() => doc.deleteLayer(id));
  };

  // Layer thumbnails: one canvas per layer, kept here and shown by the list
  // (the same canvas, redrawn in place). Each remembers what it was drawn
  // from, the layer's pixel version and the palette version, so a stroke
  // redraws only its own layer's thumbnail. Only while the panel is open:
  // nobody sees them otherwise, and big layers cost a few ms each.
  //
  // A group's thumbnail is its layers flattened (the engine does that for a
  // group id), drawn into a smaller box so the list can frame it as a
  // folder (owner, 2026-12-30). It's redrawn when any of its layers' pixels
  // change, one is switched on or off, or one moves in or out.
  const thumbnails = new Map<number, { canvas: HTMLCanvasElement; drawn: string }>();
  /** The box a layer's thumbnail fits in, in CSS px (layers.ts `.thumb`). */
  const THUMB_BOX = { width: 60, height: 45 };
  /** The box a group's fits in, inside its folder frame (layers.ts `.folder`). */
  const GROUP_THUMB_BOX = { width: 50, height: 33 };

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
  function refreshThumbnails(rows: readonly LayerRow[]) {
    // Drawn at the screen's real pixels and shown at exactly that size (or
    // a whole multiple, for small canvases): any other CSS scaling of a
    // pixel-art thumbnail would drop or smear thin lines. See thumbnail-fit.ts.
    const dpr = window.devicePixelRatio || 1;
    const fitIn = (box: { width: number; height: number }) =>
      fitThumbnail(
        doc.width,
        doc.height,
        Math.floor(box.width * dpr),
        Math.floor(box.height * dpr),
      );
    const layerFit = fitIn(THUMB_BOX);
    const groupFit = fitIn(GROUP_THUMB_BOX);
    // Every layer's pixel version in one engine call.
    const versions = doc.layerVersions();
    for (const row of rows) {
      const entry = thumbnails.get(row.id);
      if (!entry) continue;
      const fit = row.group ? groupFit : layerFit;
      // What the picture is made of: the layer's pixels, or for a group,
      // each of its layers' pixels and whether it's switched on.
      const source = row.group
        ? rows
            .filter((l) => l.parent === row.id)
            .map((l) => `${l.id}.${versions.get(l.id)}.${l.visible ? 1 : 0}`)
            .join(",")
        : `${versions.get(row.id)}`;
      // Anything that changes the picture or its size on screen.
      const key = `${source}:${doc.paletteVersion}:${fit.maxSide}:${dpr}`;
      if (entry.drawn === key) continue;
      entry.drawn = key;
      const t = doc.layerThumbnail(row.id, fit.maxSide);
      entry.canvas.width = t.width;
      entry.canvas.height = t.height;
      entry.canvas.style.width = `${(t.width * fit.enlarge) / dpr}px`;
      entry.canvas.style.height = `${(t.height * fit.enlarge) / dpr}px`;
      const pixels = new Uint8ClampedArray(t.rgba.buffer);
      entry.canvas.getContext("2d")?.putImageData(new ImageData(pixels, t.width), 0, 0);
    }
    // Forget layers that are gone (a deleted layer brought back by undo
    // just gets a new thumbnail).
    const live = new Set(rows.map((l) => l.id));
    for (const id of thumbnails.keys()) if (!live.has(id)) thumbnails.delete(id);
  }

  // The screen's pixel density can change (browser zoom, another display):
  // thumbnails are drawn for it, so redraw. A media query that matches the
  // current density stops matching when it changes.
  function watchDensity() {
    matchMedia(`(resolution: ${window.devicePixelRatio}dppx)`).addEventListener(
      "change",
      () => {
        render();
        watchDensity(); // a new query for the new density
      },
      { once: true },
    );
  }
  watchDensity();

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

  // ----- tool options -------------------------------------------------------------
  // While a tool with a few switches is armed (the fill tool, so far), its
  // options show in a bar beside the top-right one (owner, 2026-12-28),
  // and ⋯ there opens its panel, for what doesn't fit (pattern fills,
  // later). The panel shows the same choices as switches, with fuller
  // words. All of it is described in the page (index.html, `.tool-options`):
  // each choice names the setting it sets, so one handler serves every
  // tool's bar and panel.

  /** What a fill can see (settings come from storage: checked against these). */
  const FILL_SOURCES: readonly FillSource[] = ["layer", "visible", "reference"];
  /** The settings a tool option may set (the page names them). */
  const TOOL_OPTION_SETTINGS = new Set<string>([
    "fillSource",
    "fillExtent",
    "selectShape",
    "selectMode",
  ]);
  /** Set one tool option, from its bar or its panel, and keep it. */
  function setToolOption(setting: string | undefined, value: string | undefined) {
    if (!setting || value === undefined || !TOOL_OPTION_SETTINGS.has(setting)) return;
    Object.assign(settings, { [setting]: value });
    saveSettings();
    render();
  }
  const toolBars = [...document.querySelectorAll<HTMLElement>(".tool-options")];
  const fillBar = document.querySelector<HTMLElement>(
    '.tool-options[data-tool="fill"]',
  ) as HTMLElement;
  const fillReference = fillBar.querySelector<HTMLElement>(
    'button[data-setting="fillSource"][data-value="reference"]',
  ) as HTMLElement;
  const fillReferenceSwitch = document.querySelector<Toggle>(
    'mx-toggle[data-setting="fillSource"][data-on="reference"]',
  ) as Toggle;
  // Whether a reference layer shows (marked, visible with its group, not
  // one of colorize's): read again only when the layers change, as render
  // runs on every slider move.
  let referenceCheckedAt = -1;
  let referenceReady = false;
  function referenceShown() {
    if (doc.layersVersion !== referenceCheckedAt) {
      referenceCheckedAt = doc.layersVersion;
      referenceReady = doc.layers().some((l) => l.reference && l.shown && l.role === "none");
    }
    return referenceReady;
  }
  /** A tool's panel, opened by ⋯ on its bar: `#<data-panel>-panel`
   *  (null for a bar with no ⋯). */
  const toolPanel = (bar: HTMLElement) => {
    const name = bar.querySelector<HTMLElement>(".tool-more")?.dataset.panel;
    return name ? el<Panel>(`${name}-panel`) : null;
  };
  for (const bar of toolBars) {
    bar.addEventListener("click", (e) => {
      const target = e.target as Element;
      const choice = target.closest<HTMLElement>("button[role=radio]");
      if (choice) setToolOption(choice.dataset.setting, choice.dataset.value);
      const panel = toolPanel(bar);
      if (target.closest(".tool-more") && panel) group.toggle(panel);
    });
  }
  // Panel switches: `data-setting`, and the values for on and off.
  const toolSwitches = [...document.querySelectorAll<Toggle>("mx-toggle[data-setting]")];
  for (const toggle of toolSwitches) {
    toggle.addEventListener("switch", (e) => {
      const on = (e as CustomEvent<{ on: boolean }>).detail.on;
      setToolOption(toggle.dataset.setting, on ? toggle.dataset.on : toggle.dataset.off);
    });
  }
  // Closing gaps, in the fill panel: on or off, and how wide. (Not on the
  // bar: owner, 2026-12-29.)
  const gapsToggle = el<Toggle>("fill-gaps-toggle");
  const gapSize = el<Range>("fill-gap-size");
  gapSize.max = MAX_FILL_GAP;
  gapsToggle.addEventListener("switch", (e) => {
    settings.fillCloseGaps = (e as CustomEvent<{ on: boolean }>).detail.on;
    saveSettings();
    render();
  });
  gapSize.addEventListener("range-change", (e) => {
    settings.fillGapSize = (e as CustomEvent<{ value: number }>).detail.value;
    saveSettings();
    render();
  });
  /** The fill's gap size setting, even and in range (`evenGapSize`). */
  const gapSizeSetting = () => evenGapSize(settings.fillGapSize);
  /** The widest gap a fill closes now: 0 when closing gaps is off. */
  const closeGaps = () => (settings.fillCloseGaps ? gapSizeSetting() : 0);

  /** A tool option's current value. */
  const toolOption = (setting: string | undefined) =>
    setting ? (settings as unknown as Record<string, unknown>)[setting] : undefined;

  // ----- select and transform -----------------------------------------------------
  // The select tool drags out a selection (a rectangle or a lasso; main.ts
  // routes the presses, selection-tools.ts follows them), and its bar picks
  // the shape and how it combines; ⋯ there has select all, none and invert.
  // A transform lifts what's selected on the selected layer and shows its
  // own bar: flips, a quarter turn, its working undo and redo, cancel and
  // done. The engine does the pixels; transform-session.ts the box.

  const selectMenu = el<Menu>("select-menu");
  selectMenu.items = [
    { id: "all", label: "select all" },
    { id: "none", label: "select nothing" },
    { id: "invert", label: "invert the selection" },
  ];
  selectMenu.addEventListener("choose", (e) => {
    const id = (e as CustomEvent<{ id: string }>).detail.id;
    act(() => {
      if (id === "all") doc.selectAll();
      else if (id === "none") doc.selectNone();
      else if (id === "invert") doc.invertSelection();
    });
  });
  el("select-transform").onclick = () => beginTransform();

  /** Lift what's selected (see `TOOLS.transform`). A refusal (a locked or
   *  hidden layer, an empty one with nothing selected) is shown. */
  function beginTransform() {
    if (transform) return;
    act(() => {
      const rect = doc.beginTransform();
      // Placed as the box moves (drags once a frame: main.ts's tick calls
      // `flush`). Not through `act`: that would redraw the panels each frame.
      transform = new TransformSession(rect, (m) => doc.setTransform(m));
      // Presses work the box now: an armed eyedropper would take the
      // first one. (Fill and select step aside on their own.)
      eyedropper = false;
    });
  }

  /** Keep the transform in progress (`keep`), or put it all back. */
  function finishTransform(keep: boolean) {
    if (!transform) return;
    // A drag on the box may still be under way (a key or another finger
    // finished it): the closed session places nothing more.
    transform.close();
    transform = null;
    act(() => (keep ? doc.commitTransform() : doc.cancelTransform()));
  }

  /** See `Interface.stepDrawing`. */
  function stepDrawing(redo: boolean) {
    if (transform) {
      if (redo) transform.redo();
      else transform.undo();
      render();
      return;
    }
    act(() => (redo ? doc.redo(drawingHistory(doc)) : doc.undo(drawingHistory(doc))));
  }

  el("transform-flip-h").onclick = () => {
    transform?.flip(true);
    render();
  };
  el("transform-flip-v").onclick = () => {
    transform?.flip(false);
    render();
  };
  el("transform-turn").onclick = () => {
    transform?.turn();
    render();
  };
  el("transform-undo").onclick = () => stepDrawing(false);
  el("transform-redo").onclick = () => stepDrawing(true);
  el("transform-cancel").onclick = () => finishTransform(false);
  el("transform-done").onclick = () => finishTransform(true);

  // ----- colorize -----------------------------------------------------------------
  // Flats behind lineart, all at once (owner, 2026-12-29; the engine's
  // `colorize`). A session is three working layers in the drawing (hints,
  // blockers, the preview), started from the fill tool's ⋯ panel (owner:
  // it's a kind of fill); while one is on, its bar shows on the top row
  // (the fill tool's instead while that's armed). The bar picks which
  // working layer you draw on, shows the preview, and applies or cancels.
  // "Preview on" is just the preview layer shown: turning it on works the
  // flats out, and they're remade a moment after hints, blockers, lineart,
  // palette or settings change (never mid-stroke). Its settings (⋯) are its
  // own, kept in this browser.

  const colorizeBar = el("colorize-bar");
  const colorizeGaps = el<Toggle>("colorize-gaps-toggle");
  const colorizeGapSize = el<Range>("colorize-gap-size");
  const colorizeSpecks = el<Range>("colorize-specks");
  colorizeGapSize.max = MAX_FILL_GAP;
  colorizeSpecks.max = Math.min(MAX_SPECKS_SETTING, MAX_SPECK);
  colorizeGaps.addEventListener("switch", (e) => {
    settings.colorizeCloseGaps = (e as CustomEvent<{ on: boolean }>).detail.on;
    saveSettings();
    render();
  });
  colorizeGapSize.addEventListener("range-change", (e) => {
    settings.colorizeGapSize = (e as CustomEvent<{ value: number }>).detail.value;
    saveSettings();
    render();
  });
  colorizeSpecks.addEventListener("range-change", (e) => {
    settings.colorizeSpecks = (e as CustomEvent<{ value: number }>).detail.value;
    saveSettings();
    render();
  });
  /** The speck size setting, whole and in range (it comes from storage). */
  const speckSetting = () => {
    const size = Math.round(Number(settings.colorizeSpecks));
    return Number.isFinite(size) ? Math.min(Math.max(size, 0), MAX_SPECKS_SETTING) : DEFAULT_SPECKS;
  };
  const colorizeOptions = (): ColorizeOptions => ({
    closeGaps: settings.colorizeCloseGaps ? evenGapSize(settings.colorizeGapSize) : 0,
    specks: speckSetting(),
  });
  /** The session's working layer with `role` (none, with no session).
   *  The topmost, as the engine's (a session has one of each anyway). */
  const working = (role: LayerRole) => doc.layers().findLast((l) => l.role === role);

  // Starting one: the fill panel's menu. Once started, the fill tool is put
  // down and its panel closed, so the colorize bar (preview, apply) shows in
  // the fill bar's place; you draw hints with the pen, or arm fill again to
  // bucket them in. A refusal (no reference layers yet) leaves both as they
  // were, with the reason shown.
  const fillMenu = el<Menu>("fill-menu");
  fillMenu.items = [{ id: "colorize", label: "colorize: flats behind lineart", icon: "colorize" }];
  fillMenu.addEventListener("choose", (e) => {
    if ((e as CustomEvent<{ id: string }>).detail.id !== "colorize") return;
    act(() => {
      doc.startColorize(); // throws on a refusal: the rest is skipped
      filling = false;
      panels.fill.open = false; // (render would close it too, with fill put down)
    });
  });

  colorizeBar.addEventListener("click", (e) => {
    const pick = (e.target as Element).closest<HTMLElement>("[data-colorize-layer]");
    const layer = pick && working(pick.dataset.colorizeLayer as LayerRole);
    if (layer) act(() => doc.selectLayer(layer.id));
  });
  el("colorize-preview").onclick = () => {
    const preview = working("flats");
    if (!preview) return;
    act(() => {
      if (!preview.visible) {
        makePreview(); // worked out before it shows
        previewMadeFrom = previewInputs();
      }
      doc.setLayerVisible(preview.id, !preview.visible);
    });
  };
  // Applying makes the flats a layer and ends the session; cancelling ends
  // it without. Both are one step in the layers panel's undo.
  el("colorize-apply").onclick = () => act(() => doc.applyColorize(colorizeOptions()));
  el("colorize-cancel").onclick = () => act(() => doc.cancelColorize());

  /** Everything a preview is made from, as a string to compare: the
   *  lineart (visible reference layers), hints and blockers as they are now
   *  (their pixel versions), the palette, and the settings. */
  function previewInputs(): string {
    const versions = doc
      .layers()
      .filter(
        (l) =>
          (l.reference && l.shown && l.role === "none") ||
          l.role === "hints" ||
          l.role === "blockers",
      )
      .map((l) => `${l.id}:${doc.layerVersion(l.id)}`);
    return JSON.stringify([versions, doc.paletteVersion, colorizeOptions()]);
  }
  /** What the preview showing was made from ("": nothing yet). */
  let previewMadeFrom = "";
  let previewTimer: ReturnType<typeof setTimeout> | undefined;
  /** How long the last preview took to make, in ms. */
  let previewCost = 0;
  /** Make the preview, timing it. */
  function makePreview() {
    const started = performance.now();
    try {
      doc.colorizePreview(colorizeOptions());
    } finally {
      // (The engine's part only: redrawing the new flats, on the next
      // frame, costs more on top, so on big canvases this is low.)
      previewCost = performance.now() - started;
    }
  }
  /** While the preview shows, remake it a moment after what it's made from
   *  changes (from `render`, which every change goes through). The moment
   *  is at least `PREVIEW_DELAY_MS`, and three times as long as the last
   *  preview took: making one holds up drawing while it runs (it's on this
   *  thread), so on a big canvas or a slow device it waits for a longer
   *  pause, and drawing stays most of the time. */
  function keepPreviewUpToDate() {
    // Only while it shows: `shown`, not its own eye (the preview toggle's
    // state), as a hidden group (the lineart's) hides it too.
    if (!working("flats")?.shown || previewInputs() === previewMadeFrom) return;
    clearTimeout(previewTimer);
    previewTimer = setTimeout(
      () => {
        // Mid-stroke, wait: the stroke's end renders, and comes back here.
        if (doc.isEditing || !working("flats")?.shown) return;
        previewMadeFrom = previewInputs(); // (even if it fails: no retrying in a loop)
        act(makePreview);
      },
      Math.max(PREVIEW_DELAY_MS, 3 * previewCost),
    );
  }

  // ----- the top row's layout (index.html, #top) ------------------------------------
  // Measured here, where CSS can't: whether the armed tool's options fit
  // on the row, and where panels open. (Owner, 2026-12-29: the options stay
  // on the row unless it's too narrow; the status line moves under it.)
  const topRow = el("top");
  const leftBar = topRow.querySelector<HTMLElement>(".bar.left") ?? topRow;
  const rightBar = topRow.querySelector<HTMLElement>(".bar.right") ?? topRow;
  const docName = el("doc-name");
  const narrow = matchMedia("(max-width: 560px)");
  const width = (e: HTMLElement) => e.getBoundingClientRect().width;
  /**
   * Lay out the row: the status line under it on narrow screens or while
   * a tool's options show (body.status-under), and the options under the
   * right bar only if the row can't hold them (body.options-below). Every
   * measure here is the same wherever the options sit, so setting the
   * classes never changes the answer (no back and forth).
   */
  function placeTop() {
    const options = toolBars.find((bar) => !bar.hidden);
    document.body.classList.toggle("status-under", narrow.matches || options !== undefined);
    let below = false;
    if (options) {
      // The left bar at its narrowest: its name cut to a few letters.
      const leftMin = width(leftBar) - width(docName) + Math.min(docName.scrollWidth, 72);
      const gaps = 2 * 6; // #top's column gap, and #top-right's
      below = leftMin + options.scrollWidth + rightBar.scrollWidth + gaps > topRow.clientWidth;
    }
    document.body.classList.toggle("options-below", below);
    placePanels();
  }
  /** Panels open just under the row's bars and any tool options, into
   * --panels-top (index.html's mx-panel). (Not under the status line: it
   * shows under the row only for a moment, over whatever is there.) */
  function placePanels() {
    const parts = [...topRow.querySelectorAll<HTMLElement>(".bar")];
    // (Hidden parts measure 0. All hidden, say while the studio is open:
    // keep the last place.)
    const bottom = Math.max(...parts.map((part) => part.getBoundingClientRect().bottom));
    if (bottom > 0) document.documentElement.style.setProperty("--panels-top", `${bottom + 6}px`);
  }
  new ResizeObserver(placeTop).observe(topRow);
  window.addEventListener("resize", placeTop);
  narrow.addEventListener("change", placeTop);

  // Under the row, a problem shows for a moment (body.problem-fresh), from
  // each time one is set: the same one set again shows again.
  let freshTimer: ReturnType<typeof setTimeout> | undefined;
  const problemShown = new MutationObserver(() => {
    if (!(el("error").textContent || el("notice").textContent)) return;
    document.body.classList.add("problem-fresh");
    clearTimeout(freshTimer);
    freshTimer = setTimeout(() => document.body.classList.remove("problem-fresh"), PROBLEM_MS);
  });
  for (const id of ["error", "notice"]) {
    problemShown.observe(el(id), { childList: true, characterData: true, subtree: true });
  }

  const statusToggle = el<Toggle>("status-toggle");
  statusToggle.addEventListener("switch", (e) => {
    settings.statusLine = (e as CustomEvent<{ on: boolean }>).detail.on;
    saveSettings();
    render();
  });
  const gridToggle = el<Toggle>("grid-toggle");
  gridToggle.addEventListener("switch", (e) => {
    settings.grid = (e as CustomEvent<{ on: boolean }>).detail.on;
    saveSettings();
    render();
  });
  const undoToggle = el<Toggle>("undo-toggle");
  undoToggle.addEventListener("switch", (e) =>
    showUndoButtons((e as CustomEvent<{ on: boolean }>).detail.on),
  );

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
  /** What the layer menu's items were made for (see render). */
  let layerMenuFor = "";
  let shownLibraryVersion = -1;
  let shownMenuVersion = -1;
  let shownSlotsKey = "";
  let shownHotbarList: readonly string[] | null = null;
  let shownUndoButtons: boolean | null = null;

  function render() {
    // Nothing changes mid-stroke. A transform is one edit from start to
    // done, though, and its bar, buttons and undo change all along.
    if (doc.isEditing && !transform) return;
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

    // The brushes panel, re-listed only when the library changed.
    if (library.version !== shownLibraryVersion) {
      shownLibraryVersion = library.version;
      // Each brush as a stamp and a stroke (the hotbar keeps the short stroke).
      // In the studio's order and groups (folding here folds them there too).
      brushes.tiles = present(library.arrangement("brushes"), (id): Tile | undefined => {
        const b = library.brush(id);
        const brush = library.resolve(id);
        return b && { id, label: b.name, image: brush ? pictures.sample(brush) : undefined };
      });
    }
    brushes.active = brushId;
    // The hotbar and its "add" list, handed over only when they changed
    // (render() also runs on every slider move; new arrays would make the
    // components redraw each time).
    const slots = settings.hotbar.map(slotFor);
    // (Pictures change only with the library, so its version stands for them.)
    const slotsKey = JSON.stringify([library.version, slots.map((s) => [s.id, s.active])]);
    if (slotsKey !== shownSlotsKey) {
      shownSlotsKey = slotsKey;
      hotbar.slots = slots;
    }
    // No room for another slot. "Undo / redo" takes none, so "+" stays
    // until that's shown too.
    const slotsFull = settings.hotbar.length >= HOTBAR_MAX;
    hotbar.full = slotsFull && settings.undoButtons;
    if (
      settings.hotbar !== shownHotbarList ||
      library.version !== shownMenuVersion ||
      settings.undoButtons !== shownUndoButtons
    ) {
      // (slotsFull follows settings.hotbar, which is in the key.)
      shownHotbarList = settings.hotbar;
      shownMenuVersion = library.version;
      shownUndoButtons = settings.undoButtons;
      // The "add" panel offers what isn't on the bar, in sections: the
      // tools (with "undo / redo" if hidden), then the brushes
      // (`allShortcuts` lists tools first). (Palette colors are to come:
      // owner, 2026-12-28.)
      // A full bar offers only what takes no slot.
      const items: MenuItem[] = allShortcuts()
        .filter((id) => !slotsFull && !settings.hotbar.includes(id))
        .map((id) => {
          const slot = slotFor(id);
          const section = shortcutBrush(id) === null ? "tools" : "brushes";
          return { id, label: slot.label, icon: slot.icon, image: slot.image, section };
        });
      if (!settings.undoButtons) {
        const tools = items.filter((item) => item.section === "tools").length;
        const undoRedo = {
          id: UNDO_REDO,
          label: "undo / redo",
          icon: "undo" as const,
          section: "tools",
        };
        items.splice(tools, 0, undoRedo);
      }
      hotbarMenu.items = items;
    }
    const brushOnBar = settings.hotbar.includes(brushShortcut(brushId));
    const brushName = library.brush(brushId)?.name ?? "";
    brushToHotbar.toggleAttribute("disabled", brushOnBar || slotsFull);
    brushToHotbar.label = brushOnBar
      ? "on the hotbar"
      : slotsFull
        ? "the hotbar is full"
        : `add ${brushName} to the hotbar`;

    // Layers, top of the stack first (the engine lists them bottom first).
    // Re-read only when they changed: render() also runs on every slider move.
    if (doc.layersVersion !== shownLayersVersion) {
      shownLayersVersion = doc.layersVersion;
      layers.layers = [...doc.layers()]
        .reverse()
        .map((l) => ({ ...l, thumbnail: thumbnailFor(l.id) }));
    }
    // The ⋯ menu's actions follow the selected layer (and the list).
    const menuKey = `${doc.layersVersion}:${doc.activeLayer}`;
    if (menuKey !== layerMenuFor) {
      layerMenuFor = menuKey;
      layerMenu.items = layerMenuItems();
    }
    if (panels.layers.open) {
      refreshThumbnails(layers.layers);
    }
    layers.active = doc.activeLayer;
    if (
      deleteAsked &&
      (deleteAsked.id !== doc.activeLayer || deleteAsked.layersVersion !== doc.layersVersion)
    ) {
      panels.layers.dismiss();
    }
    // The engine refuses to delete the last layer (with pixels: groups
    // don't count; deleting a group takes its layers too), or one of
    // colorize's working layers (they go when it's applied or cancelled).
    const active = layers.layers.find((l) => l.id === doc.activeLayer);
    const activeRole = active?.role ?? "none";
    const goes = (l: LayerRow) => l.id === active?.id || l.parent === active?.id;
    const lastLayer = !layers.layers.some((l) => !l.group && !goes(l));
    el("delete-layer").toggleAttribute("disabled", lastLayer || activeRole !== "none");
    // Nor do they merge or split (the layer menu): ⋯ rests.
    el("layer-more").toggleAttribute("disabled", activeRole !== "none");
    if (activeRole !== "none") layerMenu.hidden = true;

    // The size the pen paints at: the slider's, within the brush's limit.
    sizeSlider.label = `${Math.min(size, library.sizeLimit(brushId))}px`;
    rotationSlider.label = `${rotation}°`;

    gridToggle.on = settings.grid;
    renderer.grid = settings.grid;
    undoToggle.on = settings.undoButtons;
    // The armed tool's options bar (the fill tool's), or colorize's while
    // a session is on; a tool's panel closes when it's put away.
    const armed = transform
      ? "transform"
      : selecting
        ? "select"
        : filling
          ? "fill"
          : doc.colorizeOn
            ? "colorize"
            : null;
    // The transform bar's undo and redo: its working steps.
    if (transform) {
      el("transform-undo").toggleAttribute("disabled", !transform.canUndo);
      el("transform-redo").toggleAttribute("disabled", !transform.canRedo);
    }
    for (const bar of toolBars) {
      bar.hidden = bar.dataset.tool !== armed;
      const panel = toolPanel(bar);
      if (bar.hidden && panel) panel.open = false;
      for (const b of bar.querySelectorAll<HTMLElement>("button[role=radio][data-setting]")) {
        b.setAttribute("aria-checked", String(toolOption(b.dataset.setting) === b.dataset.value));
      }
    }
    // "reference" (what the fill sees) only while there's a reference layer
    // to see (owner, 2026-12-30): the engine refuses it otherwise. Greyed
    // and unselectable on the bar and in the panel; chosen before, it stays
    // chosen (the choice is remembered), and a fill explains.
    if (filling || toolPanel(fillBar)?.open) {
      const ready = referenceShown();
      fillReference.toggleAttribute("disabled", !ready);
      fillReference.title = ready
        ? "find the area in the reference layers (lineart: swipe a layer left to mark one)"
        : "no reference layer showing: swipe a layer left to mark one";
      fillReferenceSwitch.inert = !ready;
    }
    // Nothing to start while a session is on (the fill panel's menu).
    fillMenu.hidden = doc.colorizeOn;
    // Colorize's bar: the working layer drawn on, and the preview. (Only
    // with a session on: render runs on every slider move, and reading the
    // layers isn't free.)
    if (doc.colorizeOn) {
      const drawnOn = doc.layers().find((l) => l.id === doc.activeLayer)?.role;
      for (const b of colorizeBar.querySelectorAll<HTMLElement>("[data-colorize-layer]")) {
        b.setAttribute("aria-checked", String(b.dataset.colorizeLayer === drawnOn));
      }
      el("colorize-preview").setAttribute(
        "aria-pressed",
        String(working("flats")?.visible ?? false),
      );
      colorizeGaps.on = settings.colorizeCloseGaps;
      colorizeGapSize.value = evenGapSize(settings.colorizeGapSize);
      colorizeGapSize.disabled = !settings.colorizeCloseGaps;
      colorizeSpecks.value = speckSetting();
      keepPreviewUpToDate();
    }
    placeTop();
    for (const toggle of toolSwitches) {
      toggle.on = toolOption(toggle.dataset.setting) === toggle.dataset.on;
    }
    // Gaps close in connected fills only.
    el("fill-gaps").inert = settings.fillExtent === "everywhere";
    gapsToggle.on = settings.fillCloseGaps;
    gapSize.value = gapSizeSetting();
    gapSize.disabled = !settings.fillCloseGaps;
    statusToggle.on = settings.statusLine;
    document.body.classList.toggle("status-off", !settings.statusLine);
    el("undo-redo").hidden = !settings.undoButtons;
    undoRedoRemove.hidden = !hotbar.editing;
    // Each pair greys out when its history has nothing it may undo or redo.
    for (const [undo, redo, chain] of historyButtons) {
      // (During a transform, the drawing's pair steps through its own.)
      const depth =
        transform && undo === "undo"
          ? { undo: Number(transform.canUndo), redo: Number(transform.canRedo) }
          : doc.historyDepth(chain());
      el<IconButton>(undo).toggleAttribute("disabled", depth.undo === 0);
      el<IconButton>(redo).toggleAttribute("disabled", depth.redo === 0);
    }
  }

  /**
   * The slider's on-screen angle as an angle on the document: the view turns
   * the document clockwise by `viewport.rotation` (as the engine turns tips,
   * clockwise), so the document angle is the slider's minus the view's.
   */
  const docRotation = () => rotation - (renderer.viewport.rotation * 180) / Math.PI;

  /**
   * The brush to draw with: the library brush, at the pen's size, kept
   * within what that brush can paint at (a big squash or pressure → size
   * lowers its limit below the slider's top; past it the engine would
   * refuse the stroke).
   */
  const currentBrush = (): Brush => ({
    ...(library.resolve(brushId) ?? { tip: [{ x: 0, y: 0, radius: 0.5 }] }),
    size: Math.min(size, library.sizeLimit(brushId)),
  });

  return {
    get color() {
      return color;
    },
    brush: currentBrush,
    libraryProblems: library.loadProblems,
    get rotation() {
      return docRotation();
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
    get busy() {
      return studio.isOpen;
    },
    get select() {
      if (!selecting) return null;
      // (Settings come from storage: anything unknown is the default.)
      const shape: SelectShape = settings.selectShape === "lasso" ? "lasso" : "rect";
      const modes: readonly SelectMode[] = ["replace", "add", "subtract"];
      const mode = modes.includes(settings.selectMode) ? settings.selectMode : "replace";
      return { shape, mode };
    },
    get transform() {
      return transform;
    },
    applySelection(result, mode) {
      if (result.kind === "tap") {
        if (mode === "replace") doc.selectNone();
      } else if (result.kind === "rect") {
        doc.selectRect(result.from, result.to, mode);
      } else {
        doc.selectPolygon(result.points, mode);
      }
    },
    beginTransform,
    finishTransform,
    stepDrawing,
    get fill() {
      if (!filling) return null;
      // (Settings come from storage: anything unknown is the default.)
      const options: FillOptions = {
        source: FILL_SOURCES.includes(settings.fillSource) ? settings.fillSource : "layer",
        extent: settings.fillExtent === "everywhere" ? "everywhere" : "connected",
        closeGaps: closeGaps(),
      };
      return options;
    },
  };
}
