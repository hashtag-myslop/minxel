/**
 * The minxel web app: loads the engine, opens the current drawing from the
 * library, draws it with the GPU Renderer, and handles the canvas itself
 * (strokes, touch gestures for zoom / pan / rotate / undo), autosave, the
 * library screen and files. The interface around the canvas (the
 * @minxel/ui components in index.html) is wired in interface.ts.
 *
 * Patterns:
 * - Every document action goes through `act()`, which runs it, shows any
 *   engine error, and re-renders the interface from the document. The document is the
 *   single source of truth: this file keeps almost no state of its own.
 * - The canvas is redrawn by the renderer's own loop (`renderer.frame()` every
 *   animation frame). It pulls changes from the document, so nothing here has
 *   to tell it what to redraw.
 *
 * Pointer input is deliberately simple. A proper input package (@minxel/input)
 * comes later, and this logic will move there.
 */
import {
  loadCore,
  type MinxelCore,
  type MinxelDocument,
  randomSeed,
  type StrokeSample,
} from "@minxel/core";
import {
  MAX_SCALE,
  MIN_SCALE,
  maxTextureSide,
  type Point,
  Renderer,
  type ViewState,
} from "@minxel/render";
import {
  applyTheme,
  LIGHT_THEME,
  type Menu,
  noTapZoom,
  type Palette,
  type Panel,
  TAP_MAX_MOVE,
  TAP_MAX_MS,
  type Tiles,
  type Toggle,
} from "@minxel/ui";
import { BrushLibrary } from "./brush-library";
import { createInterface } from "./interface";
import {
  currentId,
  type DocData,
  type DocMeta,
  deleteDoc,
  listDocs,
  loadDoc,
  newId,
  onStorageNotice,
  requestPersistence,
  saveDoc,
  saveMeta,
  setCurrent,
} from "./library-store";
import { renderLibrary } from "./library-view";
import {
  createDrawing,
  loadChoices,
  MAX_SIDE,
  type NewDrawingChoices,
  NewDrawingPanel,
  pencilFor,
  saveChoices,
  screenSize,
} from "./new-drawing";
import { type LibraryOpener, PaletteLibrary, PaletteLibraryPanel } from "./palette-library";
import { PaletteSwapPanel } from "./palette-swap";
import { PreviewSource } from "./preview-source";
import { Overlay, SelectDrag } from "./selection-tools";
import { indexedDbTextures } from "./texture-store";
import type { Drag } from "./transform-session";

/** Autosave this long after the document stops changing. */
const AUTOSAVE_DELAY_MS = 1000;

/** Paintbunny's default palette, for continuity with the old project. */
const START_PALETTE = [
  0xffffff, 0xf5c86e, 0xe67d55, 0xbe3228, 0x64734b, 0x4b4678, 0x3c2837, 0x000000,
];

/**
 * The longest side a new drawing may have here: the engine's limit, or the
 * GPU's if smaller (many phones stop at 4096). Bigger couldn't be shown: the
 * renderer refuses it, and the app wouldn't start. Asked once.
 */
let gpuMaxSide: number | undefined;
function maxSide(): number {
  gpuMaxSide ??= Math.min(MAX_SIDE, maxTextureSide());
  return gpuMaxSide;
}

/** The remembered new-drawing choices (new-drawing.ts), fit for this device. */
function rememberedChoices(): NewDrawingChoices {
  return loadChoices(localStorage, defaultChoices(), maxSide());
}

/**
 * What a new drawing starts with until the "new drawing" panel is used
 * (new-drawing.ts; after that, what it was last given): the screen's size
 * in its own pixels, the starting palette, no background, white selected
 * (a solid color, ready for a background; the pencil starts on black).
 */
function defaultChoices(): NewDrawingChoices {
  const landscape = window.innerWidth > window.innerHeight;
  return {
    ...screenSize(window.screen, window.devicePixelRatio, landscape, maxSide()),
    colors: START_PALETTE,
    background: false,
    selected: 1,
  };
}

/** Look up an element by id. Throws early and clearly if the HTML changes. */
function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
}

async function main() {
  applyTheme(LIGHT_THEME); // the interface's colors, fonts and sizes
  const core = await loadCore();
  requestPersistence();
  // Before anything touches storage: an upgrade blocked by another tab waits
  // (rather than failing), and this is how the user learns why.
  onStorageNotice((text) => {
    $("notice").textContent = text;
  });
  const { doc, meta, restored, pencil, problem, autosaveOff } = await openLibrary(core);
  // The brush library: brushes and tips in localStorage, textures in
  // IndexedDB (texture-store.ts), loaded before the interface needs them.
  const brushLibrary = await BrushLibrary.open(core, localStorage, indexedDbTextures);
  // A texture save failing (or, null, working again after that).
  let savingProblem = "";
  brushLibrary.onProblem((text) => {
    const notice = $("notice");
    if (text) notice.textContent = text;
    else if (notice.textContent === savingProblem) notice.textContent = ""; // only ours
    savingProblem = text ?? "";
  });
  const canvas = $<HTMLCanvasElement>("canvas");
  canvas.addEventListener("touchend", noTapZoom); // quick taps never zoom the page
  // The renderer draws through a preview layer, so the color editor can
  // recolor the drawing live while its sliders move (preview-source.ts).
  const source = new PreviewSource(doc);
  const renderer = new Renderer(canvas, source);
  // A damaged record could hold NaN or missing view fields. Only use a view
  // whose every number is real, or fitting it would inherit the damage (e.g.
  // fit keeps the current rotation's quarter turn).
  const view = restored?.view;
  const usable =
    view != null && // `!=` (not `!==`) also catches a stored null
    [view.scale, view.rotation, view.x, view.y].every(Number.isFinite) &&
    view.scale >= MIN_SCALE &&
    view.scale <= MAX_SCALE;
  if (usable) {
    renderer.viewport.setState(view);
    // The window may have changed size or orientation since the save. If
    // the document's center would now be off-screen, fit it instead.
    const c = renderer.viewport.toScreen({ x: doc.width / 2, y: doc.height / 2 });
    if (c.x < 0 || c.y < 0 || c.x > canvas.clientWidth || c.y > canvas.clientHeight) {
      renderer.fitToView(true);
    }
  } else {
    renderer.fitToView(true);
  }
  // Startup and autosave problems go in #notice, which (unlike #error)
  // isn't cleared by the next successful action.
  if (problem) $("notice").textContent = problem;

  // ----- panel actions ------------------------------------------------------

  /**
   * Keep a transform in progress (interface.ts; set once the interface
   * exists). A transform is one edit until done, and the engine refuses
   * nearly everything else meanwhile, so `act` keeps it first (owner,
   * 2026-12-30: changing layers, palette edits, ⌘A… just finish it, as
   * picking another tool does).
   */
  let keepTransform = () => {};

  /**
   * Run an action, report engine errors, then refresh the panels. A
   * transform in progress is kept first (`keepTransform`), unless the
   * action is part of it (`partOfTransform`: a drag on its box ending).
   */
  function act(action: () => void, partOfTransform = false) {
    if (switching) return; // leaving this drawing: changes now would be lost
    if (!partOfTransform) keepTransform();
    try {
      action();
      $("error").textContent = "";
    } catch (error) {
      $("error").textContent = error instanceof Error ? error.message : String(error);
    }
    renderPanels();
  }

  // The interface (interface.ts): bars, side bar and panels, and the tool
  // state (color, brush, size, rotation). Drawing-level actions come back here.
  const ui = createInterface({
    core,
    library: brushLibrary,
    doc,
    renderer,
    source,
    act,
    startColor: restored?.color ?? pencil ?? 1,
    showLibrary: () => void showLibrary(),
    newDrawing: () => void newDrawing(),
    openPaletteLibrary: () => palettes.open(drawingOpener),
    importFile: () => fileInput.click(),
    save: (history) =>
      act(() => {
        // application/octet-stream: browsers keep the .minxel name as given.
        download(doc.save({ history }), `${fileName()}.minxel`, "application/octet-stream");
      }),
    exportPng: (scale) =>
      act(() => {
        const suffix = scale === 1 ? "" : `@${scale}x`;
        download(doc.exportPng({ scale }), `${fileName()}${suffix}.png`, "image/png");
      }),
  });
  keepTransform = () => ui.finishTransform(true);
  // What the stored brush library held that couldn't be used: say so
  // beside any drawing problem (the list says if a backup was kept).
  if (ui.libraryProblems.length > 0) {
    $("notice").textContent = [problem, ...ui.libraryProblems].filter(Boolean).join("; ");
  }
  // ----- the library -----------------------------------------------------------
  // Every drawing lives in the library (library-store.ts). Moving to another
  // drawing (new, import, open from the list, deleting the open one) saves
  // this one first, makes the other current, and reloads the page: the same
  // path as restoring after a reload, so there's one way in.

  $("doc-name").textContent = meta.name;
  /** True while leaving this drawing for another (see `switchTo`). */
  let switching = false;

  /**
   * Leave this drawing for another: save it now (its latest strokes),
   * run `pick`, which stores the next drawing if needed and returns its id,
   * make that the current drawing, and reload.
   */
  async function switchTo(pick: () => Promise<string>) {
    if (switching) return; // a second tap: already on the way
    ui.finishTransform(true); // a transform in progress is kept
    if (doc.isEditing) {
      $("notice").textContent = "finish the stroke first, then try again";
      return;
    }
    if (
      autosaveOff &&
      !confirm("This drawing isn't saved (the library couldn't be read). Leave it?")
    ) {
      return;
    }
    switching = true; // from here, input (strokes, keys, panel actions) and repeat taps are ignored
    try {
      await saveNow({ thumbnail: true });
      discarding = true; // no autosave may write this drawing on the way out
      const id = await pick();
      await setCurrent(id);
      location.reload();
    } catch (error) {
      switching = false;
      discarding = autosaveOff; // still here: autosave as before
      $("notice").textContent = `couldn't switch drawings: ${message(error)}`;
    }
  }

  /** Store a new drawing in the library, from an open document, and return its id. */
  async function addToLibrary(
    added: MinxelDocument,
    name: string,
    bytes: Uint8Array,
    pencil: number,
  ) {
    const now = Date.now();
    const entry: DocMeta = {
      id: newId(),
      name,
      createdAt: now,
      savedAt: now,
      size: bytes.length,
      thumbnail: added.thumbnail(),
      thumbnailAt: now,
    };
    await saveDoc(entry, { bytes, color: pencil }); // no view: fitted when opened
    return entry.id;
  }

  /** Add a new drawing, as `choices` describe, to the library and return its id. */
  async function addNew(choices: NewDrawingChoices) {
    const fresh = createDrawing(core, choices);
    try {
      const name = nextDrawingName(await listDocs());
      return await addToLibrary(fresh, name, fresh.save(), pencilFor(choices));
    } finally {
      fresh.dispose();
    }
  }
  // The palette library (palette-library.ts): saved palettes, and palette
  // files in and out. A browser's first library holds the starting palette.
  const paletteLibrary = PaletteLibrary.open(localStorage, {
    name: "starter",
    colors: START_PALETTE,
  });
  if (paletteLibrary.problems.length > 0) {
    const notice = $("notice");
    notice.textContent = [notice.textContent, ...paletteLibrary.problems]
      .filter(Boolean)
      .join("; ");
  }
  // A palette swap (palette-swap.ts): a library palette into this drawing,
  // shown on the drawing (through `source`) until it's made or cancelled.
  const swap = new PaletteSwapPanel(
    {
      panel: $("swap-panel") as Panel,
      by: $("swap-by"),
      pairs: $("swap-pairs"),
      palette: $("swap-palette") as Palette,
      apply: $("swap-apply") as HTMLButtonElement,
      cancel: $("swap-cancel") as HTMLButtonElement,
    },
    {
      core,
      doc,
      act,
      preview: (s) => source.previewSwap(s),
      report: (message) => {
        $("notice").textContent = message;
      },
    },
  );
  // What the library is for, by where it's opened (palette-library.ts):
  // from the palette panel, this drawing's palette is the one "save" keeps
  // (named after the drawing), and a palette can be swapped in…
  const drawingOpener: LibraryOpener = {
    id: "drawing",
    saveLabel: "save this drawing's palette",
    current: () => ({ name: meta.name, colors: doc.palette().map((c) => c.color) }),
    actions: [
      { id: "swap", label: "swap into this drawing", icon: "swap", run: (p) => swap.open(p) },
    ],
  };
  // …and from a new drawing's palette, the one being edited there, and a
  // palette can start the new drawing.
  const newDrawingOpener: LibraryOpener = {
    id: "new drawing",
    saveLabel: "save the new drawing's palette",
    current: () => ({ name: "new palette", colors: newDrawingPanel.colors }),
    actions: [
      {
        id: "use",
        label: "use for the new drawing",
        icon: "done",
        run: (p) => newDrawingPanel.useColors(p.colors),
      },
    ],
  };
  const palettes = new PaletteLibraryPanel(
    {
      panel: $("palettes-panel") as Panel,
      list: $("palettes") as Tiles,
      importButton: $("palettes-import"),
      save: $("palettes-save"),
      remove: $("palettes-delete"),
      selected: $("palettes-selected"),
      name: $("palettes-name") as HTMLInputElement,
      menu: $("palettes-menu") as Menu,
      fileInput: $("palette-file-input") as HTMLInputElement,
    },
    {
      library: paletteLibrary,
      core,
      download: (bytes, name, type) => download(bytes, name, type),
      // (Where the drawings' import says what went wrong: it stays.)
      report: (message) => {
        $("notice").textContent = message;
      },
    },
  );

  // "new drawing" (the library's button, the drawing menu's item) asks
  // first: size, palette, background (new-drawing.ts). Creating remembers
  // the choices for next time, then switches to the new drawing.
  const newDrawingPanel = new NewDrawingPanel(
    {
      panel: $("new-drawing") as HTMLElement & { open: boolean },
      width: $("new-width") as HTMLInputElement,
      height: $("new-height") as HTMLInputElement,
      screen: $("new-screen") as HTMLButtonElement,
      swap: $("new-swap"),
      palette: $("new-palette") as Palette,
      library: $("new-palette-library"),
      remove: $("new-remove-color"),
      background: $("new-background") as Toggle,
      create: $("new-create") as HTMLButtonElement,
      cancel: $("new-cancel") as HTMLButtonElement,
    },
    {
      maxSide: maxSide(),
      defaults: defaultChoices,
      onCreate: (choices) => {
        saveChoices(localStorage, choices);
        void switchTo(() => addNew(choices));
      },
      openLibrary: () => palettes.open(newDrawingOpener),
      onClose: () => palettes.closeFor(newDrawingOpener.id),
    },
  );
  const newDrawing = () => newDrawingPanel.open(rememberedChoices());
  $("library-new").onclick = newDrawing;

  // The library screen. Its buttons act on the stored drawings; for the open
  // one, the in-memory `meta` is the one kept up to date (autosave writes it).
  const library = $("library");
  async function showLibrary() {
    try {
      // So the open drawing's card is current. If saving fails (say, storage
      // is full), still open the library: it's where drawings get deleted.
      // The failure is already reported.
      await saveNow({ thumbnail: true }).catch(() => {});
      renderLibrary($("library-cards"), await listDocs(), meta.id, libraryActions);
      library.classList.remove("hidden");
    } catch (error) {
      $("notice").textContent = `couldn't open the library: ${message(error)}`;
    }
  }
  const libraryActions = {
    open: (entry: DocMeta) => {
      if (entry.id === meta.id) library.classList.add("hidden");
      else void switchTo(async () => entry.id);
    },
    rename: async (entry: DocMeta) => {
      const name = prompt("Rename drawing", entry.name)?.trim();
      if (!name) return;
      try {
        if (entry.id === meta.id) {
          meta.name = name;
          $("doc-name").textContent = name;
          await saveMeta(meta);
        } else {
          await saveMeta({ ...entry, name });
        }
        await showLibrary();
      } catch (error) {
        $("notice").textContent = `couldn't rename: ${message(error)}`;
      }
    },
    duplicate: async (entry: DocMeta) => {
      try {
        // The open drawing: save its very latest first (a failed save still
        // leaves its last stored version to copy).
        if (entry.id === meta.id) await saveNow({ thumbnail: true }).catch(() => {});
        const stored = await loadDoc(entry.id);
        if (!stored) throw new Error("it's no longer in the library");
        const now = Date.now();
        const copy: DocMeta = {
          ...stored.meta,
          id: newId(),
          name: `${entry.name} copy`,
          createdAt: now,
          savedAt: now,
        };
        await saveDoc(copy, stored.data);
        await showLibrary();
      } catch (error) {
        $("notice").textContent = `couldn't duplicate: ${message(error)}`;
      }
    },
    remove: async (entry: DocMeta) => {
      if (!confirm(`Delete "${entry.name}"? This can't be undone.`)) return;
      try {
        if (entry.id !== meta.id) {
          await deleteDoc(entry.id);
          await showLibrary();
          return;
        }
        // Deleting the open drawing: move to the most recent other one that
        // opens, or a new blank one if there's none (as the remembered
        // new-drawing choices make them). (Not through `switchTo`, which
        // would save the drawing being deleted.)
        discarding = true;
        await deleteDoc(entry.id);
        const next = (await listDocs()).find((d) => !d.problem);
        await setCurrent(next ? next.id : await addNew(rememberedChoices()));
        location.reload();
      } catch (error) {
        discarding = autosaveOff;
        $("notice").textContent = `couldn't delete: ${message(error)}`;
      }
    },
  };
  $("library-close").onclick = () => library.classList.add("hidden");

  // ----- files ----------------------------------------------------------------
  // Saving and exporting hand the browser a file to download, named after
  // the drawing. Importing reads a file, checks it opens, and adds it to the
  // library as a new drawing.

  /** The drawing's name made safe as a file name. */
  const fileName = () => meta.name.replace(/[\\/:*?"<>|]+/g, "-").trim() || "minxel";

  // The most recent download's data. Kept until the next download rather
  // than freed on a timer: iOS asks "Download?" first and reads the data
  // only once answered, however long that takes (unless another download
  // starts first). At most one file is held.
  let lastDownload: string | undefined;

  /** Offer bytes to the user as a downloaded file. */
  function download(bytes: Uint8Array<ArrayBuffer>, name: string, type: string) {
    if (lastDownload) URL.revokeObjectURL(lastDownload);
    lastDownload = URL.createObjectURL(new Blob([bytes], { type }));
    const link = document.createElement("a");
    link.href = lastDownload;
    link.download = name;
    link.click();
  }

  const fileInput = $<HTMLInputElement>("file-input");
  // No `accept` filter: iOS greys out files whose type it doesn't know, and
  // it doesn't know .minxel. The engine checks the contents instead.
  $("library-import").onclick = () => fileInput.click();
  fileInput.onchange = async () => {
    const file = fileInput.files?.[0];
    fileInput.value = ""; // so choosing the same file again still fires
    if (!file) return;
    let bytes: Uint8Array;
    let opened: MinxelDocument;
    try {
      bytes = new Uint8Array(await file.arrayBuffer());
      opened = core.openDocument(bytes); // refuses anything that isn't a sound .minxel
    } catch (error) {
      $("notice").textContent = `couldn't import ${file.name}: ${message(error)}`;
      return;
    }
    // Keep the pencil's palette index if the imported file lists it (the
    // color there may differ), and keep the eraser (0, never listed) as is.
    const listed = opened.palette().map((c) => c.index);
    const color = ui.color;
    const pencil = color === 0 || listed.includes(color) ? color : (listed[0] ?? 0);
    const name = file.name.replace(/\.minxel$/i, "") || "Imported";
    try {
      await switchTo(() => addToLibrary(opened, name, bytes, pencil));
    } finally {
      opened.dispose();
    }
  };

  // ----- keyboard -----------------------------------------------------------

  // ----- page zoom ------------------------------------------------------------
  // The page itself should never be zoomed (the drawing has its own zoom),
  // but iPad zooms it anyway at times: in on a text field with small type
  // when it gets focus (a layer name, a slider value), and on quick double
  // taps where its browser ignores touch-action. Re-applying the viewport
  // settings makes it return to normal size.

  /** Put the page back to its normal size. */
  function resetPageZoom() {
    const meta = document.querySelector<HTMLMetaElement>('meta[name="viewport"]');
    if (!meta) return;
    const content = meta.content;
    meta.content = `${content}, initial-scale=1`; // a change, so it's re-read
    requestAnimationFrame(() => {
      meta.content = content;
    });
  }
  // Leaving a text field: back to normal (focusing one zoomed it).
  document.addEventListener("focusout", (e) => {
    if (isTextField(e.composedPath()[0])) resetPageZoom();
  });
  // Any other zoom: back to normal shortly after the fingers lift (not
  // while they're down: that could be a pinch undoing it; not while typing:
  // the focus zoom is the browser keeping the field readable).
  let fingers = 0;
  let zoomCheck: ReturnType<typeof setTimeout> | undefined;
  const checkPageZoom = () => {
    clearTimeout(zoomCheck);
    zoomCheck = setTimeout(() => {
      const zoomed = (window.visualViewport?.scale ?? 1) > 1.01;
      if (zoomed && fingers === 0 && !isTextField(focusedElement())) resetPageZoom();
    }, 300); // after the browser's zoom animation
  };
  const countFingers = (e: TouchEvent) => {
    fingers = e.touches.length;
    if (fingers === 0) checkPageZoom();
  };
  for (const type of ["touchstart", "touchend", "touchcancel"] as const) {
    document.addEventListener(type, countFingers, { capture: true, passive: true });
  }
  window.visualViewport?.addEventListener("resize", checkPageZoom);

  let spaceHeld = false; // space + drag pans with the mouse
  document.addEventListener("keydown", (e) => {
    // Not while the library covers the drawing (or it's being left): an
    // undo there would change a drawing the user can't see.
    if (switching || !library.classList.contains("hidden") || ui.busy) return;
    // Nor while a new drawing is being set up: its panel takes the keys
    // (typing sizes, Escape to close).
    if (newDrawingPanel.isOpen) return;
    // Not while typing (a layer name, a slider value): those keys are text.
    // The field may be inside a component's shadow DOM, where `e.target` is
    // only the component, so look at the event's real origin.
    if (isTextField(e.composedPath()[0])) return;
    const key = e.key.toLowerCase();
    if (e.metaKey || e.ctrlKey) {
      if (key === "z") {
        e.preventDefault();
        // The drawing's history, as the gestures (or a transform's steps).
        ui.stepDrawing(e.shiftKey);
      } else if (key === "y") {
        e.preventDefault();
        ui.stepDrawing(true);
      } else if (key === "a") {
        e.preventDefault(); // (not the page's text)
        act(() => doc.selectAll());
      } else if (key === "d") {
        e.preventDefault(); // (not a bookmark)
        act(() => doc.selectNone());
      } else if (key === "i" && e.shiftKey) {
        e.preventDefault();
        act(() => doc.invertSelection());
      }
      return;
    }
    // A transform: Enter keeps it, Escape puts it back, arrows nudge it a
    // pixel (with shift, ten).
    const t = ui.transform;
    if (t) {
      const step = e.shiftKey ? 10 : 1;
      const nudges: Record<string, [number, number]> = {
        arrowleft: [-step, 0],
        arrowright: [step, 0],
        arrowup: [0, -step],
        arrowdown: [0, step],
      };
      const nudge = nudges[key];
      if (key === "enter" || key === "escape") {
        e.preventDefault();
        ui.finishTransform(key === "enter");
        return;
      }
      if (nudge && !stroke) {
        e.preventDefault();
        t.nudge(...nudge);
        ui.render();
        return;
      }
    }
    const center = { x: canvas.clientWidth / 2, y: canvas.clientHeight / 2 };
    if (key === " ") {
      spaceHeld = true;
      canvas.classList.add("panning");
    } else if (key === "0") {
      renderer.fitToView();
    } else if (key === "=" || key === "+") {
      renderer.viewport.zoomAt(center, 1.25);
    } else if (key === "-") {
      const startScale = renderer.viewport.scale;
      renderer.viewport.zoomAt(center, 0.8);
      renderer.snapToFitIfZoomedOut({ startScale });
    }
  });
  document.addEventListener("keyup", (e) => {
    if (e.key === " ") {
      spaceHeld = false;
      canvas.classList.remove("panning");
    }
  });

  // ----- pointer input --------------------------------------------------------
  // Pen: always draws. Mouse: draws; middle button or space+drag pans.
  // Touch: on a device where a pen has been used, fingers only navigate (one
  //   pans, two pinch-zoom-rotate). Otherwise one finger draws, and a second
  //   finger turns it into a navigation gesture, cancelling the stroke.
  //   A quick tap with two fingers undoes; with three fingers, redoes (the
  //   limits, TAP_MAX_MS and TAP_MAX_MOVE, are shared with the tip and
  //   texture editors, which tap the same way: @minxel/ui touch-gesture.ts).

  let penSeen = false;
  /**
   * The pointer currently drawing, and when its stroke began. A press with
   * the fill tool is a "stroke" too, of one of two kinds:
   *   - `fill` (pen, mouse): filled at once, in an open edit that ends when
   *     the pointer lifts;
   *   - `fill on lift` (a finger): filled when it lifts, at where it
   *     landed. A finger may be the first of a pinch or a two-finger undo
   *     tap, and a big fill can take longer than such a tap may last; so
   *     nothing happens until the finger is known to be alone. A second
   *     finger just forgets it.
   */
  let stroke: {
    pointerId: number;
    startTime: number;
    fromTouch: boolean;
    kind: "brush" | "fill" | "fill on lift" | "drag";
    /** Where a `fill on lift` landed (document pixels). */
    at?: Point;
    /** A `drag`'s: a select tool's shape, or a transform's handle. */
    drag?: Drag;
  } | null = null;
  /** Fingers currently down (canvas-local positions), for navigation gestures. */
  const touches = new Map<number, Point>();
  /** Mouse pan in progress. */
  let mousePan: { pointerId: number; last: Point } | null = null;
  /**
   * Where the latest pinch's fingers were centered, or null if the current
   * touch gesture hasn't pinched. Snap-to-fit lands near there on release.
   */
  let pinchCenter: Point | null = null;
  /**
   * The current touch gesture, from the first finger down to the last finger
   * up, tracked to recognize two- and three-finger taps.
   */
  let gesture: {
    startTime: number;
    /** Most fingers down at once. */
    maxFingers: number;
    /** Furthest any finger has moved from where it landed. */
    maxMove: number;
    /** Where each finger landed. */
    landed: Map<number, Point>;
    /** The view before the gesture: a tap restores it, undoing the tiny nudge
     * the fingers inevitably gave it. */
    view: ViewState;
    /** Whether the browser cancelled any of its touches (e.g. iPad palm
     * rejection when the Pencil lands). A cancelled gesture is never a tap. */
    cancelled: boolean;
    /** Whether its first finger was used up by the interface (a tap that
     * closed something, or an eyedropper pick). Later fingers may still pan
     * and zoom, but the gesture never draws and is never an undo/redo tap. */
    usedUp: boolean;
    /** Whether this gesture grabbed the canvas mid snap-glide. If so, it may
     * snap without the usual zoom-out test (see snapToFitIfZoomedOut). */
    interruptedSnap: boolean;
    /** Whether its first finger's stroke was refused (say, on a hidden
     * layer), showing why. If a second finger then makes it a pinch or a
     * tap, that finger was never drawing: the message goes. */
    strokeRefused: boolean;
  } | null = null;

  /**
   * A pen sample for the brush engine: the exact (fractional) document
   * position, pressure (pens only; anything else counts as full pressure),
   * the rotation slider's current value, and time since the stroke began.
   */
  const sampleOf = (e: PointerEvent, startTime: number) => {
    const p = renderer.screenToDoc(e.clientX, e.clientY);
    return {
      x: p.x,
      y: p.y,
      pressure: e.pointerType === "pen" ? e.pressure : 1,
      rotation: ui.rotation,
      time: e.timeStamp - startTime,
    };
  };

  /** How many document pixels one CSS pixel spans now (for handle sizes). */
  const docPerCss = () => 1 / renderer.viewport.scale;

  function startStroke(e: PointerEvent, fromTouch: boolean) {
    if (switching) return; // leaving this drawing: nothing more gets saved
    const base = { pointerId: e.pointerId, startTime: e.timeStamp, fromTouch };
    // A transform in progress: the press works its box.
    const transform = ui.transform;
    if (transform) {
      const p = renderer.screenToDoc(e.clientX, e.clientY);
      stroke = { ...base, kind: "drag", drag: transform.press(p, docPerCss()) };
      return;
    }
    // The select tool: the press drags out a shape (shift adds to the
    // selection, alt takes from it, whatever the bar says).
    const select = ui.select;
    if (select) {
      const p = renderer.screenToDoc(e.clientX, e.clientY);
      const mode = e.shiftKey ? "add" : e.altKey ? "subtract" : select.mode;
      const drag = new SelectDrag(select.shape, p, docPerCss(), (result) =>
        ui.applySelection(result, mode),
      );
      stroke = { ...base, kind: "drag", drag };
      return;
    }
    if (ui.fill) {
      const p = renderer.screenToDoc(e.clientX, e.clientY);
      const at = { x: Math.floor(p.x), y: Math.floor(p.y) };
      if (fromTouch) {
        stroke = { ...base, kind: "fill on lift", at };
        return;
      }
      // The pixel under the press, filled in an edit left open (see `stroke`).
      act(() => {
        fillAt(at, false);
        stroke = { ...base, kind: "fill" };
      });
      return;
    }
    act(() => {
      // A seed of its own: each stroke jitters and scatters afresh.
      doc.beginStroke(ui.brush(), ui.color, randomSeed());
      stroke = { ...base, kind: "brush" };
    });
    if (stroke) feedStroke([sampleOf(e, e.timeStamp)]);
  }

  /**
   * Fill at a document pixel with the current color and fill options, in
   * an edit: ended at once with `end`, else left open for the caller. A
   * refused fill (say, erasing on an alpha lock) leaves no edit open; the
   * error goes on to `act`, which shows it.
   */
  function fillAt(at: Point, end: boolean) {
    const fill = ui.fill;
    if (!fill) return;
    doc.beginEdit();
    try {
      doc.fill(at.x, at.y, ui.color, fill);
    } catch (error) {
      doc.cancelEdit();
      throw error;
    }
    if (end) doc.endEdit();
  }

  /**
   * End the stroke in progress (or a fill's edit): kept, or, with `cancel`,
   * taken back without a trace.
   */
  function finishStroke(cancel: boolean, lifted = false) {
    const s = stroke;
    stroke = null;
    if (!s) return;
    // (A drag ending may be a transform's own: it doesn't end the transform.)
    act(() => {
      switch (s.kind) {
        case "fill on lift":
          // Only a finger that lifted, alone, fills (`stroke`).
          if (lifted && !cancel && s.at) fillAt(s.at, true);
          break;
        case "fill":
          if (cancel) doc.cancelEdit();
          else doc.endEdit();
          break;
        case "drag":
          s.drag?.end(cancel);
          break;
        case "brush":
          if (cancel) doc.cancelStroke();
          else doc.endStroke();
      }
    }, true);
  }

  /**
   * Hand samples to the stroke in progress. If the engine refuses them
   * (say, a broken pen reports NaN), abandon the stroke and show why,
   * rather than leave it open: an open stroke blocks undo, saving and
   * every other action.
   */
  function feedStroke(samples: StrokeSample[]) {
    try {
      doc.addSamples(samples);
    } catch (error) {
      stroke = null;
      act(() => {
        doc.cancelStroke();
        throw error; // act() shows it
      });
    }
  }

  canvas.addEventListener("pointerdown", (e) => {
    // Pointer capture: keep receiving this pointer's events even if it
    // wanders outside the canvas (e.g. over a panel).
    canvas.setPointerCapture(e.pointerId);
    const at = renderer.clientToView(e.clientX, e.clientY);
    // A tap on the drawing closes the panels; with the eyedropper armed,
    // it picks the color there instead of drawing, and while the hotbar is
    // being arranged it just ends that. (Not for a finger joining a gesture
    // already under way.)
    let usedUp = false;
    if (touches.size === 0) {
      const p = renderer.screenToDoc(e.clientX, e.clientY);
      usedUp = ui.canvasPointer(p.x, p.y);
    }
    // A used-up pen or mouse press is done. A used-up finger still joins the
    // touch gesture below, so a second finger landing next pans or zooms
    // rather than starting a stroke of its own.
    if (usedUp && e.pointerType !== "touch") return;

    if (e.pointerType === "pen") {
      penSeen = true;
      if (!stroke) startStroke(e, false);
    } else if (e.pointerType === "mouse") {
      if (e.button === 1 || (e.button === 0 && spaceHeld)) {
        mousePan = { pointerId: e.pointerId, last: at };
      } else if (e.button === 0 && !stroke) {
        startStroke(e, false);
      }
    } else {
      gesture ??= {
        startTime: performance.now(),
        maxFingers: 0,
        maxMove: 0,
        landed: new Map(),
        view: renderer.viewport.state,
        cancelled: false,
        usedUp,
        interruptedSnap: renderer.isAnimating,
        strokeRefused: false,
      };
      gesture.landed.set(e.pointerId, at);
      touches.set(e.pointerId, at);
      gesture.maxFingers = Math.max(gesture.maxFingers, touches.size);
      if (gesture.usedUp) {
        // Never a stroke: the gesture began with a used-up finger.
      } else if (!penSeen && touches.size === 1 && !stroke) {
        startStroke(e, true);
        gesture.strokeRefused = !stroke;
      } else if (gesture.strokeRefused) {
        // A second finger: not a refused stroke after all, but a gesture.
        gesture.strokeRefused = false;
        $("error").textContent = "";
      } else if (stroke?.fromTouch) {
        // A second finger arrived: the first one was starting a gesture, not
        // a stroke. Take the stroke back without leaving history behind.
        finishStroke(true);
      }
    }
  });

  canvas.addEventListener("pointermove", (e) => {
    if (stroke && e.pointerId === stroke.pointerId) {
      if (stroke.kind === "drag") {
        const p = renderer.screenToDoc(e.clientX, e.clientY);
        stroke.drag?.move(p, { shift: e.shiftKey });
        return;
      }
      if (stroke.kind !== "brush") return; // a fill happens at one point; moving adds nothing
      // All samples since the last event, not just the latest (see the pen test spike).
      const events = e.getCoalescedEvents?.() ?? [];
      const start = stroke.startTime;
      // One call into the engine for the whole batch.
      feedStroke((events.length > 0 ? events : [e]).map((ev) => sampleOf(ev, start)));
      return;
    }

    const at = renderer.clientToView(e.clientX, e.clientY);
    if (mousePan && e.pointerId === mousePan.pointerId) {
      renderer.viewport.panBy(at.x - mousePan.last.x, at.y - mousePan.last.y);
      mousePan.last = at;
      return;
    }

    const landed = gesture?.landed.get(e.pointerId);
    if (gesture && landed) {
      gesture.maxMove = Math.max(gesture.maxMove, Math.hypot(at.x - landed.x, at.y - landed.y));
    }

    const previous = touches.get(e.pointerId);
    if (!previous || stroke) return;
    // Navigate with the first two fingers down. pinch() needs both fingers'
    // old and new positions. Only this finger moved in this event.
    const [first, second] = [...touches.keys()];
    if (second === undefined) {
      renderer.viewport.panBy(at.x - previous.x, at.y - previous.y);
    } else if (e.pointerId === first || e.pointerId === second) {
      const a0 = touches.get(first ?? -1) ?? at;
      const b0 = touches.get(second) ?? at;
      const a1 = e.pointerId === first ? at : a0;
      const b1 = e.pointerId === second ? at : b0;
      renderer.viewport.pinch(a0, b0, a1, b1);
      pinchCenter = { x: (a1.x + b1.x) / 2, y: (a1.y + b1.y) / 2 };
    }
    touches.set(e.pointerId, at);
  });

  const pointerEnd = (e: PointerEvent) => {
    const wasTouch = touches.delete(e.pointerId);
    if (wasTouch && gesture && e.type === "pointercancel") gesture.cancelled = true;
    if (wasTouch && touches.size === 0) touchGestureEnded();
    if (mousePan?.pointerId === e.pointerId) mousePan = null;
    if (stroke?.pointerId === e.pointerId) {
      // pointercancel means the browser took the pointer away mid-stroke
      // (e.g. a system gesture): abandon the stroke rather than keep half of it.
      finishStroke(e.type === "pointercancel", true);
    }
  };
  /** The last finger lifted: was it a tap, or the end of a pinch? */
  function touchGestureEnded() {
    const g = gesture;
    const focus = pinchCenter;
    gesture = null;
    pinchCenter = null;
    const isTap =
      g !== null &&
      !g.cancelled &&
      !g.usedUp &&
      g.maxFingers >= 2 &&
      g.maxMove < TAP_MAX_MOVE &&
      performance.now() - g.startTime < TAP_MAX_MS;
    if (isTap) {
      renderer.viewport.setState(g.view);
      // Two fingers undo, three redo: the drawing's history only.
      if (g.maxFingers === 2) ui.stepDrawing(false);
      else if (g.maxFingers === 3) ui.stepDrawing(true);
    } else if (g && (focus || g.interruptedSnap)) {
      // A pinch that decisively zoomed out past "fit" snaps near where it
      // ended. A gesture that grabbed the canvas mid-glide (even a one-finger
      // pan) gets to finish that snap, without the zoom-out test.
      const startScale = g.interruptedSnap ? undefined : g.view.scale;
      renderer.snapToFitIfZoomedOut({ startScale, focus: focus ?? undefined });
    }
  }

  canvas.addEventListener("pointerup", pointerEnd);
  canvas.addEventListener("pointercancel", pointerEnd);

  // Wheel: pan; with Ctrl/⌘ (also what a trackpad pinch sends), zoom at the cursor.
  // Wheel events have no "gesture ended" event, so snap-to-fit runs once the
  // zooming has paused briefly.
  let wheelZoomTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * The current burst of wheel-zooming (null between bursts): its starting
   * zoom, or undefined if it interrupted a snap glide (see touchGestureEnded).
   */
  let wheelBurst: { startScale: number | undefined } | null = null;
  canvas.addEventListener(
    "wheel",
    (e) => {
      e.preventDefault(); // don't scroll or zoom the page itself
      // deltaMode 1 means "lines" (Firefox with a mouse wheel); convert to pixels.
      const unit = e.deltaMode === 1 ? 16 : 1;
      if (e.ctrlKey || e.metaKey) {
        const at = renderer.clientToView(e.clientX, e.clientY);
        wheelBurst ??= {
          startScale: renderer.isAnimating ? undefined : renderer.viewport.scale,
        };
        renderer.viewport.zoomAt(at, Math.exp(-e.deltaY * unit * 0.01));
        clearTimeout(wheelZoomTimer);
        wheelZoomTimer = setTimeout(() => {
          const startScale = wheelBurst?.startScale;
          wheelBurst = null;
          renderer.snapToFitIfZoomedOut({ startScale, focus: at });
        }, 200);
      } else {
        renderer.viewport.panBy(-e.deltaX * unit, -e.deltaY * unit);
      }
    },
    { passive: false }, // required for preventDefault() to work on wheel events
  );

  // ----- frame loop -----------------------------------------------------------

  let shownViewVersion = -1;
  const overlay = new Overlay($<HTMLCanvasElement>("overlay"));
  function tick() {
    // A transform drag's latest position, placed before drawing, so the
    // pixels and the box (the overlay, below) move in the same frame.
    ui.transform?.flush();
    renderer.frame();
    // The select and transform tools' overlay: the shape being dragged
    // out, or a transform's box. (Cleared once when there's neither.)
    const transform = ui.transform;
    const drag = stroke?.kind === "drag" ? stroke.drag : undefined;
    overlay.draw(
      {
        box: transform
          ? { corners: transform.corners(), handles: transform.handles(docPerCss()) }
          : undefined,
        outline: drag instanceof SelectDrag ? drag.outline() : undefined,
      },
      (p) => renderer.viewport.toScreen(p),
    );
    // Autosave: restart the countdown whenever the document changes, so the
    // save happens once things have been quiet for a moment.
    if (doc.revision !== seenRevision) {
      seenRevision = doc.revision;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(autosave, AUTOSAVE_DELAY_MS);
    }
    const v = renderer.viewport;
    if (v.version !== shownViewVersion) {
      shownViewVersion = v.version;
      const degrees = Math.round((v.rotation * 180) / Math.PI);
      info.view = `${Math.round(v.scale * 100)}%  ${degrees}°`;
      showInfo();
    }
    requestAnimationFrame(tick);
  }

  /**
   * The view and autosave info, shown in the status line and at the top of
   * the drawing menu (⋯ in the title chip): its place when the status line
   * doesn't show it (small screens, or turned off; owner, 2026-12-28).
   */
  const info = { view: "", saved: "" };
  function showInfo() {
    $("view").textContent = info.view;
    $("saved").textContent = info.saved;
    $("info").textContent = [info.view, info.saved].filter(Boolean).join(" · ");
  }

  // ----- panels ---------------------------------------------------------------

  /** Bring the interface up to date with the document (after any change). */
  function renderPanels() {
    ui.render();
  }

  // ----- autosave -------------------------------------------------------------
  // Saves (a) about a second after the document stops changing (see tick),
  // and (b) immediately when the page is hidden: switching apps or tabs,
  // locking the screen. (b) is the one that matters on iOS, which may discard
  // a hidden tab at any moment without further warning.

  let seenRevision = doc.revision;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  // Never write while leaving this drawing, or if the library couldn't even
  // be read (writing blind could clobber what's there).
  let discarding = autosaveOff;
  // The last saved bytes and the revision they captured. Hiding the page
  // saves the view and color even when the document hasn't changed, and can
  // reuse these instead of re-encoding the whole document.
  // (This keeps one compressed copy of the document in memory for the life
  // of the page: fine for the harness, worth revisiting for long sessions.)
  let lastSaved: { revision: number; bytes: Uint8Array } | undefined;

  // The revision the document had when loaded: what the stored copy is.
  const loadedRevision = doc.revision;
  // The revision the stored thumbnail shows, if it's current (see
  // DocMeta.thumbnailAt): then nothing needs redrawing until an edit.
  let thumbnailRevision =
    meta.thumbnail && meta.thumbnailAt === meta.savedAt ? doc.revision : undefined;

  /**
   * Save the open drawing to the library now. Problems are reported in
   * #notice *and* thrown, so callers that must not go on after a failed
   * save (`switchTo`) can stop; `autosave` below wraps it for event
   * handlers, which ignore the throw.
   *
   * `thumbnail`: also refresh the library thumbnail if it's out of date.
   * Only when the library is about to be looked at (showing it, moving to
   * another drawing): a thumbnail of a big, fully painted canvas can take
   * well over 100 ms, too slow for the timed autosave while drawing or the
   * save when the page is hidden (which must finish before iOS may freeze
   * the page). A drawing saved without one is marked stale (see
   * DocMeta.thumbnailAt), so the next look redraws it.
   */
  async function saveNow(options: { thumbnail?: boolean } = {}): Promise<void> {
    clearTimeout(saveTimer);
    if (discarding || doc.isEditing) return; // a stroke's end triggers a save anyway
    let bytes: Uint8Array;
    // Changed since the stored copy: the last save this visit, or what was
    // loaded.
    const changed = doc.revision !== (lastSaved?.revision ?? loadedRevision);
    try {
      bytes = lastSaved && !changed ? lastSaved.bytes : doc.save();
      lastSaved = { revision: doc.revision, bytes };
    } catch (error) {
      $("notice").textContent = `autosave failed: ${message(error)}`;
      throw error;
    }
    // The library's "last saved" means the drawing changed, not just the view.
    if (changed) {
      meta.savedAt = Date.now();
      meta.size = bytes.length;
    }
    if (options.thumbnail && thumbnailRevision !== doc.revision) {
      meta.thumbnail = doc.thumbnail();
      meta.thumbnailAt = meta.savedAt;
      thumbnailRevision = doc.revision;
    }
    delete meta.problem; // it opened, so it isn't a problem any more
    const data: DocData = { bytes, view: renderer.viewport.state, color: ui.color };
    try {
      await saveDoc(meta, data);
      const kb = Math.round(bytes.length / 1024);
      info.saved = `saved ${new Date().toLocaleTimeString()} (${kb} KB)`;
      showInfo();
    } catch (error) {
      $("notice").textContent = `autosave failed: ${message(error)}`;
      throw error;
    }
  }
  /** `saveNow` for event handlers, which can't wait: problems are already reported. */
  const autosave = () => {
    saveNow().catch(() => {});
  };

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "hidden") return;
    // Mid-stroke? Keep what's drawn so far: finish the stroke (and a
    // transform: the page may not come back), then save.
    finishStroke(false);
    ui.finishTransform(true);
    autosave();
  });
  // Backup for browsers that unload without a visibility change.
  window.addEventListener("pagehide", autosave);

  renderPanels();
  tick();
}

/**
 * A drawing to start with when there's none to open (a first visit), made
 * from the remembered new-drawing choices, and its pencil's palette index.
 */
function startingDrawing(core: MinxelCore): { doc: MinxelDocument; pencil: number } {
  const choices = rememberedChoices();
  return { doc: createDrawing(core, choices), pencil: pencilFor(choices) };
}

/**
 * Open the library's current drawing. With none (first visit), or if it
 * can't be opened, start a new drawing and add it to the library. A
 * drawing that can't be opened stays in the library, marked with why.
 */
async function openLibrary(core: MinxelCore): Promise<{
  doc: MinxelDocument;
  /** The open drawing's library entry (kept up to date by autosave). */
  meta: DocMeta;
  restored?: DocData;
  /** For a new drawing (nothing restored): the pencil's palette index. */
  pencil?: number;
  problem?: string;
  /** True if autosave must stay off: the library couldn't be read. */
  autosaveOff: boolean;
}> {
  const now = Date.now();
  const entryFor = (name: string): DocMeta => ({
    id: newId(),
    name,
    createdAt: now,
    savedAt: now,
    size: 0,
  });
  const problems: string[] = [];
  let docs: DocMeta[];
  try {
    const current = await currentId();
    docs = await listDocs();
    // The current drawing first, then the others that last opened fine,
    // most recent first: the first one that opens is the one shown.
    const candidates = [
      ...(current ? [current] : []),
      ...docs.filter((d) => !d.problem && d.id !== current).map((d) => d.id),
    ];
    for (const id of candidates) {
      const stored = await loadDoc(id);
      if (!stored) continue;
      let doc: MinxelDocument;
      try {
        doc = core.openDocument(stored.data.bytes);
      } catch (error) {
        // Keep it, marked with why, and try the next one.
        stored.meta.problem = message(error);
        problems.push(
          `couldn't open "${stored.meta.name}" (${message(error)}); it's kept in the library`,
        );
        await saveMeta(stored.meta).catch(() => {});
        continue;
      }
      // Remember it as the open one. Not essential: if this fails, the
      // next visit finds it again the same way.
      if (id !== current) await setCurrent(id).catch(() => {});
      return {
        doc,
        meta: stored.meta,
        restored: stored.data,
        ...(problems.length ? { problem: problems.join("; ") } : {}),
        autosaveOff: false,
      };
    }
  } catch (error) {
    // The storage itself failed. The drawings may well still be there, so
    // start blank but don't write anything.
    return {
      ...startingDrawing(core),
      meta: entryFor("Drawing (not saved)"),
      problem: `couldn't read the library (${message(error)}); autosave is off for this visit`,
      autosaveOff: true,
    };
  }
  // Nothing to open (first visit, or none would open): a new drawing.
  const { doc, pencil } = startingDrawing(core);
  const meta = entryFor(nextDrawingName(docs));
  try {
    const bytes = doc.save();
    meta.size = bytes.length;
    meta.thumbnail = doc.thumbnail();
    meta.thumbnailAt = meta.savedAt;
    await saveDoc(meta, { bytes, color: pencil });
    await setCurrent(meta.id);
  } catch (error) {
    problems.push(`couldn't store the new drawing (${message(error)})`);
  }
  return {
    doc,
    meta,
    pencil,
    ...(problems.length ? { problem: problems.join("; ") } : {}),
    autosaveOff: false,
  };
}

/** "Drawing N", one past the highest N already used (names don't repeat after deletes). */
function nextDrawingName(docs: readonly DocMeta[]): string {
  const used = docs
    .map((d) => Number(/^Drawing (\d+)$/.exec(d.name)?.[1]))
    .filter(Number.isInteger);
  return `Drawing ${Math.max(0, ...used) + 1}`;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

main().catch((error: unknown) => {
  document.body.textContent = `failed to start: ${String(error)}`;
  console.error(error);
});

/** The focused element, looking inside components (shadow DOM) to the field itself. */
function focusedElement(): Element | undefined {
  let focused = document.activeElement;
  while (focused?.shadowRoot?.activeElement) focused = focused.shadowRoot.activeElement;
  return focused ?? undefined;
}

/** Whether `target` takes typed text (so keys pressed there aren't shortcuts). */
function isTextField(target: EventTarget | undefined): boolean {
  return (
    target instanceof HTMLTextAreaElement ||
    (target instanceof HTMLInputElement &&
      !["checkbox", "radio", "button"].includes(target.type)) ||
    (target instanceof HTMLElement && target.isContentEditable)
  );
}
