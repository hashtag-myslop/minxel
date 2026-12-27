/**
 * The brush studio: a full-screen editor for the brush library
 * (owner, 2026-12-26: "this is going to end up being pretty in-depth").
 *
 * Three columns (markup in index.html, `#studio`; on narrow screens the
 * first two share the top and the pad takes the bottom third):
 * - **libraries**, as tabs: brushes, tips, textures (textures come later).
 * - **the editor** for what's selected in the open tab. Brushes and tips
 *   are edited separately (owner: keep the concerns apart; it matters more
 *   on small screens):
 *   - a **brush**: its name; which tip (choosing from the tip library; "edit
 *     this tip" opens it in the tips tab); its texture (solid for now);
 *     shape (the cage: the tip's rotation inside it, width, height); stroke
 *     (size, spacing, pixel perfect); pressure (→ size and → density, each
 *     switchable without losing its curve, its controls folding away when
 *     off).
 *   - a **tip**: its name and the tip editor (the pad lists the brushes
 *     using it: an edit changes them all). "+" copies the selected tip, to
 *     change on its own; a tip in use can't be deleted.
 *
 * - **try it**: a scratch pad, drawing with the pen's brush, size and
 *   rotation (the side bar's size and rotation sliders show over the pad,
 *   where they always are; narrow, they're pinned beside it, which
 *   `measurePadColumn` makes possible). With the tips tab open it also lists the
 *   brushes using the tip, their samples changing as the tip is edited
 *   (owner: see how a tip edit affects that group). Picking one there makes
 *   it the pen's brush, the same as picking it in the brushes tab, so the
 *   side bar's sliders act on the brush the pad draws with (owner). A tip no
 *   brush uses is tried on its own at the pen's size.
 *
 * Each list has a "+" and a trash can on a bar at its top; deleting asks
 * on that bar (`<mx-ask>`), as deleting a layer does (owner).
 *
 * The tip editor's undo history lasts while a tip is open; picking another
 * tip, another tab, or closing the studio forgets it (owner).
 *
 * Every change goes straight into the library (which checks it with the
 * engine and saves after a pause), so the brushes panel, the hotbar and
 * the pen follow along live. A change the engine refuses shows its reason
 * and is undone in the controls. Selecting a brush also makes it the pen's.
 */
import type { Brush, MinxelCore, MinxelDocument, PressureCurve, StrokeSample } from "@minxel/core";
import type { Ask, Curve, EditablePoint, Panel, Range, Tiles, TipEditor, Toggle } from "@minxel/ui";
import type { BrushLibrary, BrushSettings } from "./brush-library";
import type { BrushPictures } from "./brush-pictures";

export interface StudioHost {
  core: MinxelCore;
  library: BrushLibrary;
  pictures: BrushPictures;
  /** Make brush `id` the pen's brush (at its own size). */
  chooseBrush(id: string): void;
  /** The pen's brush, at the pen's size (what the scratch pad draws with). */
  penBrush(): Brush;
  /** The pen's color (0xRRGGBB), for the scratch pad. */
  ink(): number;
  /** The rotation slider's angle, degrees (the pad isn't turned). */
  rotation(): number;
}

export interface Studio {
  /** Open the studio on brush `id`. */
  open(id: string): void;
  /** What the scratch pad draws with now (for the side bar's tip preview). */
  padBrush(): Brush;
  readonly isOpen: boolean;
}

type Tab = "brushes" | "tips" | "textures";

/** Scratch pad pixels are shown this big (CSS px per document pixel). */
export const PAD_ZOOM = 2;

const el = <T extends HTMLElement>(id: string) => {
  const found = document.getElementById(id);
  if (!found) throw new Error(`missing #${id}`);
  return found as T;
};

export function createStudio(host: StudioHost): Studio {
  const { library, pictures } = host;
  const panel = el<Panel>("studio");
  const tipEditor = el<TipEditor>("studio-tip-editor");
  let tab: Tab = "brushes";
  let brushId = library.brushes[0]?.id ?? "";
  /** The tip open in the tips tab. */
  let tipId = library.tips[0]?.id ?? "";

  // ----- tabs ----------------------------------------------------------------------

  const tabButtons = [...panel.querySelectorAll<HTMLButtonElement>(".studio-tabs [data-tab]")];
  for (const button of tabButtons) {
    button.onclick = () => showTab(button.dataset.tab as Tab);
  }
  /** Take away an unanswered delete question (it's then a "no"). */
  function dismissAsks() {
    for (const id of ["studio-brush-ask", "studio-tip-ask"]) el<Ask>(id).dismiss();
  }
  function showTab(next: Tab) {
    if (next !== tab) tipEditor.resetHistory();
    dismissAsks();
    commitTyping();
    tab = next;
    if (tab === "tips") followTip();
    for (const b of tabButtons) b.setAttribute("aria-selected", String(b.dataset.tab === tab));
    for (const pane of panel.querySelectorAll<HTMLElement>("[data-pane]")) {
      pane.hidden = pane.dataset.pane !== tab;
    }
    render();
  }

  // ----- refusals ----------------------------------------------------------------------

  const problem = el("studio-problem");
  let problemTimer: ReturnType<typeof setTimeout> | undefined;
  /** Show the engine's (or library's) reason for refusing a change; null: none. */
  function show(reason: string | null) {
    if (!reason) return;
    problem.textContent = `can't: ${reason}`;
    clearTimeout(problemTimer);
    problemTimer = setTimeout(() => {
      problem.textContent = "";
    }, 5000);
    render(); // put the controls back to what the library holds
  }

  // ----- brushes tab: the list ------------------------------------------------------

  el<Tiles>("studio-brushes").addEventListener("tile-select", (e) => {
    selectBrush((e as CustomEvent<{ id: string }>).detail.id);
  });
  el("studio-new").onclick = () => {
    const copy = library.duplicateBrush(brushId);
    if (copy) selectBrush(copy);
  };
  el("studio-delete").onclick = async () => {
    const b = library.brush(brushId);
    if (!b || library.brushes.length <= 1) return;
    if (!(await el<Ask>("studio-brush-ask").ask(`delete brush “${b.name}”?`, "delete"))) return;
    const at = library.brushes.indexOf(b);
    library.deleteBrush(b.id);
    const next = library.brushes[Math.min(at, library.brushes.length - 1)];
    if (next) selectBrush(next.id);
  };
  function selectBrush(id: string) {
    // A question or a typed name belongs to the brush selected until now.
    dismissAsks();
    commitTyping();
    brushId = id;
    host.chooseBrush(id);
    render();
  }

  // ----- brushes tab: the editor -----------------------------------------------------

  const nameField = el<HTMLInputElement>("studio-name");
  nameField.addEventListener("change", () => {
    show(library.updateBrush(brushId, { name: nameField.value }));
    // Back to the name the library holds (a blank one is kept as it was).
    nameField.value = library.brush(brushId)?.name ?? "";
  });
  el<Tiles>("studio-brush-tip").addEventListener("tile-select", (e) => {
    show(library.updateBrush(brushId, { tip: (e as CustomEvent<{ id: string }>).detail.id }));
  });
  el("studio-edit-tip").onclick = () => {
    const b = library.brush(brushId);
    if (b) setTip(b.tip);
    showTab("tips");
  };

  /** Apply a settings change to the brush (the pen's size follows its size). */
  function setSettings(change: Partial<BrushSettings>) {
    const reason = library.updateBrush(brushId, { settings: change });
    if (reason) return show(reason);
    if (change.size !== undefined) host.chooseBrush(brushId);
  }

  const ranges: [string, keyof BrushSettings][] = [
    ["studio-inner", "innerRotation"],
    ["studio-squash-x", "squashX"],
    ["studio-squash-y", "squashY"],
    ["studio-size", "size"],
    ["studio-spacing", "spacing"],
  ];
  for (const [id, key] of ranges) {
    const range = el<Range>(id);
    const apply = (e: Event) =>
      setSettings({ [key]: (e as CustomEvent<{ value: number }>).detail.value });
    range.addEventListener("range-input", apply);
    range.addEventListener("range-change", apply);
  }
  el<Toggle>("studio-pixel-perfect").addEventListener("switch", (e) => {
    setSettings({ pixelPerfect: (e as CustomEvent<{ on: boolean }>).detail.on });
  });

  // Pressure: a switch each (off keeps the curve), and three sliders.
  const PRESSURE = [
    { which: "size", curve: "pressureSize", on: "pressureSizeOn" },
    { which: "density", curve: "pressureDensity", on: "pressureDensityOn" },
  ] as const;
  for (const p of PRESSURE) {
    el<Toggle>(`studio-p${p.which}-on`).addEventListener("switch", (e) => {
      setSettings({ [p.on]: (e as CustomEvent<{ on: boolean }>).detail.on });
    });
    const parts: [string, keyof PressureCurve][] = [
      ["zero", "atZero"],
      ["full", "atFull"],
      ["gamma", "gamma"],
    ];
    for (const [part, field] of parts) {
      const range = el<Range>(`studio-p${p.which}-${part}`);
      const apply = (e: Event) => {
        const curve = library.brush(brushId)?.settings[p.curve];
        if (!curve) return;
        const value = (e as CustomEvent<{ value: number }>).detail.value;
        setSettings({ [p.curve]: { ...curve, [field]: value } });
      };
      range.addEventListener("range-input", apply);
      range.addEventListener("range-change", apply);
    }
  }

  // ----- tips tab --------------------------------------------------------------------

  /**
   * Make `id` the open tip. Every change of tip goes through here: the
   * editor's undo history belongs to one tip, so it's forgotten whenever
   * the tip changes (otherwise undo could write one tip's old shapes into
   * another).
   */
  function setTip(id: string) {
    if (id === tipId) return;
    tipEditor.resetHistory();
    tipId = id;
  }
  /** Open tip `id` in the tips tab (its own, fresh edit history). */
  function openTip(id: string) {
    dismissAsks();
    commitTyping();
    setTip(id);
    followTip();
    render();
  }
  /**
   * Keep the selected brush (the pen's) one that uses the open tip, if any
   * does: the pad draws with it and the side bar's sliders act on it. The
   * selection stays where it was if it already uses the tip.
   */
  function followTip() {
    const users = library.usersOf(tipId);
    const first = users[0];
    if (first && !users.some((b) => b.id === brushId)) {
      brushId = first.id;
      host.chooseBrush(first.id);
    }
  }
  el<Tiles>("studio-tips").addEventListener("tile-select", (e) => {
    openTip((e as CustomEvent<{ id: string }>).detail.id);
  });
  // "+": a copy of the selected tip.
  el("studio-tip-copy").onclick = () => {
    const tip = library.tip(tipId);
    const copy = tip && library.addTip(`${tip.name} copy`, tip.points);
    if (copy) openTip(copy);
  };
  // The trash can is off while brushes use the tip (a note says so).
  el("studio-tip-delete").onclick = async () => {
    const tip = library.tip(tipId);
    if (!tip || library.usersOf(tip.id).length > 0) return;
    if (!(await el<Ask>("studio-tip-ask").ask(`delete tip “${tip.name}”?`, "delete"))) return;
    const at = library.tips.indexOf(tip);
    library.deleteTip(tip.id);
    openTip(library.tips[Math.min(at, library.tips.length - 1)]?.id ?? "");
  };
  const tipName = el<HTMLInputElement>("studio-tip-name");
  tipName.addEventListener("change", () => {
    show(library.updateTip(tipId, { name: tipName.value }));
    tipName.value = library.tip(tipId)?.name ?? "";
  });

  /**
   * Finish typing in a name field before the selection changes, so the
   * name goes to the brush or tip it was typed for. (A tap on a tile
   * usually takes focus away first anyway, firing "change"; this makes
   * sure of it.) A typed slider value needs nothing: re-rendering for the
   * new selection replaces it.
   */
  function commitTyping() {
    for (const field of [nameField, tipName]) {
      if (document.activeElement === field) field.blur(); // fires "change" now
    }
  }
  // Undo / redo keys for the tip editor, while the tips tab is open (not
  // while typing a name: that field has its own undo).
  // (On the document: after a tap in the editor, focus is often on the page.)
  document.addEventListener("keydown", (e) => {
    if (
      !panel.open ||
      tab !== "tips" ||
      !(e.metaKey || e.ctrlKey) ||
      e.composedPath()[0] instanceof HTMLInputElement
    ) {
      return;
    }
    const key = e.key.toLowerCase();
    if (key === "z" || key === "y") {
      e.preventDefault();
      if (key === "y" || e.shiftKey) tipEditor.redo();
      else tipEditor.undo();
    }
  });
  const editTip = (e: Event) => {
    const points = (e as CustomEvent<{ points: readonly EditablePoint[] }>).detail.points;
    show(library.updateTip(tipId, { points }));
  };
  tipEditor.addEventListener("tip-input", editTip);
  tipEditor.addEventListener("tip-change", editTip);

  // ----- the scratch pad --------------------------------------------------------------
  // A small document of its own, at PAD_ZOOM. Not saved anywhere.

  // The tip's brushes (tips tab): picking one selects it, as in the brushes tab.
  el<Tiles>("studio-pad-brushes").addEventListener("tile-select", (e) => {
    selectBrush((e as CustomEvent<{ id: string }>).detail.id);
  });

  /**
   * What the pad draws with: the pen's brush, which in the tips tab is one
   * using the tip (followTip) — unless no brush uses it yet: then the tip
   * on its own, at the pen's size.
   */
  function padBrush(): Brush {
    const pen = host.penBrush();
    if (tab !== "tips" || library.brush(brushId)?.tip === tipId) return pen;
    return { tip: library.tip(tipId)?.points ?? [], size: pen.size };
  }

  const pad = el<HTMLCanvasElement>("studio-pad");
  let padDoc: MinxelDocument | null = null;
  let padStroke: { pointerId: number; start: number } | null = null;

  /** A fresh, blank pad the size of its box (also when the box resizes). */
  function resetPad() {
    padDoc?.dispose();
    padStroke = null;
    const box = pad.getBoundingClientRect();
    const w = Math.max(16, Math.floor(box.width / PAD_ZOOM));
    const h = Math.max(16, Math.floor(box.height / PAD_ZOOM));
    padDoc = host.core.createDocument({ width: w, height: h, colors: [host.ink()] });
    pad.width = w;
    pad.height = h;
    paintPad();
  }

  /**
   * Show the pad's pixels, at most once a frame: a Pencil sends moves
   * faster than the screen redraws, and each paint copies the whole pad.
   */
  let padFrame = 0;
  function paintPad() {
    if (padFrame) return;
    padFrame = requestAnimationFrame(() => {
      padFrame = 0;
      if (!padDoc) return;
      const pixels = new Uint8ClampedArray(padDoc.compositeRgba());
      pad.getContext("2d")?.putImageData(new ImageData(pixels, padDoc.width), 0, 0);
    });
  }

  const sample = (e: PointerEvent, start: number): StrokeSample => {
    const box = pad.getBoundingClientRect();
    return {
      x: ((e.clientX - box.left) / box.width) * pad.width,
      y: ((e.clientY - box.top) / box.height) * pad.height,
      pressure: e.pointerType === "pen" ? e.pressure : 1,
      rotation: host.rotation(),
      time: e.timeStamp - start,
    };
  };

  pad.addEventListener("pointerdown", (e) => {
    if (!padDoc || padStroke || !e.isPrimary) return;
    pad.setPointerCapture(e.pointerId);
    // The pen's color may have changed since the pad was made.
    padDoc.setColor(1, host.ink());
    try {
      padDoc.beginStroke(padBrush(), 1);
    } catch (error) {
      // Shouldn't happen (the library checks brushes, the pen's size is
      // kept within each brush's limit), but if the engine refuses, say why.
      show(error instanceof Error ? error.message : String(error));
      return;
    }
    padStroke = { pointerId: e.pointerId, start: e.timeStamp };
    padDoc.addSamples([sample(e, e.timeStamp)]);
    paintPad();
  });
  pad.addEventListener("pointermove", (e) => {
    if (!padDoc || padStroke?.pointerId !== e.pointerId) return;
    const start = padStroke.start;
    const events = e.getCoalescedEvents?.() ?? [];
    padDoc.addSamples((events.length > 0 ? events : [e]).map((ev) => sample(ev, start)));
    paintPad();
  });
  const endPad = (e: PointerEvent) => {
    if (!padDoc || padStroke?.pointerId !== e.pointerId) return;
    padStroke = null;
    if (e.type === "pointercancel") padDoc.cancelStroke();
    else padDoc.endStroke();
    paintPad();
  };
  pad.addEventListener("pointerup", endPad);
  pad.addEventListener("pointercancel", endPad);
  el("studio-clear").onclick = resetPad;
  new ResizeObserver(() => {
    if (panel.open) {
      resetPad();
      measurePadColumn();
    }
  }).observe(pad);

  /**
   * Tell the page's CSS where the pad's column is: on narrow screens the
   * app's side bar (fixed-position, outside the studio) is pinned beside it
   * at the same height (index.html). Wide layouts ignore these.
   */
  function measurePadColumn() {
    const column = pad.parentElement;
    if (!column) return;
    const box = column.getBoundingClientRect();
    document.body.style.setProperty("--studio-pad-top", `${box.top}px`);
    document.body.style.setProperty("--studio-pad-height", `${box.height}px`);
  }

  // ----- open, close, render --------------------------------------------------------------

  el("studio-done").onclick = () => {
    commitTyping();
    tipEditor.resetHistory();
    dismissAsks();
    // The pad's document goes with the studio (opening makes a new one).
    padDoc?.dispose();
    padDoc = null;
    padStroke = null;
    panel.open = false;
    document.body.classList.remove("studio-open");
    library.flush(); // don't wait for the pause
  };
  library.onChange(() => {
    if (panel.open) render();
  });

  /** Bring every control up to date with the library. */
  function render() {
    const b = library.brush(brushId) ?? library.brushes[0];
    if (!b) return;
    brushId = b.id;
    if (!library.tip(tipId)) setTip(b.tip); // e.g. the open tip was deleted
    const tipTiles = (size: number) =>
      library.tips.map((t) => ({
        id: t.id,
        label: t.name,
        image: pictures.tip(t.points, size, 1.2),
      }));

    if (tab === "brushes") {
      const list = el<Tiles>("studio-brushes");
      list.tiles = library.brushes.map((x) => {
        const brush = library.resolve(x.id);
        return { id: x.id, label: x.name, image: brush ? pictures.sample(brush) : undefined };
      });
      list.active = b.id;
      el("studio-delete").toggleAttribute("disabled", library.brushes.length <= 1);
      if (document.activeElement !== nameField) nameField.value = b.name;
      const resolved = library.resolve(b.id);
      if (resolved) el<HTMLImageElement>("studio-preview").src = pictures.preview(resolved);
      const choice = el<Tiles>("studio-brush-tip");
      choice.tiles = tipTiles(48);
      choice.active = b.tip;

      const s = b.settings;
      el<Range>("studio-inner").value = s.innerRotation;
      el<Range>("studio-squash-x").value = s.squashX;
      el<Range>("studio-squash-y").value = s.squashY;
      el<Range>("studio-size").value = s.size;
      el<Range>("studio-spacing").value = s.spacing;
      el<Toggle>("studio-pixel-perfect").on = s.pixelPerfect;
      for (const p of PRESSURE) {
        const curve = s[p.curve];
        const on = s[p.on];
        el<Toggle>(`studio-p${p.which}-on`).on = on;
        // Off folds the curve's controls away (they keep their values).
        el(`studio-p${p.which}-body`).hidden = !on;
        el<Curve>(`studio-p${p.which}-curve`).curve = curve;
        el<Range>(`studio-p${p.which}-zero`).value = curve.atZero;
        el<Range>(`studio-p${p.which}-full`).value = curve.atFull;
        el<Range>(`studio-p${p.which}-gamma`).value = curve.gamma ?? 1;
      }
    }

    if (tab === "tips") {
      const tip = library.tip(tipId);
      const list = el<Tiles>("studio-tips");
      list.tiles = tipTiles(48);
      list.active = tipId;
      if (tip) {
        if (document.activeElement !== tipName) tipName.value = tip.name;
        tipEditor.points = tip.points;
        tipEditor.preview = pictures.tip(tip.points, 160);
        const users = library.usersOf(tip.id);
        el("studio-tip-delete").toggleAttribute("disabled", users.length > 0);
        el("studio-tip-locked").hidden = users.length === 0;

        // The pad's brushes: the tip's users, the selected one (the pen's) lit.
        const padList = el<Tiles>("studio-pad-brushes");
        padList.tiles = users.map((x) => {
          const brush = library.resolve(x.id);
          return { id: x.id, label: x.name, image: brush ? pictures.sample(brush) : undefined };
        });
        padList.active = brushId;
        padList.parentElement?.classList.toggle("empty", users.length === 0);
        el("studio-pad-note").textContent =
          users.length === 0
            ? "no brush uses this tip yet: trying it on its own, at the pen's size."
            : "brushes that use this tip:";
      }
    }
  }

  return {
    open(id: string) {
      brushId = library.brush(id) ? id : (library.brushes[0]?.id ?? "");
      panel.open = true;
      document.body.classList.add("studio-open");
      tipEditor.resetHistory();
      showTab("brushes");
      // The pad's box only has a size once the studio shows.
      requestAnimationFrame(() => {
        resetPad();
        measurePadColumn();
      });
    },
    get isOpen() {
      return panel.open;
    },
    padBrush,
  };
}
