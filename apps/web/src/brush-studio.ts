/**
 * The brush studio: a full-screen editor for the brush library
 * (owner, 2026-12-26: "this is going to end up being pretty in-depth").
 *
 * Three columns (markup in index.html, `#studio`; on narrow screens the
 * first two share the top and the pad takes the bottom third):
 * - **libraries**, as tabs: brushes, tips, textures.
 * - **the editor** for what's selected in the open tab. Brushes and tips
 *   are edited separately (owner: keep the concerns apart; it matters more
 *   on small screens):
 *   - a **brush**: its name; which tip (choosing from the tip library; "edit
 *     this tip" opens it in the tips tab); its texture (solid, or one from
 *     the texture library, and how it's laid on: distort, trim or tile, a
 *     quarter turn at a time in any mode, the texel size for trim and
 *     tile, and x / y offsets in whole texels for tile; docs/brush-engine.md
 *     §6); shape (the
 *     cage: the tip's rotation inside it, width, height); stroke
 *     (size, spacing, pixel perfect); jitter (rotation jitter, scatter);
 *     pressure (→ size, → spacing, → rotation jitter and → scatter, each
 *     switchable without losing its curve, its controls folding away when
 *     off).
 *   - a **tip**: its name and the tip editor (the pad lists the brushes
 *     using it: an edit changes them all). "+" copies the selected tip, to
 *     change on its own; a tip in use can't be deleted.
 *   - a **texture**: its name and the texture editor; "+", the trash can
 *     and the pad's list of users work as for tips.
 *
 * - **try it**: a scratch pad, drawing with the pen's brush, size and
 *   rotation (the side bar's size and rotation sliders show over the pad,
 *   where they always are; narrow, they're pinned beside it, which
 *   `measurePadColumn` makes possible). With the tips (or textures) tab
 *   open it also lists the brushes using the tip (or texture), their
 *   samples changing as it's edited (owner: see how a tip edit affects that
 *   group). Picking one there makes it the pen's brush, the same as picking
 *   it in the brushes tab, so the side bar's sliders act on the brush the
 *   pad draws with (owner). A tip no brush uses is tried on its own at the
 *   pen's size; a texture no brush uses, on the pen's brush.
 *
 * Each list has a "+" and a trash can on a bar at its top; deleting asks
 * on that bar (`<mx-ask>`), as deleting a layer does (owner).
 *
 * **Organizing** (owner, 2026-12-27): each list can be put in order by
 * dragging (a long press picks a tile up) and sorted into groups, one level
 * deep, that fold shut: the bar's folder button makes a new group (at the
 * top, its name ready to type); tapping a group's name renames it, and an
 * empty group can be deleted. The tips and textures bars also count what no brush
 * uses ("3 unused"): tapping that picks them out, for clean-ups. The
 * library keeps the order and groups (arrangement.ts); the brushes panel
 * and the brush editor's tip and texture choices show the same groups.
 *
 * The tip editor's undo history lasts while a tip is open; picking another
 * tip, another tab, or closing the studio forgets it (owner). The texture
 * editor's likewise.
 *
 * Every change goes straight into the library (which checks it with the
 * engine and saves after a pause), so the brushes panel, the hotbar and
 * the pen follow along live. A change the engine refuses shows its reason
 * and is undone in the controls. Selecting a brush also makes it the pen's.
 */
import {
  type Brush,
  decodeTexels,
  encodeTexels,
  MAX_TEXTURE_SCALE,
  MAX_TEXTURE_SIDE,
  MAX_TIP_BOX_PX,
  type MinxelCore,
  type MinxelDocument,
  type PressureCurve,
  randomSeed,
  type StrokeSample,
  type TextureMode,
  type TipPoint,
} from "@minxel/core";
import type {
  Ask,
  Curve,
  EditablePoint,
  Panel,
  Range,
  TextureEditor,
  Tile,
  Tiles,
  TipEditor,
  Toggle,
} from "@minxel/ui";
import { isTileGroup, noTapZoom, setIcon } from "@minxel/ui";
import { present } from "./arrangement";
import { type BrushLibrary, type BrushSettings, type LibraryKind, laidOn } from "./brush-library";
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
  /** The brush editor's folded sections (their `data-section` names), and where to keep them. */
  foldedSections(): readonly string[];
  setFoldedSections(names: readonly string[]): void;
}

export interface Studio {
  /** Open the studio on brush `id`. */
  open(id: string): void;
  /** What the scratch pad draws with now (for the side bar's tip preview). */
  padBrush(): Brush;
  readonly isOpen: boolean;
}

type Tab = "brushes" | "tips" | "textures";

/** What each way of laying a texture on does, said under the choice. */
const MODE_NOTES: Record<TextureMode, string> = {
  distort: "stretched over the tip's box: turns and squashes with each stamp.",
  trim: "texels at a fixed size, centred on each stamp: turns with the brush.",
  tile: "fixed to the canvas: every stroke uncovers the same pattern.",
};

/** The "solid" tile's picture: a texture that paints everywhere. */
const SOLID = { width: 1, height: 1, texels: encodeTexels(Uint8Array.of(1)) };

/** A new texture with nothing to copy (the library has none): blank, this big. */
const BLANK_SIDE = 128;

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
  const textureEditor = el<TextureEditor>("studio-texture-editor");
  let tab: Tab = "brushes";
  let brushId = library.brushes[0]?.id ?? "";
  /** The tip open in the tips tab. */
  let tipId = library.tips[0]?.id ?? "";
  /** The texture open in the textures tab. */
  let textureId = library.textures[0]?.id ?? "";

  // ----- tabs ----------------------------------------------------------------------

  const tabButtons = [...panel.querySelectorAll<HTMLButtonElement>(".studio-tabs [data-tab]")];
  for (const button of tabButtons) {
    button.onclick = () => showTab(button.dataset.tab as Tab);
  }
  /** Take away an unanswered delete question (it's then a "no"). */
  function dismissAsks() {
    for (const id of ["studio-brush-ask", "studio-tip-ask", "studio-texture-ask"]) {
      el<Ask>(id).dismiss();
    }
  }
  function showTab(next: Tab) {
    if (next !== tab) {
      tipEditor.resetHistory();
      textureEditor.resetHistory();
    }
    dismissAsks();
    commitTyping();
    tab = next;
    if (tab === "tips") followTip();
    if (tab === "textures") followTexture();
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

  // ----- organizing the lists ---------------------------------------------------------
  // Each tab's list is arranged by dragging; groups are made from the bar
  // and renamed or deleted from their headers. The brush editor's tip and
  // texture choices show the same groups and can fold them, but not
  // rearrange them (they're for choosing).

  /** Each tab's library, its list and its new-group button. */
  const ARRANGED: { kind: LibraryKind; list: string; addGroup: string }[] = [
    { kind: "brushes", list: "studio-brushes", addGroup: "studio-brush-group" },
    { kind: "tips", list: "studio-tips", addGroup: "studio-tip-group" },
    { kind: "textures", list: "studio-textures", addGroup: "studio-texture-group" },
  ];
  for (const { kind, list: listId, addGroup } of ARRANGED) {
    const list = el<Tiles>(listId);
    list.addEventListener("tile-move", (e) => {
      const { id, group, before } = (
        e as CustomEvent<{ id: string; group: string | null; before: string | null }>
      ).detail;
      library.moveEntry(kind, id, { group, before });
    });
    list.addEventListener("group-rename", (e) => {
      const { id, name } = (e as CustomEvent<{ id: string; name: string }>).detail;
      library.renameGroup(kind, id, name);
    });
    // Only empty groups offer delete (owner), so there's nothing to ask.
    list.addEventListener("group-delete", (e) => {
      library.deleteGroup(kind, (e as CustomEvent<{ id: string }>).detail.id);
    });
    // A new group goes at the top of the list (scrolled to), named for typing.
    el(addGroup).onclick = () => {
      dismissAsks();
      commitTyping();
      const id = library.addGroup(kind);
      list.closest("section")?.scrollTo({ top: 0 });
      list.renameGroup(id);
    };
  }
  // Folding and unfolding, from any list showing a library's groups.
  const FOLDING: [string, LibraryKind][] = [
    ...ARRANGED.map((a): [string, LibraryKind] => [a.list, a.kind]),
    ["studio-brush-tip", "tips"],
    ["studio-brush-texture", "textures"],
  ];
  for (const [listId, kind] of FOLDING) {
    el(listId).addEventListener("group-open", (e) => {
      const { id, open } = (e as CustomEvent<{ id: string; open: boolean }>).detail;
      library.setGroupOpen(kind, id, open);
    });
  }

  /**
   * Whether the tips (or textures) list is picking out the unused ones.
   * View state only: not saved, and forgotten when the studio closes.
   */
  const pickOut = { tips: false, textures: false };
  const UNUSED_SWITCHES = [
    ["studio-tip-unused", "tips"],
    ["studio-texture-unused", "textures"],
  ] as const;
  for (const [id, kind] of UNUSED_SWITCHES) {
    el(id).onclick = () => {
      pickOut[kind] = !pickOut[kind];
      render();
    };
  }
  /**
   * How a tile shows whether brushes use it, while unused ones are picked
   * out: those in use fade and the rest are tagged. Otherwise, plainly.
   */
  const usage = (on: boolean, used: boolean): Partial<Tile> =>
    on ? (used ? { dim: true } : { tag: "unused" }) : {};
  /**
   * Update the "3 unused" switch `id` for `count` unused (none: it says so,
   * and switches off).
   */
  function showUnusedSwitch(id: string, kind: "tips" | "textures", count: number) {
    if (count === 0) pickOut[kind] = false;
    const button = el<HTMLButtonElement>(id);
    button.textContent = count === 0 ? "all in use" : `${count} unused`;
    button.disabled = count === 0;
    button.setAttribute("aria-pressed", String(pickOut[kind]));
  }

  // ----- the brush editor's sections --------------------------------------------------
  // Each section (tip, texture, shape, …) folds shut by tapping its header
  // (owner: the editor got busy). Which are folded is kept between visits.

  const folded = new Set(host.foldedSections());
  for (const section of panel.querySelectorAll<HTMLElement>(".studio-section")) {
    const name = section.dataset.section ?? "";
    const button = section.querySelector<HTMLButtonElement>(".studio-fold");
    const icon = button?.querySelector<HTMLElement>(".studio-fold-icon");
    const body = section.querySelector<HTMLElement>(".studio-section-body");
    if (!button || !icon || !body) continue;
    const show = () => {
      const open = !folded.has(name);
      body.hidden = !open;
      button.setAttribute("aria-expanded", String(open));
      setIcon(icon, open ? "expanded" : "collapsed");
    };
    button.onclick = () => {
      if (!folded.delete(name)) folded.add(name);
      host.setFoldedSections([...folded]);
      show();
    };
    show();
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

  el<Tiles>("studio-brush-texture").addEventListener("tile-select", (e) => {
    // The "solid" tile's id is "" (no texture id is empty).
    const id = (e as CustomEvent<{ id: string }>).detail.id;
    show(library.updateBrush(brushId, { texture: id || null }));
  });
  el("studio-edit-texture").onclick = () => {
    const texture = library.brush(brushId)?.texture;
    if (!texture) return;
    setTexture(texture);
    showTab("textures");
  };
  for (const button of el("studio-texture-mode").querySelectorAll<HTMLElement>("[data-mode]")) {
    button.onclick = () => setSettings({ textureMode: button.dataset.mode as TextureMode });
  }
  // A quarter turn clockwise more (four come back round to none).
  el("studio-texture-turn").onclick = () => {
    const turns = library.brush(brushId)?.settings.textureTurns ?? 0;
    setSettings({ textureTurns: (turns + 1) % 4 });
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
    ["studio-jitter", "rotationJitter"],
    ["studio-scatter", "scatter"],
    ["studio-texture-scale", "textureScale"],
    ["studio-texture-offset-x", "textureOffsetX"],
    ["studio-texture-offset-y", "textureOffsetY"],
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
    { which: "spacing", curve: "pressureSpacing", on: "pressureSpacingOn" },
    { which: "jitter", curve: "pressureJitter", on: "pressureJitterOn" },
    { which: "scatter", curve: "pressureScatter", on: "pressureScatterOn" },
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

  /** The last tip outline asked of the engine, and the points it's for (`tipShape`). */
  let shapeOf: { points: readonly TipPoint[]; shape: Float64Array } | null = null;
  /**
   * The engine's exact outline of tip `points`, which the tip editor fills
   * as a vector (smooth at any zoom). Its curves are fine enough for the
   * biggest a tip gets (MAX_TIP_BOX_PX); zoomed all the way in, the editor
   * shows more (16 × a ~500 px area over 1.6 tip units, on a 2× screen:
   * ~10,000 device px a unit), where a curve strays about a device pixel
   * from true at most: still smooth. Asked again only when the points
   * change (the library hands back the same array until then), not on
   * every render.
   */
  function tipShape(points: readonly TipPoint[]): Float64Array {
    if (shapeOf?.points !== points) {
      shapeOf = { points, shape: host.core.tipOutline(points, MAX_TIP_BOX_PX) };
    }
    return shapeOf.shape;
  }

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
    const copy = tip && library.addTip(`${tip.name} copy`, tip.points, tip.id);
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
    for (const field of [nameField, tipName, textureName]) {
      if (document.activeElement === field) field.blur(); // fires "change" now
    }
  }
  // Undo / redo keys for the tip or texture editor, while its tab is open (not
  // while typing a name: that field has its own undo).
  // (On the document: after a tap in the editor, focus is often on the page.)
  document.addEventListener("keydown", (e) => {
    const editor = tab === "tips" ? tipEditor : tab === "textures" ? textureEditor : null;
    if (
      !panel.open ||
      !editor ||
      !(e.metaKey || e.ctrlKey) ||
      e.composedPath()[0] instanceof HTMLInputElement
    ) {
      return;
    }
    const key = e.key.toLowerCase();
    if (key === "z" || key === "y") {
      e.preventDefault();
      if (key === "y" || e.shiftKey) editor.redo();
      else editor.undo();
    }
  });
  const editTip = (e: Event) => {
    const points = (e as CustomEvent<{ points: readonly EditablePoint[] }>).detail.points;
    show(library.updateTip(tipId, { points }));
  };
  tipEditor.addEventListener("tip-input", editTip);
  tipEditor.addEventListener("tip-change", editTip);

  // ----- textures tab -----------------------------------------------------------------
  // Works as the tips tab does.

  /** Make `id` the open texture (forgetting the editor's history of another). */
  function setTexture(id: string) {
    if (id === textureId) return;
    textureEditor.resetHistory();
    textureId = id;
  }
  function openTexture(id: string) {
    dismissAsks();
    commitTyping();
    setTexture(id);
    followTexture();
    render();
  }
  /** Keep the selected brush one using the open texture, if any does (as followTip). */
  function followTexture() {
    const users = library.textureUsers(textureId);
    const first = users[0];
    if (first && !users.some((b) => b.id === brushId)) {
      brushId = first.id;
      host.chooseBrush(first.id);
    }
  }
  el<Tiles>("studio-textures").addEventListener("tile-select", (e) => {
    openTexture((e as CustomEvent<{ id: string }>).detail.id);
  });
  // "+": a copy of the selected texture (or, with none left, a blank one).
  el("studio-texture-copy").onclick = () => {
    const texture = library.texture(textureId);
    const copy = texture
      ? library.addTexture(`${texture.name} copy`, texture, texture.id)
      : library.addTexture("texture", {
          width: BLANK_SIDE,
          height: BLANK_SIDE,
          texels: encodeTexels(new Uint8Array(BLANK_SIDE * BLANK_SIDE)),
        });
    if (copy) openTexture(copy);
  };
  el("studio-texture-delete").onclick = async () => {
    const texture = library.texture(textureId);
    if (!texture || library.textureUsers(texture.id).length > 0) return;
    const question = `delete texture “${texture.name}”?`;
    if (!(await el<Ask>("studio-texture-ask").ask(question, "delete"))) return;
    const at = library.textures.indexOf(texture);
    library.deleteTexture(texture.id);
    openTexture(library.textures[Math.min(at, library.textures.length - 1)]?.id ?? "");
  };
  const textureName = el<HTMLInputElement>("studio-texture-name");
  textureName.addEventListener("change", () => {
    show(library.updateTexture(textureId, { name: textureName.value }));
    textureName.value = library.texture(textureId)?.name ?? "";
  });
  textureEditor.maxSide = MAX_TEXTURE_SIDE;
  el<Range>("studio-texture-scale").max = MAX_TEXTURE_SCALE;
  /**
   * What the editor shows (`shownKey`: size and base64 texels): the editor
   * is only handed the library's texture when it's something else (an
   * edit of its own is already showing, and decoding a big one costs).
   */
  let editorShows = "";
  const shownKey = (t: { width: number; height: number; texels: string }) =>
    `${t.width}×${t.height}:${t.texels}`;
  textureEditor.addEventListener("texture-change", (e) => {
    const { width, height, texels } = (
      e as CustomEvent<{ width: number; height: number; texels: Uint8Array }>
    ).detail;
    const pixels = { width, height, texels: encodeTexels(texels) };
    // Set first: the library re-renders the studio as it takes the change.
    editorShows = shownKey(pixels);
    const reason = library.updateTexture(textureId, { pixels });
    if (reason) {
      // Refused: the editor is handed the library's texture back.
      editorShows = "";
      show(reason);
    }
  });

  // ----- the scratch pad --------------------------------------------------------------
  // A small document of its own, at PAD_ZOOM. Not saved anywhere.

  // The tip's or texture's brushes: picking one selects it, as in the brushes tab.
  el<Tiles>("studio-pad-brushes").addEventListener("tile-select", (e) => {
    selectBrush((e as CustomEvent<{ id: string }>).detail.id);
  });

  /**
   * What the pad draws with: the pen's brush, which in the tips tab is one
   * using the tip (followTip) — unless no brush uses it yet: then the tip
   * on its own, at the pen's size. Likewise in the textures tab, where a
   * texture no brush uses is tried on the pen's brush, laid on as it says.
   */
  function padBrush(): Brush {
    const pen = host.penBrush();
    const b = library.brush(brushId);
    if (tab === "tips" && b?.tip !== tipId) {
      return { tip: library.tip(tipId)?.points ?? [], size: pen.size };
    }
    const texture = library.texture(textureId);
    if (tab === "textures" && b && texture && b.texture !== textureId) {
      return { ...pen, texture: laidOn(texture, b.settings) };
    }
    return pen;
  }

  const pad = el<HTMLCanvasElement>("studio-pad");
  pad.addEventListener("touchend", noTapZoom); // quick taps never zoom the page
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
      // Each pad stroke its own jitter and scatter, as on the canvas.
      padDoc.beginStroke(padBrush(), 1, randomSeed());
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
    textureEditor.resetHistory();
    dismissAsks();
    pickOut.tips = false;
    pickOut.textures = false;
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
  // A texture that couldn't be saved: said here too, as the page's notice
  // is hidden while the studio is open (and most texture saves start here).
  library.onProblem((text) => {
    if (text && panel.open) show(text);
  });

  /** Bring every control up to date with the library. */
  function render() {
    const b = library.brush(brushId) ?? library.brushes[0];
    if (!b) return;
    brushId = b.id;
    if (!library.tip(tipId)) setTip(b.tip); // e.g. the open tip was deleted
    // (Not a missing texture the brush asks for: the tab would show nothing.)
    if (!library.texture(textureId)) {
      setTexture(library.texture(b.texture)?.id ?? library.textures[0]?.id ?? "");
    }
    /** The tips as tiles, in their groups (`extra`: anything more for each tile). */
    const tipTiles = (size: number, extra: (id: string) => Partial<Tile> = () => ({})) =>
      present(library.arrangement("tips"), (id): Tile | undefined => {
        const t = library.tip(id);
        return t && { id, label: t.name, image: pictures.tip(t.points, size, 1.2), ...extra(id) };
      });
    const textureTiles = (extra: (id: string) => Partial<Tile> = () => ({})) =>
      present(library.arrangement("textures"), (id): Tile | undefined => {
        const t = library.texture(id);
        return t && { id, label: t.name, image: pictures.texture(t), ...extra(id) };
      });

    if (tab === "brushes") {
      const list = el<Tiles>("studio-brushes");
      list.tiles = present(library.arrangement("brushes"), (id): Tile | undefined => {
        const x = library.brush(id);
        const brush = library.resolve(id);
        return x && { id, label: x.name, image: brush ? pictures.sample(brush) : undefined };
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
      el<Range>("studio-jitter").value = s.rotationJitter;
      el<Range>("studio-scatter").value = s.scatter;
      el<Toggle>("studio-pixel-perfect").on = s.pixelPerfect;

      const textureChoice = el<Tiles>("studio-brush-texture");
      // "solid" first, then the ungrouped textures beside it, then the
      // groups (owner): here, for choosing, the loose textures shouldn't
      // start a row of their own below the groups. (The textures tab keeps
      // the order as arranged.)
      const textures = textureTiles();
      textureChoice.tiles = [
        { id: "", label: "solid", image: pictures.texture(SOLID) },
        ...textures.filter((e) => !isTileGroup(e)),
        ...textures.filter(isTileGroup),
      ];
      // A brush whose texture is missing paints solid; it shows as solid.
      const texture = library.texture(b.texture);
      textureChoice.active = texture?.id ?? "";
      el("studio-edit-texture").toggleAttribute("disabled", !texture);
      el("studio-texture-body").hidden = !texture;
      for (const button of el("studio-texture-mode").querySelectorAll<HTMLElement>("[data-mode]")) {
        button.setAttribute("aria-checked", String(button.dataset.mode === s.textureMode));
      }
      el("studio-texture-mode-note").textContent = MODE_NOTES[s.textureMode];
      const scale = el<Range>("studio-texture-scale");
      scale.value = s.textureScale;
      scale.hidden = s.textureMode === "distort"; // distort fits the box instead
      el("studio-texture-offsets").hidden = s.textureMode !== "tile"; // the others follow the stamp
      // Offsets go as far as the texture's own size either way (past it the
      // pattern only repeats): its turned width for x, height for y.
      if (texture) {
        const odd = s.textureTurns % 2 === 1;
        const spans: [string, number, number][] = [
          ["studio-texture-offset-x", odd ? texture.height : texture.width, s.textureOffsetX],
          ["studio-texture-offset-y", odd ? texture.width : texture.height, s.textureOffsetY],
        ];
        for (const [id, side, value] of spans) {
          const range = el<Range>(id);
          range.min = -side;
          range.max = side;
          // An offset set before a resize or turn may be past the texture's
          // size now: show what it amounts to (the pattern repeats every
          // `side`, so the remainder shifts it the same).
          range.value = value % side;
        }
      }
      el("studio-texture-turned").textContent =
        s.textureTurns === 0 ? "upright" : `turned ${s.textureTurns * 90}°`;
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
      const unused = library.tips.filter((t) => library.usersOf(t.id).length === 0).length;
      showUnusedSwitch("studio-tip-unused", "tips", unused);
      list.tiles = tipTiles(48, (id) => usage(pickOut.tips, library.usersOf(id).length > 0));
      list.active = tipId;
      if (tip) {
        if (document.activeElement !== tipName) tipName.value = tip.name;
        tipEditor.points = tip.points;
        tipEditor.shape = tipShape(tip.points);
        const users = library.usersOf(tip.id);
        el("studio-tip-delete").toggleAttribute("disabled", users.length > 0);
        el("studio-tip-locked").hidden = users.length === 0;

        showUsers(
          users,
          "no brush uses this tip yet: trying it on its own, at the pen's size.",
          "brushes that use this tip:",
        );
      }
    }

    if (tab === "textures") {
      const texture = library.texture(textureId);
      const list = el<Tiles>("studio-textures");
      const unused = library.textures.filter((t) => library.textureUsers(t.id).length === 0).length;
      showUnusedSwitch("studio-texture-unused", "textures", unused);
      list.tiles = textureTiles((id) =>
        usage(pickOut.textures, library.textureUsers(id).length > 0),
      );
      list.active = textureId;
      el("studio-texture-name").hidden = !texture;
      textureEditor.hidden = !texture;
      const users = texture ? library.textureUsers(texture.id) : [];
      el("studio-texture-delete").toggleAttribute("disabled", !texture || users.length > 0);
      el("studio-texture-locked").hidden = users.length === 0;
      if (texture) {
        if (document.activeElement !== textureName) textureName.value = texture.name;
        const shows = shownKey(texture);
        if (shows !== editorShows) {
          editorShows = shows;
          textureEditor.width = texture.width;
          textureEditor.height = texture.height;
          textureEditor.texels = decodeTexels(texture.texels);
        }
        showUsers(
          users,
          "no brush uses this texture yet: trying it on the pen's brush.",
          "brushes that use this texture:",
        );
      }
    }
    el("studio-tray").hidden =
      tab === "brushes" || (tab === "textures" && !library.texture(textureId));
  }

  /**
   * The pad's tray: the brushes using the open tip or texture, the
   * selected one (the pen's) lit, under `some` (or `none`, if none do).
   */
  function showUsers(users: readonly { id: string; name: string }[], none: string, some: string) {
    const padList = el<Tiles>("studio-pad-brushes");
    padList.tiles = users.map((x) => {
      const brush = library.resolve(x.id);
      return { id: x.id, label: x.name, image: brush ? pictures.sample(brush) : undefined };
    });
    padList.active = brushId;
    el("studio-tray").classList.toggle("empty", users.length === 0);
    el("studio-pad-note").textContent = users.length === 0 ? none : some;
  }

  return {
    open(id: string) {
      brushId = library.brush(id) ? id : (library.brushes[0]?.id ?? "");
      panel.open = true;
      document.body.classList.add("studio-open");
      tipEditor.resetHistory();
      textureEditor.resetHistory();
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
