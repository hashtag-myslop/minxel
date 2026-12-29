/**
 * The brush library: the user's brushes and the tips and textures they're
 * made from, kept in this browser (owner, 2026-12-26).
 *
 * A complete brush is **a tip** (the shape), **a texture** (or none:
 * "solid") and **settings** (the cage, size, spacing, pressure, pixel
 * perfect, how the texture is laid on). Tips and textures are libraries of
 * their own, so one can be edited once and shared by many brushes, and
 * reused for new ones.
 *
 * Brushes are app-level data, owned by the host (docs/brush-engine.md §9):
 * the engine only ever sees a resolved brush (`resolve`), the plain
 * description it paints with. Every change is checked by the engine first
 * (`core.brushProblem`), so the library never holds a brush that can't
 * paint; a refused change returns the engine's reason.
 *
 * Each of the three lists has an **arrangement** (arrangement.ts): its
 * order, and groups one level deep that the user sorts items into (owner,
 * 2026-12-27). The lists (`brushes`, `tips`, `textures`) are always kept in
 * their arrangement's reading order, so anything that lists them flat (the
 * hotbar's "add" list, say) follows the user's order too.
 *
 * Storage: brushes, tips and the arrangements are one JSON record in
 * localStorage (a few KB). Textures, being bitmaps, are kept apart
 * (`TextureStorage`: IndexedDB in the browser, texture-store.ts), one
 * record each, and loaded first (`BrushLibrary.open`), since checking a
 * brush needs its texture.
 */
import {
  type Brush,
  type BrushTexture,
  MAX_BRUSH_SIZE,
  type MinxelCore,
  type PressureCurve,
  type TextureMode,
  type TipPoint,
} from "@minxel/core";
import type { Arrangement, Place } from "./arrangement";
import * as arranging from "./arrangement";
import { DEFAULT_TEXTURE, FLAT_CURVE, SEED_BRUSHES, SEED_TEXTURES, SEED_TIPS } from "./brushes";

/** The library's three lists, each with its own arrangement. */
export type LibraryKind = "brushes" | "tips" | "textures";
const KINDS: readonly LibraryKind[] = ["brushes", "tips", "textures"];

export interface TipAsset {
  readonly id: string;
  readonly name: string;
  readonly points: readonly TipPoint[];
}

/**
 * A texture: a mask, one byte a texel (0 = no paint, 1 = paint), kept as
 * the base64 text brushes carry it in (`encodeTexels`), so resolving a
 * brush costs nothing. How it's laid on is each brush's choice
 * (`BrushSettings.textureMode`).
 */
export interface TextureAsset {
  readonly id: string;
  readonly name: string;
  readonly width: number;
  readonly height: number;
  readonly texels: string;
}

/** Where the library keeps its textures: IndexedDB, or a stand-in in tests. */
export interface TextureStorage {
  load(): Promise<TextureAsset[]>;
  put(texture: TextureAsset): Promise<void>;
  remove(id: string): Promise<void>;
}

/** How a brush behaves: everything but its tip and texture. */
export interface BrushSettings {
  /** Base size in document pixels (the side bar's size starts here). */
  readonly size: number;
  /** Stamp spacing, a fraction of the stamp's narrowest width. */
  readonly spacing: number;
  /** The cage: the tip's turn inside it (degrees) and its squash. */
  readonly innerRotation: number;
  readonly squashX: number;
  readonly squashY: number;
  /**
   * Pressure → size and → spacing multipliers, and whether each is on.
   * Off ignores the curve but keeps it (owner: switching pressure off is
   * a shortcut, and mustn't wipe the curve).
   */
  readonly pressureSize: PressureCurve;
  readonly pressureSizeOn: boolean;
  readonly pressureSpacing: PressureCurve;
  readonly pressureSpacingOn: boolean;
  /**
   * Rotation jitter (degrees either way) and scatter (a fraction of the
   * stamp's size): random turns and moves of each stamp (0 = none). With
   * pressure → each, and their switches, as above.
   */
  readonly rotationJitter: number;
  readonly scatter: number;
  readonly pressureJitter: PressureCurve;
  readonly pressureJitterOn: boolean;
  readonly pressureScatter: PressureCurve;
  readonly pressureScatterOn: boolean;
  readonly pixelPerfect: boolean;
  /**
   * How the brush lays its texture on (docs/brush-engine.md §6), and how
   * many pixels a texel covers in trim and tile modes. Kept while the
   * brush is solid, so picking a texture again finds them as they were.
   */
  readonly textureMode: TextureMode;
  readonly textureScale: number;
  /** Quarter turns clockwise (0 to 3), in every mode. */
  readonly textureTurns: number;
  /** Tile mode's shift right and down, in whole texels of the (turned) texture. */
  readonly textureOffsetX: number;
  readonly textureOffsetY: number;
}

export interface BrushAsset {
  readonly id: string;
  readonly name: string;
  /** The id of its tip in the tip library. */
  readonly tip: string;
  /** The id of its texture; null = solid (no texture). */
  readonly texture: string | null;
  readonly settings: BrushSettings;
}

/** What a change to the library asks for. */
export interface BrushChange {
  readonly name?: string;
  readonly tip?: string;
  /** A texture id, or null for solid. */
  readonly texture?: string | null;
  readonly settings?: Partial<BrushSettings>;
}

/** What a change to a texture asks for. Width and height go with texels. */
export interface TextureChange {
  readonly name?: string;
  readonly pixels?: { readonly width: number; readonly height: number; readonly texels: string };
}

/** Where the library keeps itself: localStorage, or a stand-in in tests. */
export interface BrushStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const STORAGE_KEY = "minxel-brush-library";
/** Where a stored library that couldn't be read whole is copied, untouched. */
const BACKUP_KEY = "minxel-brush-library-backup";
/**
 * The engine's limit on a tip's box, in pixels: size × the most pressure
 * → size can multiply it × the larger squash (crates/minxel-core
 * brush/mod.rs, MAX_TIP_BOX_PX).
 */
const MAX_TIP_BOX = 2048;
/** The stored record's layout version; bump when it changes incompatibly. */
const RECORD_VERSION = 1;

/** A new id: short and random (not a secret, just unlikely to repeat). */
const newId = (prefix: string) => `${prefix}-${Math.random().toString(36).slice(2, 10)}`;

export class BrushLibrary {
  readonly #core: MinxelCore;
  readonly #storage: BrushStorage | null;
  readonly #textureStorage: TextureStorage | null;
  #tips: TipAsset[];
  #brushes: BrushAsset[];
  #textures: TextureAsset[];
  /** Each list's order and groups; the lists above follow it (`#sort`). */
  #arrangements: Record<LibraryKind, Arrangement> = { brushes: [], tips: [], textures: [] };
  /**
   * Texture records to write at the next save (null: delete it). Textures
   * are stored one record each, so only the ones that changed are written.
   */
  #textureWrites = new Map<string, TextureAsset | null>();
  /**
   * On a visit where the textures couldn't be loaded (IndexedDB
   * unavailable), their order and arrangement as the record had them, to
   * be written back unchanged. This visit's own texture list is empty, so
   * saving *it* would ungroup every texture for good, though the textures
   * themselves are safe in IndexedDB. Null when the textures loaded.
   */
  readonly #texturesKept: { order: readonly string[]; arrangement: unknown } | null;
  /**
   * Whether this library has been given the starter textures (saved in the
   * record). A library from before textures existed gets them once; after
   * that, textures the user deleted stay deleted.
   */
  #texturesSeeded = false;
  #listeners = new Set<() => void>();
  /**
   * Told when something goes wrong after loading (a texture not saved),
   * and with null when it's put right (a later save went through).
   */
  #problemListeners = new Set<(problem: string | null) => void>();
  /** Whether a texture write has failed and not yet been made good. */
  #writeFailed = false;
  #saveTimer: ReturnType<typeof setTimeout> | undefined;
  /**
   * Whether there are changes not yet written. Only those are saved by
   * `flush`: a tab that changed nothing mustn't write its (maybe stale)
   * copy over what another tab saved since.
   */
  #dirty = false;
  /** What went wrong loading the stored library, for the page to show (if anything). */
  readonly loadProblems: readonly string[];
  #version = 0;

  /**
   * Load the library: textures from `textureStorage` first (they're needed
   * to check brushes), then the rest (see the constructor).
   */
  static async open(
    core: MinxelCore,
    storage: BrushStorage | null,
    textureStorage: TextureStorage,
  ): Promise<BrushLibrary> {
    try {
      const stored = await textureStorage.load();
      return new BrushLibrary(core, storage, { stored, storage: textureStorage });
    } catch {
      // IndexedDB unavailable (some private modes): no textures this visit.
      return new BrushLibrary(core, storage, {
        stored: null,
        storage: null,
        problem: "textures couldn't be loaded: brushes with textures paint solid for now",
      });
    }
  }

  /**
   * Load the library from `storage` (null: start fresh and keep nothing,
   * e.g. tests) and `textures`, as `open` read them (`stored` null: they
   * couldn't be read, so none are given or written this visit; the default
   * is none stored and none kept, for tests). Anything stored that the
   * engine wouldn't accept is left out (and listed in `loadProblems`); an
   * empty or missing library starts from the seed set. If anything was left
   * out, the stored record is first copied untouched to a backup key, since
   * the next save replaces it.
   *
   * A brush whose texture is missing keeps it (by id) and paints solid
   * until it's back: dropping the reference would lose it for good the
   * next time the library saves.
   */
  constructor(
    core: MinxelCore,
    storage: BrushStorage | null,
    textures: {
      stored: readonly TextureAsset[] | null;
      storage: TextureStorage | null;
      problem?: string;
    } = { stored: [], storage: null },
  ) {
    this.#core = core;
    this.#storage = storage;
    this.#textureStorage = textures.storage;
    const problems: string[] = textures.problem ? [textures.problem] : [];
    this.#textures = [];
    for (const stored of textures.stored ?? []) {
      if (!isTexture(stored)) continue;
      const problem = this.#textureProblem(stored);
      if (problem) problems.push(`left out texture “${stored.name}”: ${problem}`);
      else this.#textures.push(stored);
    }
    const loaded = this.#load();
    // Backing up the record is for problems *in the record*: textures live
    // elsewhere (a copy of the record wouldn't keep them), and a record
    // backed up on every visit (say, IndexedDB off in private browsing)
    // would overwrite a backup that mattered.
    const recordDamaged = loaded.problems.length > 0;
    loaded.problems.unshift(...problems);
    this.#tips = loaded.tips;
    this.#brushes = loaded.brushes;
    this.#texturesSeeded = loaded.texturesSeeded;
    this.#texturesKept =
      textures.stored === null
        ? { order: loaded.textureOrder, arrangement: loaded.arrangements.textures }
        : null;
    // IndexedDB hands textures back in id order; the record keeps the
    // library's own order (ones it doesn't know go last, as they came).
    const rank = (id: string) => {
      const at = loaded.textureOrder.indexOf(id);
      return at === -1 ? loaded.textureOrder.length : at;
    };
    this.#textures.sort((a, b) => rank(a.id) - rank(b.id));
    if (recordDamaged && loaded.text) {
      try {
        storage?.setItem(BACKUP_KEY, loaded.text);
        loaded.problems.push(`the stored library was kept as it was, under “${BACKUP_KEY}”`);
      } catch {
        // Storage full: nothing more to be done about it here.
      }
    }
    if (this.#brushes.length === 0) {
      this.#tips = [...SEED_TIPS];
      this.#brushes = [...SEED_BRUSHES];
    }
    // The starter textures, once (with the starter brushes that use them,
    // for a library from before textures). Not while textures can't be
    // stored: they'd be marked as given, then never saved.
    if (!this.#texturesSeeded && textures.stored !== null) {
      for (const t of SEED_TEXTURES) {
        if (this.texture(t.id)) continue;
        this.#textures.push(t);
        this.#textureWrites.set(t.id, t);
      }
      for (const b of SEED_BRUSHES) {
        // Only with their tip still there (the user may have deleted it).
        if (b.texture !== null && !this.brush(b.id) && this.tip(b.tip)) this.#brushes.push(b);
      }
      this.#texturesSeeded = true;
    }
    // Each list's arrangement, as stored, fitted to what's really there (a
    // library from before groups lays out flat, in its stored order; items
    // added above, like the starter textures, go at the end).
    for (const kind of KINDS) {
      const ids = this.#list(kind).map((x) => x.id);
      this.#arrangements[kind] = arranging.reconcile(loaded.arrangements[kind], ids);
      this.#sort(kind);
    }
    // Brushes whose texture is missing paint solid until it's back: say so,
    // when the textures did load (otherwise that's already been said).
    if (textures.stored !== null) {
      for (const b of this.#brushes) {
        if (b.texture !== null && !this.texture(b.texture)) {
          loaded.problems.push(`brush “${b.name}” paints solid: its texture is missing`);
        }
      }
    }
    this.loadProblems = loaded.problems;
  }

  // ----- reading --------------------------------------------------------------

  /** Changes whenever anything in the library does. */
  get version(): number {
    return this.#version;
  }

  get brushes(): readonly BrushAsset[] {
    return this.#brushes;
  }

  get tips(): readonly TipAsset[] {
    return this.#tips;
  }

  get textures(): readonly TextureAsset[] {
    return this.#textures;
  }

  texture(id: string | null): TextureAsset | undefined {
    return id === null ? undefined : this.#textures.find((t) => t.id === id);
  }

  /** The brushes using texture `id`. */
  textureUsers(textureId: string): BrushAsset[] {
    return this.#brushes.filter((b) => b.texture === textureId);
  }

  brush(id: string): BrushAsset | undefined {
    return this.#brushes.find((b) => b.id === id);
  }

  tip(id: string): TipAsset | undefined {
    return this.#tips.find((t) => t.id === id);
  }

  /** The brushes using tip `id`. */
  usersOf(tipId: string): BrushAsset[] {
    return this.#brushes.filter((b) => b.tip === tipId);
  }

  /**
   * The engine description of brush `id` (what a stroke paints with). A
   * missing texture paints solid (see the constructor).
   */
  resolve(id: string): Brush | null {
    const b = this.brush(id);
    return b ? this.#resolve(b, this.tip(b.tip)?.points ?? []) : null;
  }

  /** Brush `b` for the engine, with `tip`, and `texture` (default: its own). */
  #resolve(
    b: BrushAsset,
    tip: readonly TipPoint[],
    texture: TextureAsset | undefined = this.texture(b.texture),
  ): Brush {
    const s = b.settings;
    return {
      tip,
      size: s.size,
      spacing: s.spacing,
      innerRotation: s.innerRotation,
      squashX: s.squashX,
      squashY: s.squashY,
      pixelPerfect: s.pixelPerfect,
      // Left out when off: the engine reads a missing curve as "none".
      ...(s.pressureSizeOn ? { pressureSize: s.pressureSize } : {}),
      ...(s.pressureSpacingOn ? { pressureSpacing: s.pressureSpacing } : {}),
      // Left out at 0 (none), as the engine reads a missing one; likewise
      // their curves when off, or when there's nothing for them to scale.
      ...(s.rotationJitter > 0 ? { rotationJitter: s.rotationJitter } : {}),
      ...(s.scatter > 0 ? { scatter: s.scatter } : {}),
      ...(s.rotationJitter > 0 && s.pressureJitterOn ? { pressureJitter: s.pressureJitter } : {}),
      ...(s.scatter > 0 && s.pressureScatterOn ? { pressureScatter: s.pressureScatter } : {}),
      ...(texture ? { texture: laidOn(texture, s) } : {}),
    };
  }

  /**
   * The biggest size brush `id` can paint at: the engine refuses sizes past
   * MAX_BRUSH_SIZE and a tip box past MAX_TIP_BOX pixels, which pressure →
   * size and squash enlarge. The library checks each brush at its own
   * size; a pen size from the side bar must stay within this too.
   */
  sizeLimit(id: string): number {
    const s = this.brush(id)?.settings;
    if (!s) return MAX_BRUSH_SIZE;
    const pressure = s.pressureSizeOn ? Math.max(s.pressureSize.atZero, s.pressureSize.atFull) : 1;
    const growth = pressure * Math.max(s.squashX, s.squashY);
    const box = growth > 0 ? Math.floor(MAX_TIP_BOX / growth) : MAX_TIP_BOX;
    return Math.min(MAX_BRUSH_SIZE, box);
  }

  /** Call `listener` after every change. Returns a function that stops it. */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** How list `kind` is laid out: its order and groups (arrangement.ts). */
  arrangement(kind: LibraryKind): Arrangement {
    return this.#arrangements[kind];
  }

  /** List `kind`'s items (one of the three lists above). */
  #list(kind: LibraryKind): readonly { readonly id: string }[] {
    return kind === "brushes" ? this.#brushes : kind === "tips" ? this.#tips : this.#textures;
  }

  // ----- arranging ------------------------------------------------------------
  // Order and groups. None of these change what an item is, so none needs
  // the engine's approval; they're saved like any other change.

  /**
   * Move entry `id` of list `kind` (an item, or a whole group) to `place`
   * (arrangement.ts `move`: a group never goes inside a group).
   */
  moveEntry(kind: LibraryKind, id: string, place: Place) {
    this.#arrange(kind, arranging.move(this.#arrangements[kind], id, place));
  }

  /** A new, empty, open group at the top of list `kind`. Returns its id. */
  addGroup(kind: LibraryKind, name = "new group"): string {
    const group = { id: newId("g"), name, open: true, items: [] };
    this.#arrange(kind, arranging.addGroup(this.#arrangements[kind], group));
    return group.id;
  }

  /** Rename group `id` (a blank name keeps the old one, as for items). */
  renameGroup(kind: LibraryKind, id: string, name: string) {
    const trimmed = name.trim();
    if (!trimmed) return;
    this.#arrange(kind, arranging.updateGroup(this.#arrangements[kind], id, { name: trimmed }));
  }

  /** Fold group `id` shut (open false) or open it. Saved, so it stays so. */
  setGroupOpen(kind: LibraryKind, id: string, open: boolean) {
    this.#arrange(kind, arranging.updateGroup(this.#arrangements[kind], id, { open }));
  }

  /** Delete group `id`. Its items stay, ungrouped, where the group was. */
  deleteGroup(kind: LibraryKind, id: string) {
    this.#arrange(kind, arranging.ungroup(this.#arrangements[kind], id));
  }

  /** Make `next` list `kind`'s arrangement (if it's any different), reordering the list. */
  #arrange(kind: LibraryKind, next: Arrangement) {
    if (same(next, this.#arrangements[kind])) return; // a move that went nowhere
    this.#arrangements[kind] = next;
    this.#sort(kind);
    this.#changed();
  }

  /**
   * Put list `kind` in its arrangement's reading order. (`reconcile` and
   * the arranging functions place every item, so none is left unranked.)
   */
  #sort(kind: LibraryKind) {
    const rank = new Map(arranging.flatten(this.#arrangements[kind]).map((id, at) => [id, at]));
    const byRank = (a: { id: string }, b: { id: string }) =>
      (rank.get(a.id) ?? rank.size) - (rank.get(b.id) ?? rank.size);
    if (kind === "brushes") this.#brushes = [...this.#brushes].sort(byRank);
    else if (kind === "tips") this.#tips = [...this.#tips].sort(byRank);
    else this.#textures = [...this.#textures].sort(byRank);
  }

  // ----- brushes --------------------------------------------------------------

  /**
   * Change brush `id`. Returns why the engine refuses the result (and
   * changes nothing), or null when done.
   */
  updateBrush(id: string, change: BrushChange): string | null {
    const old = this.brush(id);
    if (!old) return `no brush ${id}`;
    const next: BrushAsset = {
      ...old,
      name: change.name?.trim() || old.name,
      tip: change.tip ?? old.tip,
      texture: change.texture === undefined ? old.texture : change.texture,
      settings: { ...old.settings, ...change.settings },
    };
    const tip = this.tip(next.tip);
    if (!tip) return `no tip ${next.tip}`;
    if (change.texture && !this.texture(change.texture)) return `no texture ${change.texture}`;
    const problem = this.#core.brushProblem(this.#resolve(next, tip.points));
    if (problem) return problem;
    if (same(old, next)) return null; // e.g. a blank name, or a slider let go where it was
    this.#brushes = this.#brushes.map((b) => (b.id === id ? next : b));
    this.#changed();
    return null;
  }

  /**
   * A new brush: a copy of `fromId` (named "… copy"), placed just after it,
   * in its group if it's in one. Returns its id.
   */
  duplicateBrush(fromId: string): string | null {
    const from = this.brush(fromId);
    if (!from) return null;
    const copy: BrushAsset = { ...from, id: newId("b"), name: `${from.name} copy` };
    this.#brushes = [...this.#brushes, copy];
    this.#place("brushes", fromId, copy.id);
    return copy.id;
  }

  /** Remove brush `id`. The last brush stays: something must paint. */
  deleteBrush(id: string): boolean {
    if (this.#brushes.length <= 1 || !this.brush(id)) return false;
    this.#brushes = this.#brushes.filter((b) => b.id !== id);
    this.#unplace("brushes", id);
    return true;
  }

  // ----- tips -------------------------------------------------------------------

  /**
   * Change tip `id`. Every brush using it changes too, so each is checked;
   * returns the engine's reason if any would be refused (nothing changes),
   * or null when done.
   */
  updateTip(id: string, change: { name?: string; points?: readonly TipPoint[] }): string | null {
    const old = this.tip(id);
    if (!old) return `no tip ${id}`;
    const next: TipAsset = {
      ...old,
      name: change.name?.trim() || old.name,
      points: change.points ?? old.points,
    };
    const problem = this.#tipProblem(next.points);
    if (problem) return problem;
    for (const b of this.usersOf(id)) {
      const problem = this.#core.brushProblem(this.#resolve(b, next.points));
      if (problem) return `${b.name}: ${problem}`;
    }
    if (same(old, next)) return null;
    this.#tips = this.#tips.map((t) => (t.id === id ? next : t));
    this.#changed();
    return null;
  }

  /**
   * A new tip with `points` (copied), named `name`, placed just after tip
   * `after` (a copy beside its original, in its group), or at the end.
   * Returns its id, or null if the engine refuses the shape.
   */
  addTip(name: string, points: readonly TipPoint[], after: string | null = null): string | null {
    if (this.#tipProblem(points)) return null;
    const tip: TipAsset = { id: newId("t"), name, points: points.map((p) => ({ ...p })) };
    this.#tips = [...this.#tips, tip];
    this.#place("tips", after, tip.id);
    return tip.id;
  }

  /**
   * Remove tip `id`, unless brushes use it: returns those brushes (and
   * changes nothing), or an empty list when it's gone.
   */
  deleteTip(id: string): BrushAsset[] {
    const users = this.usersOf(id);
    if (users.length === 0 && this.tip(id)) {
      this.#tips = this.#tips.filter((t) => t.id !== id);
      this.#unplace("tips", id);
    }
    return users;
  }

  // ----- textures -------------------------------------------------------------

  /**
   * Change texture `id`: its name, or its pixels (any size the engine
   * takes). Every brush using it changes too, so each is checked; returns
   * the engine's reason if any would be refused (nothing changes), or null
   * when done.
   */
  updateTexture(id: string, change: TextureChange): string | null {
    const old = this.texture(id);
    if (!old) return `no texture ${id}`;
    // Only the pixels from the change (never an id or name riding along).
    const pixels = change.pixels;
    const next: TextureAsset = {
      ...old,
      ...(pixels ? { width: pixels.width, height: pixels.height, texels: pixels.texels } : {}),
      name: change.name?.trim() || old.name,
    };
    const problem = this.#textureProblem(next);
    if (problem) return problem;
    for (const b of this.textureUsers(id)) {
      const problem = this.#core.brushProblem(
        this.#resolve(b, this.tip(b.tip)?.points ?? [], next),
      );
      if (problem) return `${b.name}: ${problem}`;
    }
    if (same(old, next)) return null;
    this.#textures = this.#textures.map((t) => (t.id === id ? next : t));
    this.#textureWrites.set(id, next);
    this.#changed();
    return null;
  }

  /**
   * A new texture named `name` with `pixels` (width, height, base64
   * texels), placed just after texture `after` (as `addTip`), or at the
   * end. Returns its id, or null if the engine refuses it.
   */
  addTexture(
    name: string,
    pixels: TextureChange["pixels"] & object,
    after: string | null = null,
  ): string | null {
    // Only the pixels: a whole texture passed in (to copy it) mustn't bring
    // its id along, or the "copy" would be the original under a new name.
    const { width, height, texels } = pixels;
    const texture: TextureAsset = { id: newId("x"), name, width, height, texels };
    if (this.#textureProblem(texture)) return null;
    this.#textures = [...this.#textures, texture];
    this.#textureWrites.set(texture.id, texture);
    this.#place("textures", after, texture.id);
    return texture.id;
  }

  /**
   * Remove texture `id`, unless brushes use it: returns those brushes (and
   * changes nothing), or an empty list when it's gone.
   */
  deleteTexture(id: string): BrushAsset[] {
    const users = this.textureUsers(id);
    if (users.length === 0 && this.texture(id)) {
      this.#textures = this.#textures.filter((t) => t.id !== id);
      this.#textureWrites.set(id, null);
      this.#unplace("textures", id);
    }
    return users;
  }

  /** Place new item `id` of list `kind` just after `after` (see `insertAfter`); a change. */
  #place(kind: LibraryKind, after: string | null, id: string) {
    this.#arrangements[kind] = arranging.insertAfter(this.#arrangements[kind], after, id);
    this.#sort(kind);
    this.#changed();
  }

  /** Take deleted item `id` out of list `kind`'s arrangement; a change. */
  #unplace(kind: LibraryKind, id: string) {
    this.#arrangements[kind] = arranging.remove(this.#arrangements[kind], id);
    this.#changed();
  }

  // ----- storage ----------------------------------------------------------------

  /**
   * Why the engine refuses tip `points` on its own (any brush using it is
   * checked too, at its size), or null. Size 1: no size limit can bite.
   */
  #tipProblem(points: readonly TipPoint[]): string | null {
    return this.#core.brushProblem({ tip: points, size: 1 });
  }

  /** Why the engine refuses texture `t` on its own, or null (on a 1-pixel dot). */
  #textureProblem(t: TextureAsset): string | null {
    return this.#core.brushProblem({
      tip: [{ x: 0, y: 0 }],
      size: 1,
      texture: { width: t.width, height: t.height, texels: t.texels },
    });
  }

  #changed() {
    this.#version++;
    this.#dirty = true;
    // Saving waits for a pause: a slider drag changes the library many
    // times a second, and only where it ends matters.
    clearTimeout(this.#saveTimer);
    this.#saveTimer = setTimeout(() => this.save(), 400);
    for (const listener of this.#listeners) listener();
  }

  /**
   * Call `listener` with a problem that comes up after loading (to show),
   * and with null once it's put right (to stop showing it).
   */
  onProblem(listener: (problem: string | null) => void) {
    this.#problemListeners.add(listener);
  }

  /** Write any unsaved changes now (leaving the page, closing the studio). */
  flush() {
    if (this.#dirty) this.save();
  }

  /**
   * Write the library to storage now (also called after each pause): the
   * record, and the textures that changed (in the background: IndexedDB is
   * asynchronous). A texture that fails to write is tried again at the
   * next save, and the page is told (`onProblem`): until it's written, a
   * new visit would find its brushes painting solid.
   */
  save() {
    clearTimeout(this.#saveTimer);
    this.#dirty = false;
    const writes = [...this.#textureWrites];
    this.#textureWrites.clear();
    const done: Promise<boolean>[] = [];
    for (const [id, texture] of writes) {
      const write = texture ? this.#textureStorage?.put(texture) : this.#textureStorage?.remove(id);
      if (!write) continue;
      done.push(
        write.then(
          () => true,
          () => {
            // Again next time, as the texture is *then* (not this snapshot:
            // a later save may already have sent a newer one, or its
            // removal), unless a write of it is queued already.
            if (!this.#textureWrites.has(id)) this.#textureWrites.set(id, this.texture(id) ?? null);
            this.#dirty = true;
            return false;
          },
        ),
      );
    }
    // Say when writes fail, and when they go through again after that.
    if (done.length > 0) {
      void Promise.all(done).then((results) => {
        const failed = results.includes(false);
        if (!failed && !this.#writeFailed) return; // all well, as before
        this.#writeFailed = failed;
        const problem = failed
          ? "textures couldn't be saved (storage full?): trying again on the next change"
          : null;
        for (const listener of this.#problemListeners) listener(problem);
      });
    }
    if (!this.#storage) return;
    const record = {
      version: RECORD_VERSION,
      tips: this.#tips,
      brushes: this.#brushes,
      texturesSeeded: this.#texturesSeeded,
      // The textures themselves are in IndexedDB; only their order is here.
      // (The arrangement has it too, and wins on loading: this is for
      // builds from before arrangements, which read only this.) Both are
      // kept as they were if the textures didn't load (`#texturesKept`).
      textureOrder: this.#texturesKept?.order ?? this.#textures.map((t) => t.id),
      arrangements: this.#texturesKept
        ? { ...this.#arrangements, textures: this.#texturesKept.arrangement }
        : this.#arrangements,
    };
    try {
      this.#storage.setItem(STORAGE_KEY, JSON.stringify(record));
    } catch {
      // Storage full or unavailable (private browsing): the library still
      // works for this visit.
    }
  }

  /** The stored library, keeping only what's well-formed and paintable. */
  #load(): {
    tips: TipAsset[];
    brushes: BrushAsset[];
    problems: string[];
    text: string | null;
    texturesSeeded: boolean;
    textureOrder: string[];
    /** As stored, unchecked (the constructor fits them to what loaded). */
    arrangements: Partial<Record<LibraryKind, unknown>>;
  } {
    const problems: string[] = [];
    let text: string | null = null;
    let record: unknown;
    try {
      text = this.#storage?.getItem(STORAGE_KEY) ?? null;
    } catch {
      // Storage unavailable (private browsing): start fresh.
    }
    const empty = {
      tips: [],
      brushes: [],
      problems,
      text,
      texturesSeeded: false,
      textureOrder: [],
      arrangements: {},
    };
    if (!text) return empty;
    try {
      record = JSON.parse(text);
    } catch {
      problems.push("the stored brush library was damaged; starting over");
      return empty;
    }
    if (!isRecord(record) || record.version !== RECORD_VERSION) {
      problems.push("the stored brush library is from another version; starting over");
      return empty;
    }
    const tips: TipAsset[] = [];
    for (const stored of Array.isArray(record.tips) ? record.tips : []) {
      if (!isTip(stored)) continue;
      const problem = this.#tipProblem(stored.points);
      if (problem) problems.push(`left out tip “${stored.name}”: ${problem}`);
      else tips.push(stored);
    }
    const brushes: BrushAsset[] = [];
    for (const stored of Array.isArray(record.brushes) ? record.brushes : []) {
      const b = asBrush(stored);
      if (!b) continue;
      const tip = tips.find((t) => t.id === b.tip);
      const problem = tip
        ? this.#core.brushProblem(this.#resolve(b, tip.points))
        : "its tip is missing";
      if (problem) problems.push(`left out brush “${b.name}”: ${problem}`);
      else brushes.push(b);
    }
    const order = Array.isArray(record.textureOrder) ? record.textureOrder : [];
    return {
      tips,
      brushes,
      problems,
      text,
      texturesSeeded: record.texturesSeeded === true,
      textureOrder: order.filter((id): id is string => typeof id === "string"),
      arrangements: isRecord(record.arrangements) ? record.arrangements : {},
    };
  }
}

/** Whether two library entries hold the same values (plain data, so JSON tells). */
const same = (a: object, b: object) => JSON.stringify(a) === JSON.stringify(b);

/** Texture `t` laid on as settings `s` say: the engine's brush texture. */
export function laidOn(t: TextureAsset, s: BrushSettings): BrushTexture {
  return {
    width: t.width,
    height: t.height,
    texels: t.texels,
    mode: s.textureMode,
    scale: s.textureScale,
    turns: s.textureTurns,
    offsetX: s.textureOffsetX,
    offsetY: s.textureOffsetY,
  };
}

// ----- shape checks for stored data ----------------------------------------------
// localStorage can hold anything (an older version, a hand edit); these only
// check the shape, and the engine then checks the values.

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * An old pressure → density curve (2 = stamps twice as close) as the
 * pressure → spacing curve it became (2 = twice as far apart): spacing is
 * 1 / density. One over a curve isn't a curve of the same kind, so the
 * new one matches the old at three pressures: light, full (its two ends)
 * and half (by choosing its gamma). Keeping the old gamma instead could be
 * far off in between (twice as sparse at half pressure, for the stipple
 * starter brush). Density 0 (or near it) meant as far apart as the engine
 * went; spacing stops at 10×, the engine's limit.
 */
export function spacingFromDensity(c: PressureCurve): PressureCurve {
  const flip = (density: number) => Math.min(10, 1 / Math.max(density, 0.1));
  const gamma = c.gamma ?? 1;
  const [light, full] = [flip(c.atZero), flip(c.atFull)];
  // The old spacing at half pressure.
  const half = flip(c.atZero + (c.atFull - c.atZero) * 0.5 ** gamma);
  // The new curve at half pressure is light + (full − light) · ½^g; solved
  // for g so it lands on `half`. (A flat curve has no gamma to find; the
  // range is the studio's slider, inside the engine's.)
  const fitted =
    Math.abs(full - light) < 1e-9
      ? gamma
      : Math.min(5, Math.max(0.2, Math.log2((light - full) / (light - half))));
  return { atZero: light, atFull: full, gamma: fitted };
}

function isCurve(v: unknown): v is PressureCurve {
  return isRecord(v) && isNumber(v.atZero) && isNumber(v.atFull);
}

function isTexture(v: unknown): v is TextureAsset {
  return (
    isRecord(v) &&
    typeof v.id === "string" &&
    typeof v.name === "string" &&
    isNumber(v.width) &&
    isNumber(v.height) &&
    typeof v.texels === "string"
  );
}

function isTip(v: unknown): v is TipAsset {
  return (
    isRecord(v) &&
    typeof v.id === "string" &&
    typeof v.name === "string" &&
    Array.isArray(v.points) &&
    v.points.every((p) => isRecord(p) && isNumber(p.x) && isNumber(p.y))
  );
}

/**
 * A stored brush in today's shape, or null if it isn't one. Brushes saved
 * before the pressure switches existed had a curve or null instead: null
 * becomes a flat curve, switched off. (That shape only existed during this
 * feature's first test round, but it's in the owner's test devices'
 * storage, so it's read rather than dropped.) Brushes saved before
 * textures get the default texture settings. Brushes saved before
 * 2026-12-28 have a pressure → *density* curve, which becomes pressure →
 * spacing (`spacingFromDensity`), and no jitter or scatter (none).
 */
function asBrush(v: unknown): BrushAsset | null {
  if (!isRecord(v) || !isRecord(v.settings)) return null;
  const s = v.settings;
  const ok =
    typeof v.id === "string" &&
    typeof v.name === "string" &&
    typeof v.tip === "string" &&
    (v.texture === null || typeof v.texture === "string") &&
    ["size", "spacing", "innerRotation", "squashX", "squashY"].every((k) => isNumber(s[k])) &&
    (s.pressureSize === null || isCurve(s.pressureSize)) &&
    (s.pressureSpacing === undefined
      ? s.pressureDensity === null || isCurve(s.pressureDensity)
      : isCurve(s.pressureSpacing)) &&
    typeof s.pixelPerfect === "boolean";
  if (!ok) return null;
  // Today's spacing curve, or the old density one turned into it.
  const spacing = isCurve(s.pressureSpacing)
    ? { curve: s.pressureSpacing, on: s.pressureSpacingOn }
    : {
        curve: isCurve(s.pressureDensity) ? spacingFromDensity(s.pressureDensity) : null,
        on: s.pressureDensityOn,
      };
  const curve = (c: unknown) => (isCurve(c) ? c : FLAT_CURVE);
  const on = (flag: unknown, c: unknown) => (typeof flag === "boolean" ? flag : c !== null);
  // The old density keys are left behind, so they aren't saved back.
  const { pressureDensity: _curve, pressureDensityOn: _on, ...kept } = s;
  return {
    ...(v as unknown as BrushAsset),
    settings: {
      ...(kept as unknown as BrushSettings),
      pressureSize: curve(s.pressureSize),
      pressureSizeOn: on(s.pressureSizeOn, s.pressureSize),
      pressureSpacing: curve(spacing.curve),
      pressureSpacingOn: on(spacing.on, spacing.curve),
      rotationJitter: isNumber(s.rotationJitter) ? s.rotationJitter : 0,
      scatter: isNumber(s.scatter) ? s.scatter : 0,
      pressureJitter: curve(s.pressureJitter),
      pressureJitterOn: s.pressureJitterOn === true,
      pressureScatter: curve(s.pressureScatter),
      pressureScatterOn: s.pressureScatterOn === true,
      textureMode: isMode(s.textureMode) ? s.textureMode : DEFAULT_TEXTURE.textureMode,
      textureScale: isNumber(s.textureScale) ? s.textureScale : DEFAULT_TEXTURE.textureScale,
      textureTurns: isNumber(s.textureTurns) ? s.textureTurns : DEFAULT_TEXTURE.textureTurns,
      textureOffsetX: isNumber(s.textureOffsetX)
        ? s.textureOffsetX
        : DEFAULT_TEXTURE.textureOffsetX,
      textureOffsetY: isNumber(s.textureOffsetY)
        ? s.textureOffsetY
        : DEFAULT_TEXTURE.textureOffsetY,
    },
  };
}

const isMode = (v: unknown): v is TextureMode => v === "distort" || v === "trim" || v === "tile";
