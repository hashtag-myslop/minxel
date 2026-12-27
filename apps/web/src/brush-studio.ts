/**
 * The brush studio: a full-screen editor for the brush library
 * (owner, 2026-12-26: "this is going to end up being pretty in-depth").
 *
 * Three columns (markup in index.html, `#studio`):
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
 *   - a **tip**: its name, which brushes use it (an edit changes them all),
 *     and the tip editor. New tips start from a few shapes; "copy" makes one
 *     to change on its own; a tip in use can't be deleted.
 * - **try it**: a scratch pad, drawing with the pen's brush, size and
 *   rotation (the side bar's size and rotation sliders show over the pad,
 *   where they always are). With the tips tab open it also lists the
 *   brushes using the tip, their samples changing as the tip is edited
 *   (owner: see how a tip edit affects that group). Picking one there makes
 *   it the pen's brush, the same as picking it in the brushes tab, so the
 *   side bar's sliders act on the brush the pad draws with (owner). A tip no
 *   brush uses is tried on its own at the size slider's size.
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
import type { Curve, EditablePoint, Panel, Range, Tiles, TipEditor, Toggle } from "@minxel/ui";
import type { BrushLibrary, BrushSettings } from "./brush-library";
import type { BrushPictures } from "./brush-pictures";
import { TIP_STARTERS } from "./brushes";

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
  readonly isOpen: boolean;
}

type Tab = "brushes" | "tips" | "textures";

/** Scratch pad pixels are shown this big (CSS px per document pixel). */
const PAD_ZOOM = 2;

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
  function showTab(next: Tab) {
    if (next !== tab) tipEditor.resetHistory();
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
    if (!(await panel.ask(`delete brush “${b.name}”?`, "delete"))) return;
    const at = library.brushes.indexOf(b);
    library.deleteBrush(b.id);
    const next = library.brushes[Math.min(at, library.brushes.length - 1)];
    if (next) selectBrush(next.id);
  };
  function selectBrush(id: string) {
    brushId = id;
    host.chooseBrush(id);
    render();
  }

  // ----- brushes tab: the editor -----------------------------------------------------

  const nameField = el<HTMLInputElement>("studio-name");
  nameField.addEventListener("change", () => {
    show(library.updateBrush(brushId, { name: nameField.value }));
  });
  el<Tiles>("studio-brush-tip").addEventListener("tile-select", (e) => {
    show(library.updateBrush(brushId, { tip: (e as CustomEvent<{ id: string }>).detail.id }));
  });
  el("studio-edit-tip").onclick = () => {
    const b = library.brush(brushId);
    if (b && b.tip !== tipId) {
      tipEditor.resetHistory();
      tipId = b.tip;
    }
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

  /** Open tip `id` in the tips tab (its own, fresh edit history). */
  function openTip(id: string) {
    if (id !== tipId) tipEditor.resetHistory();
    tipId = id;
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
  const starters = el("studio-tip-starters");
  for (const starter of TIP_STARTERS) {
    const button = document.createElement("button");
    button.textContent = starter.name;
    button.title = `a new tip, starting as a ${starter.name}`;
    button.onclick = () => openTip(library.addTip(starter.name, starter.points));
    starters.append(button);
  }
  el("studio-tip-copy").onclick = () => {
    const tip = library.tip(tipId);
    if (!tip) return;
    openTip(library.addTip(`${tip.name} copy`, tip.points));
  };
  el("studio-tip-delete").onclick = async () => {
    const tip = library.tip(tipId);
    if (!tip) return;
    const users = library.usersOf(tip.id);
    if (users.length > 0) {
      show(`tip “${tip.name}” is used by ${users.map((b) => b.name).join(", ")}`);
      return;
    }
    if (!(await panel.ask(`delete tip “${tip.name}”?`, "delete"))) return;
    const at = library.tips.indexOf(tip);
    library.deleteTip(tip.id);
    openTip(library.tips[Math.min(at, library.tips.length - 1)]?.id ?? "");
  };
  const tipName = el<HTMLInputElement>("studio-tip-name");
  tipName.addEventListener("change", () => {
    show(library.updateTip(tipId, { name: tipName.value }));
  });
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

  function paintPad() {
    if (!padDoc) return;
    const pixels = new Uint8ClampedArray(padDoc.compositeRgba());
    pad.getContext("2d")?.putImageData(new ImageData(pixels, padDoc.width), 0, 0);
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
    padDoc.beginStroke(padBrush(), 1);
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
    if (panel.open) resetPad();
  }).observe(pad);

  // ----- open, close, render --------------------------------------------------------------

  el("studio-done").onclick = () => {
    tipEditor.resetHistory();
    panel.open = false;
    document.body.classList.remove("studio-open");
    library.save(); // don't wait for the pause
  };
  library.onChange(() => {
    if (panel.open) render();
  });

  /** Bring every control up to date with the library. */
  function render() {
    const b = library.brush(brushId) ?? library.brushes[0];
    if (!b) return;
    brushId = b.id;
    if (!library.tip(tipId)) tipId = b.tip;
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
      if (resolved) el<HTMLImageElement>("studio-preview").src = pictures.preview(resolved, 0);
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
        el("studio-tip-users").textContent =
          users.length === 0
            ? "no brush uses this tip yet."
            : `used by ${users.map((x) => x.name).join(", ")}${users.length > 1 ? ": editing it changes them all (or copy it)." : "."}`;
        el("studio-tip-delete").toggleAttribute("disabled", users.length > 0);

        // The pad's brushes: the tip's users, the selected one (the pen's) lit.
        const padList = el<Tiles>("studio-pad-brushes");
        padList.tiles = users.map((x) => {
          const brush = library.resolve(x.id);
          return { id: x.id, label: x.name, image: brush ? pictures.sample(brush) : undefined };
        });
        padList.active = brushId;
        el("studio-pad-note").textContent =
          users.length === 0
            ? "no brush uses this tip yet: trying it on its own, at the size slider's size."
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
      requestAnimationFrame(resetPad);
    },
    get isOpen() {
      return panel.open;
    },
  };
}
