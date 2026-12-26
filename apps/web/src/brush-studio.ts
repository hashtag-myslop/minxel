/**
 * The brush studio: a full-screen editor for the brush library
 * (owner, 2026-12-26: "this is going to end up being pretty in-depth").
 *
 * Three columns (markup in index.html, `#studio`):
 * - **brushes**: the library; new (a copy of the selected one), delete.
 *   Selecting a brush here also makes it the pen's brush.
 * - **settings** of the selected brush, top to bottom:
 *   - its name;
 *   - **tip**: which tip from the tip library (tiles), the tip's name, new
 *     tips from starter shapes, a copy to edit on its own, delete; and the
 *     tip editor. A tip can be shared: the panel says which other brushes
 *     an edit will change.
 *   - **shape** (the cage): the tip's rotation inside it, squash.
 *   - **stroke**: size, spacing, pixel perfect.
 *   - **pressure**: pressure → size and → density curves, each on or off.
 * - **try it**: a scratch pad to draw on with the brush as it stands.
 *
 * Every change goes straight into the library (which checks it with the
 * engine and saves after a pause), so the brushes panel, the hotbar and
 * the pen follow along live. A change the engine refuses shows its reason
 * and is undone in the controls.
 */
import type { MinxelCore, MinxelDocument, PressureCurve, StrokeSample } from "@minxel/core";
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

/** Scratch pad pixels are shown this big (CSS px per document pixel). */
const PAD_ZOOM = 2;
/** A neutral pressure curve to start from when one is switched on. */
const FLAT: PressureCurve = { atZero: 1, atFull: 1, gamma: 1 };

const el = <T extends HTMLElement>(id: string) => {
  const found = document.getElementById(id);
  if (!found) throw new Error(`missing #${id}`);
  return found as T;
};

export function createStudio(host: StudioHost): Studio {
  const { library, pictures } = host;
  const panel = el<Panel>("studio");
  let brushId = library.brushes[0]?.id ?? "";

  // ----- the brush list -----------------------------------------------------------

  const brushTiles = el<Tiles>("studio-brushes");
  brushTiles.addEventListener("tile-select", (e) => {
    select((e as CustomEvent<{ id: string }>).detail.id);
  });
  el("studio-new").onclick = () => {
    const copy = library.duplicateBrush(brushId);
    if (copy) select(copy);
  };
  el("studio-delete").onclick = async () => {
    const b = library.brush(brushId);
    if (!b || library.brushes.length <= 1) return;
    if (!(await panel.ask(`delete brush “${b.name}”?`, "delete"))) return;
    const at = library.brushes.indexOf(b);
    library.deleteBrush(b.id);
    const next = library.brushes[Math.min(at, library.brushes.length - 1)];
    if (next) select(next.id);
  };

  function select(id: string) {
    brushId = id;
    host.chooseBrush(id);
    render();
  }

  // ----- name, and refusals ---------------------------------------------------------

  const nameField = el<HTMLInputElement>("studio-name");
  nameField.addEventListener("change", () => {
    show(library.updateBrush(brushId, { name: nameField.value }));
  });
  const problem = el("studio-problem");
  let problemTimer: ReturnType<typeof setTimeout> | undefined;
  /** Show the engine's reason for refusing a change (null: nothing to show). */
  function show(reason: string | null) {
    if (!reason) return;
    problem.textContent = `can't: ${reason}`;
    clearTimeout(problemTimer);
    problemTimer = setTimeout(() => {
      problem.textContent = "";
    }, 5000);
    render(); // put the controls back to what the library holds
  }

  // ----- the tip --------------------------------------------------------------------

  const tipTiles = el<Tiles>("studio-tips");
  tipTiles.addEventListener("tile-select", (e) => {
    show(library.updateBrush(brushId, { tip: (e as CustomEvent<{ id: string }>).detail.id }));
  });
  const tipName = el<HTMLInputElement>("studio-tip-name");
  tipName.addEventListener("change", () => {
    const tip = currentTip();
    if (tip) show(library.updateTip(tip.id, { name: tipName.value }));
  });
  // New tips from starter shapes, given to this brush.
  const starters = el("studio-tip-starters");
  for (const starter of TIP_STARTERS) {
    const button = document.createElement("button");
    button.textContent = starter.name;
    button.title = `a new ${starter.name} tip for this brush`;
    button.onclick = () => {
      const id = library.addTip(starter.name, starter.points);
      show(library.updateBrush(brushId, { tip: id }));
    };
    starters.append(button);
  }
  // A copy of the tip, for this brush alone: edit it without changing others.
  el("studio-tip-copy").onclick = () => {
    const tip = currentTip();
    if (!tip) return;
    const id = library.addTip(`${tip.name} copy`, tip.points);
    show(library.updateBrush(brushId, { tip: id }));
  };
  // Delete the tip: only if no other brush uses it; this brush moves to
  // another tip first.
  el("studio-tip-delete").onclick = async () => {
    const tip = currentTip();
    if (!tip) return;
    const others = library.usersOf(tip.id).filter((b) => b.id !== brushId);
    if (others.length > 0) {
      show(`tip “${tip.name}” is also used by ${others.map((b) => b.name).join(", ")}`);
      return;
    }
    const fallback = library.tips.find((t) => t.id !== tip.id);
    if (!fallback) return;
    const sure = await panel.ask(
      `delete tip “${tip.name}”? this brush switches to “${fallback.name}”.`,
      "delete",
    );
    if (!sure) return;
    const reason = library.updateBrush(brushId, { tip: fallback.id });
    if (reason) return show(reason);
    library.deleteTip(tip.id);
  };

  const tipEditor = el<TipEditor>("studio-tip-editor");
  const editTip = (e: Event) => {
    const tip = currentTip();
    const points = (e as CustomEvent<{ points: readonly EditablePoint[] }>).detail.points;
    if (tip) show(library.updateTip(tip.id, { points }));
  };
  tipEditor.addEventListener("tip-input", editTip);
  tipEditor.addEventListener("tip-change", editTip);

  const currentTip = () => {
    const b = library.brush(brushId);
    return b ? library.tip(b.tip) : undefined;
  };

  // ----- settings sliders and switches ------------------------------------------------
  // Each control edits one setting, live while it moves.

  /** Apply a settings change to the brush, then react (the pen's size follows). */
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

  // Pressure curves: a switch each, and three sliders (light, full, curve).
  for (const which of ["size", "density"] as const) {
    const key = which === "size" ? "pressureSize" : "pressureDensity";
    const curveOf = () => library.brush(brushId)?.settings[key] ?? null;
    el<Toggle>(`studio-p${which}-on`).addEventListener("switch", (e) => {
      const on = (e as CustomEvent<{ on: boolean }>).detail.on;
      setSettings({ [key]: on ? (curveOf() ?? FLAT) : null });
    });
    const parts: [string, keyof PressureCurve][] = [
      ["zero", "atZero"],
      ["full", "atFull"],
      ["gamma", "gamma"],
    ];
    for (const [part, field] of parts) {
      const range = el<Range>(`studio-p${which}-${part}`);
      const apply = (e: Event) => {
        const value = (e as CustomEvent<{ value: number }>).detail.value;
        setSettings({ [key]: { ...(curveOf() ?? FLAT), [field]: value } });
      };
      range.addEventListener("range-input", apply);
      range.addEventListener("range-change", apply);
    }
  }

  // ----- the scratch pad --------------------------------------------------------------
  // A small document of its own, at PAD_ZOOM, drawn with the brush as it
  // stands. Not saved anywhere.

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
    const brush = library.resolve(brushId);
    if (!padDoc || !brush || padStroke || !e.isPrimary) return;
    pad.setPointerCapture(e.pointerId);
    // The pen's color may have changed since the pad was made.
    padDoc.setColor(1, host.ink());
    padDoc.beginStroke(brush, 1);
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
    panel.open = false;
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
    brushTiles.tiles = library.brushes.map((x) => ({
      id: x.id,
      label: x.name,
      image: pictures.stroke(library.resolve(x.id) ?? { tip: [], size: 1 }),
    }));
    brushTiles.active = b.id;
    el("studio-delete").toggleAttribute("disabled", library.brushes.length <= 1);
    if (document.activeElement !== nameField) nameField.value = b.name;

    const tip = library.tip(b.tip);
    tipTiles.tiles = library.tips.map((t) => ({
      id: t.id,
      label: t.name,
      image: pictures.tip(t.points, 48, 1.2),
    }));
    tipTiles.active = b.tip;
    if (tip) {
      if (document.activeElement !== tipName) tipName.value = tip.name;
      tipEditor.points = tip.points;
      tipEditor.preview = pictures.tip(tip.points, 160);
      const others = library.usersOf(tip.id).filter((x) => x.id !== b.id);
      el("studio-tip-users").textContent =
        others.length > 0
          ? `also used by ${others.map((x) => x.name).join(", ")}: editing it changes them too (or make a copy).`
          : "only this brush uses this tip.";
    }

    const s = b.settings;
    el<Range>("studio-inner").value = s.innerRotation;
    el<Range>("studio-squash-x").value = s.squashX;
    el<Range>("studio-squash-y").value = s.squashY;
    el<Range>("studio-size").value = s.size;
    el<Range>("studio-spacing").value = s.spacing;
    el<Toggle>("studio-pixel-perfect").on = s.pixelPerfect;
    for (const which of ["size", "density"] as const) {
      const curve = which === "size" ? s.pressureSize : s.pressureDensity;
      el<Toggle>(`studio-p${which}-on`).on = curve !== null;
      el<Curve>(`studio-p${which}-curve`).curve = curve;
      const values = curve ?? FLAT;
      for (const [part, value] of [
        ["zero", values.atZero],
        ["full", values.atFull],
        ["gamma", values.gamma ?? 1],
      ] as const) {
        const range = el<Range>(`studio-p${which}-${part}`);
        range.value = value;
        range.disabled = curve === null;
      }
    }
  }

  return {
    open(id: string) {
      brushId = library.brush(id) ? id : (library.brushes[0]?.id ?? "");
      panel.open = true;
      render();
      // The pad's box only has a size once the studio shows.
      requestAnimationFrame(resetPad);
    },
    get isOpen() {
      return panel.open;
    },
  };
}
