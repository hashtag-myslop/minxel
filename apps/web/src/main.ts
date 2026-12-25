/**
 * DEBUG HARNESS for the engine and renderer (see the note in index.html).
 *
 * Wires plain DOM controls to a MinxelDocument and draws it with the GPU
 * Renderer. Lets a human test drawing, palette and layer edits, history
 * chains, and canvas navigation (zoom, pan, rotate) on real devices.
 *
 * Patterns:
 * - Every panel action goes through `act()`, which runs it, shows any engine
 *   error, and re-renders the panels from the document. The document is the
 *   single source of truth: this file keeps almost no state of its own.
 * - The canvas is redrawn by the renderer's own loop (`renderer.frame()` every
 *   animation frame). It pulls changes from the document, so nothing here has
 *   to tell it what to redraw.
 *
 * Pointer input is deliberately simple. A proper input package (@minxel/input)
 * comes later, and this logic will move there.
 */
import { loadCore, type MinxelCore, type MinxelDocument, type StrokeSample } from "@minxel/core";
import { MAX_SCALE, MIN_SCALE, type Point, Renderer, type ViewState } from "@minxel/render";
import { PRESETS } from "./brushes";
import {
  clearSession,
  loadSession,
  requestPersistence,
  type Session,
  saveSession,
  setAsideSession,
} from "./session-store";

/** Autosave this long after the document stops changing. */
const AUTOSAVE_DELAY_MS = 1000;

/** A touch gesture counts as a tap if it ends within this time... */
const TAP_MAX_MS = 350;
/** ...and no finger strays further than this from where it landed (CSS px). */
const TAP_MAX_MOVE = 15;

/** Paintbunny's default palette, for continuity with the old project. */
const START_PALETTE = [
  0xffffff, 0xf5c86e, 0xe67d55, 0xbe3228, 0x64734b, 0x4b4678, 0x3c2837, 0x000000,
];
const WIDTH = 512;
const HEIGHT = 384;

/** Look up an element by id. Throws early and clearly if the HTML changes. */
function $<T extends HTMLElement = HTMLElement>(id: string): T {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
}

const hex = (color: number) => `#${color.toString(16).padStart(6, "0")}`;

async function main() {
  const core = await loadCore();
  requestPersistence();
  const { doc, restored, problem, autosaveOff } = await openSession(core);
  const canvas = $<HTMLCanvasElement>("canvas");
  const renderer = new Renderer(canvas, doc);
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

  const picker = $<HTMLInputElement>("picker");

  // ----- brush ----------------------------------------------------------------

  const rotationSlider = $<HTMLInputElement>("rotation");
  const sizeSlider = $<HTMLInputElement>("size");
  let preset = PRESETS[1] ?? PRESETS[0];
  const pixelPerfect = $<HTMLInputElement>("pixel-perfect");
  /** The selected preset, at the size slider's size, pixel perfect or not. */
  const currentBrush = () => ({
    ...(preset?.brush ?? { tip: [], size: 1 }),
    size: Number(sizeSlider.value),
    pixelPerfect: pixelPerfect.checked,
  });
  // The grid is a renderer setting: display only, nothing to do with the document.
  const gridToggle = $<HTMLInputElement>("grid");
  gridToggle.onchange = () => {
    renderer.grid = gridToggle.checked;
  };
  // Browsers (Firefox especially) restore checkbox states on reload: start
  // from whatever the box shows.
  renderer.grid = gridToggle.checked;

  function renderBrushControls() {
    $("presets").replaceChildren(
      ...PRESETS.map((p) => {
        const b = document.createElement("button");
        b.textContent = p.name;
        b.className = p === preset ? "active" : "";
        b.onclick = () => {
          preset = p;
          sizeSlider.value = String(p.brush.size);
          renderBrushControls();
        };
        return b;
      }),
    );
    $("size-value").textContent = `${sizeSlider.value}px`;
    $("rotation-value").textContent = `${rotationSlider.value}°`;
  }
  sizeSlider.oninput = renderBrushControls;
  rotationSlider.oninput = renderBrushControls;
  sizeSlider.value = String(preset?.brush.size ?? 12);
  renderBrushControls();

  // The only harness-side document state: which color the pencil uses (0 = eraser).
  let color = restored?.color ?? 8; // default: black, the last START_PALETTE entry

  // ----- panel actions ------------------------------------------------------

  /** Run an action, report engine errors, then refresh the panels. */
  function act(action: () => void) {
    try {
      action();
      $("error").textContent = "";
    } catch (error) {
      $("error").textContent = error instanceof Error ? error.message : String(error);
    }
    renderPanels();
  }

  const pickerColor = () => Number.parseInt(picker.value.slice(1), 16);

  $("undo").onclick = () => act(() => doc.undo());
  $("redo").onclick = () => act(() => doc.redo());
  $("new-doc").onclick = async () => {
    // With autosave off, the stored autosave couldn't be read at startup and
    // was left alone; starting over deletes it, so say so.
    const discards = autosaveOff
      ? "The current one will be discarded, and the unreadable autosave deleted."
      : "The current one will be discarded.";
    if (!confirm(`Start a new document? ${discards}`)) return;
    discarding = true; // no autosave may resurrect it on the way out
    try {
      await clearSession();
      location.reload();
    } catch (error) {
      // Still on the old document: back to however autosave was before
      // (which stays off if the saved session couldn't be read).
      discarding = autosaveOff;
      $("notice").textContent = `couldn't start a new document: ${message(error)}`;
    }
  };
  // ----- files ----------------------------------------------------------------
  // Saving and exporting hand the browser a file to download. Opening reads a
  // file, checks it opens, and makes it the autosaved session, then reloads:
  // the same path as restoring after a reload, so there's one way in.

  /** A local date and time for file names, like 2026-12-25-1430. */
  const stamp = () => {
    const d = new Date();
    const two = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}`;
  };

  // The most recent download's data. Kept until the next download rather
  // than freed on a timer: iOS asks "Download?" first and reads the data
  // only once answered, however long that takes. At most one file is held.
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

  $("save-file").onclick = () =>
    act(() => {
      const history = $<HTMLInputElement>("save-history").checked;
      // application/octet-stream: browsers keep the .minxel name as given.
      download(doc.save({ history }), `minxel-${stamp()}.minxel`, "application/octet-stream");
    });

  $("export-png").onclick = () =>
    act(() => {
      const scale = Number($<HTMLSelectElement>("export-scale").value);
      const suffix = scale === 1 ? "" : `@${scale}x`;
      download(doc.exportPng({ scale }), `minxel-${stamp()}${suffix}.png`, "image/png");
    });

  const fileInput = $<HTMLInputElement>("file-input");
  // No `accept` filter: iOS greys out files whose type it doesn't know, and
  // it doesn't know .minxel. The engine checks the contents instead.
  $("open-file").onclick = () => fileInput.click();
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
      $("notice").textContent = `couldn't open ${file.name}: ${message(error)}`;
      return;
    }
    // Keep the pencil's palette index if the opened file lists it (the color
    // there may differ), and keep the eraser (0, never listed) as is.
    const listed = opened.palette().map((c) => c.index);
    const keptColor = color === 0 || listed.includes(color) ? color : (listed[0] ?? 0);
    opened.dispose();
    // With autosave off, the stored autosave couldn't be read at startup and
    // was left alone in case it's recoverable. Opening a file overwrites it,
    // so say so.
    const replaces = autosaveOff
      ? "It replaces the current drawing and the unreadable autosave."
      : "It replaces the current drawing.";
    if (!confirm(`Open ${file.name}? ${replaces}`)) return;
    discarding = true; // no autosave may overwrite it on the way out
    try {
      // No view: the opened document is fitted to the screen.
      await saveSession({ bytes, color: keptColor, savedAt: Date.now() });
      location.reload();
    } catch (error) {
      discarding = autosaveOff;
      $("notice").textContent = `couldn't open ${file.name}: ${message(error)}`;
    }
  };

  $("toggle-panel").onclick = (e) => {
    const hidden = $("panel").classList.toggle("hidden");
    (e.target as HTMLElement).textContent = hidden ? "show panel" : "hide panel";
  };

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

  // ----- keyboard -----------------------------------------------------------

  let spaceHeld = false; // space + drag pans with the mouse
  document.addEventListener("keydown", (e) => {
    const key = e.key.toLowerCase();
    if (e.metaKey || e.ctrlKey) {
      if (key === "z") {
        e.preventDefault();
        act(() => (e.shiftKey ? doc.redo() : doc.undo()));
      } else if (key === "y") {
        e.preventDefault();
        act(() => doc.redo());
      }
      return;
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
  //   A quick tap with two fingers undoes; with three fingers, redoes.

  let penSeen = false;
  /** The pointer currently drawing, and when its stroke began. */
  let stroke: { pointerId: number; startTime: number; fromTouch: boolean } | null = null;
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
    /** Whether this gesture grabbed the canvas mid snap-glide. If so, it may
     * snap without the usual zoom-out test (see snapToFitIfZoomedOut). */
    interruptedSnap: boolean;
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
      rotation: Number(rotationSlider.value),
      time: e.timeStamp - startTime,
    };
  };

  function startStroke(e: PointerEvent, fromTouch: boolean) {
    act(() => {
      doc.beginStroke(currentBrush(), color);
      stroke = { pointerId: e.pointerId, startTime: e.timeStamp, fromTouch };
    });
    if (stroke) feedStroke([sampleOf(e, e.timeStamp)]);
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
        interruptedSnap: renderer.isAnimating,
      };
      gesture.landed.set(e.pointerId, at);
      touches.set(e.pointerId, at);
      gesture.maxFingers = Math.max(gesture.maxFingers, touches.size);
      if (!penSeen && touches.size === 1 && !stroke) {
        startStroke(e, true);
      } else if (stroke?.fromTouch) {
        // A second finger arrived: the first one was starting a gesture, not
        // a stroke. Take the stroke back without leaving history behind.
        act(() => doc.cancelStroke());
        stroke = null;
      }
    }
  });

  canvas.addEventListener("pointermove", (e) => {
    if (stroke && e.pointerId === stroke.pointerId) {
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
      stroke = null;
      // pointercancel means the browser took the pointer away mid-stroke
      // (e.g. a system gesture): abandon the stroke rather than keep half of it.
      act(() => (e.type === "pointercancel" ? doc.cancelStroke() : doc.endStroke()));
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
      g.maxFingers >= 2 &&
      g.maxMove < TAP_MAX_MOVE &&
      performance.now() - g.startTime < TAP_MAX_MS;
    if (isTap) {
      renderer.viewport.setState(g.view);
      if (g.maxFingers === 2) act(() => doc.undo());
      else if (g.maxFingers === 3) act(() => doc.redo());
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
  function tick() {
    renderer.frame();
    // Autosave: restart the countdown whenever the document changes, so the
    // save happens once things have been quiet for a moment.
    if (doc.revision !== seenRevision) {
      seenRevision = doc.revision;
      clearTimeout(saveTimer);
      saveTimer = setTimeout(saveNow, AUTOSAVE_DELAY_MS);
    }
    const v = renderer.viewport;
    if (v.version !== shownViewVersion) {
      shownViewVersion = v.version;
      const degrees = Math.round((v.rotation * 180) / Math.PI);
      $("view").textContent = `${Math.round(v.scale * 100)}%  ${degrees}°`;
    }
    requestAnimationFrame(tick);
  }

  // ----- panels ---------------------------------------------------------------

  function renderPanels() {
    if (doc.isEditing) return; // panels can't change mid-stroke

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
          renderPanels();
        };
        return b;
      }),
    );
    const eraser = document.createElement("button");
    eraser.className = `swatch eraser${color === 0 ? " active" : ""}`;
    eraser.title = "eraser (index 0)";
    eraser.onclick = () => {
      color = 0;
      renderPanels();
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

  // ----- autosave -------------------------------------------------------------
  // Saves (a) about a second after the document stops changing (see tick),
  // and (b) immediately when the page is hidden: switching apps or tabs,
  // locking the screen. (b) is the one that matters on iOS, which may discard
  // a hidden tab at any moment without further warning.

  let seenRevision = doc.revision;
  let saveTimer: ReturnType<typeof setTimeout> | undefined;
  // Never write while discarding the document, or if the saved session
  // couldn't even be read (it might still be there; overwriting it with this
  // blank document could destroy it).
  let discarding = autosaveOff;
  // The last saved bytes and the revision they captured. Hiding the page
  // saves the view and color even when the document hasn't changed, and can
  // reuse these instead of re-encoding the whole document.
  // (This keeps one compressed copy of the document in memory for the life
  // of the page: fine for the harness, worth revisiting for long sessions.)
  let lastSaved: { revision: number; bytes: Uint8Array } | undefined;

  function saveNow() {
    clearTimeout(saveTimer);
    if (discarding || doc.isEditing) return; // a stroke's end triggers a save anyway
    let bytes: Uint8Array;
    try {
      bytes = lastSaved?.revision === doc.revision ? lastSaved.bytes : doc.save();
      lastSaved = { revision: doc.revision, bytes };
    } catch (error) {
      $("notice").textContent = `autosave failed: ${message(error)}`;
      return;
    }
    const session: Session = {
      bytes,
      view: renderer.viewport.state,
      color,
      savedAt: Date.now(),
    };
    saveSession(session).then(
      () => {
        const kb = Math.round(bytes.length / 1024);
        $("saved").textContent = `saved ${new Date().toLocaleTimeString()} (${kb} KB)`;
      },
      (error: unknown) => {
        $("notice").textContent = `autosave failed: ${message(error)}`;
      },
    );
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState !== "hidden") return;
    // Mid-stroke? Keep what's drawn so far: finish the stroke, then save.
    if (stroke) {
      stroke = null;
      act(() => doc.endStroke());
    }
    saveNow();
  });
  // Backup for browsers that unload without a visibility change.
  window.addEventListener("pagehide", saveNow);

  picker.value = hex(doc.palette().find((c) => c.index === color)?.color ?? 0);
  renderPanels();
  tick();
}

/**
 * Open the autosaved document, or create a new one if there's none. A saved
 * session that can't be opened is set aside (never deleted) and reported.
 */
async function openSession(core: MinxelCore): Promise<{
  doc: MinxelDocument;
  restored?: Session;
  problem?: string;
  /** True if autosave must stay off: the saved session couldn't be read. */
  autosaveOff: boolean;
}> {
  const fresh = () => core.createDocument({ width: WIDTH, height: HEIGHT, colors: START_PALETTE });
  let saved: Session | undefined;
  try {
    saved = await loadSession();
  } catch (error) {
    // The storage itself failed. A saved session may well still be there, so
    // start blank but don't autosave over it.
    return {
      doc: fresh(),
      problem: `couldn't read the autosave (${message(error)}); autosave is off for this visit`,
      autosaveOff: true,
    };
  }
  if (!saved) return { doc: fresh(), autosaveOff: false };
  try {
    return { doc: core.openDocument(saved.bytes), restored: saved, autosaveOff: false };
  } catch (error) {
    // The engine refused the file. Keep it under another key, then start fresh.
    try {
      const key = await setAsideSession(saved);
      return {
        doc: fresh(),
        problem: `couldn't restore autosave (${message(error)}); kept it as "${key}"`,
        autosaveOff: false,
      };
    } catch (setAsideError) {
      return {
        doc: fresh(),
        problem: `couldn't restore or set aside the autosave (${message(setAsideError)}); autosave is off`,
        autosaveOff: true,
      };
    }
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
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
