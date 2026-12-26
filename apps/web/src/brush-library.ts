/**
 * The brush library: the user's brushes and the tips they're made from,
 * kept in this browser (owner, 2026-12-26).
 *
 * A complete brush is **a tip** (the shape), **a texture** (none yet:
 * "solid"; textures come in a later branch) and **settings** (the cage,
 * size, spacing, pressure, pixel perfect). Tips (and later textures) are
 * libraries of their own, so one can be edited once and shared by many
 * brushes, and reused for new ones.
 *
 * Brushes are app-level data, owned by the host (docs/brush-engine.md §9):
 * the engine only ever sees a resolved brush (`resolve`), the plain
 * description it paints with. Every change is checked by the engine first
 * (`core.brushProblem`), so the library never holds a brush that can't
 * paint; a refused change returns the engine's reason.
 *
 * Storage: one JSON record in localStorage (a few KB). Textures, being
 * bitmaps, will need IndexedDB; that move happens with them.
 */
import type { Brush, MinxelCore, PressureCurve, TipPoint } from "@minxel/core";
import { SEED_BRUSHES, SEED_TIPS } from "./brushes";

export interface TipAsset {
  readonly id: string;
  readonly name: string;
  readonly points: readonly TipPoint[];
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
  /** Pressure → size and → density multipliers; null = pressure ignored. */
  readonly pressureSize: PressureCurve | null;
  readonly pressureDensity: PressureCurve | null;
  readonly pixelPerfect: boolean;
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
  readonly settings?: Partial<BrushSettings>;
}

/** Where the library keeps itself: localStorage, or a stand-in in tests. */
export interface Storage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const STORAGE_KEY = "minxel-brush-library";
/** The stored record's layout version; bump when it changes incompatibly. */
const RECORD_VERSION = 1;

/** A new id: short and random (not a secret, just unlikely to repeat). */
const newId = (prefix: string) => `${prefix}-${Math.random().toString(36).slice(2, 10)}`;

export class BrushLibrary {
  readonly #core: MinxelCore;
  readonly #storage: Storage | null;
  #tips: TipAsset[];
  #brushes: BrushAsset[];
  #listeners = new Set<() => void>();
  #saveTimer: ReturnType<typeof setTimeout> | undefined;
  /** What went wrong loading the stored library, for the page to show (if anything). */
  readonly loadProblems: readonly string[];

  /** Changes whenever anything in the library does. */
  version = 0;

  /**
   * Load the library from `storage` (null: start fresh and keep nothing,
   * e.g. tests). Anything stored that the engine wouldn't accept is left
   * out (and listed in `loadProblems`); an empty or missing library starts
   * from the seed set.
   */
  constructor(core: MinxelCore, storage: Storage | null) {
    this.#core = core;
    this.#storage = storage;
    const loaded = this.#load();
    this.#tips = loaded.tips;
    this.#brushes = loaded.brushes;
    this.loadProblems = loaded.problems;
    if (this.#brushes.length === 0) {
      this.#tips = [...SEED_TIPS];
      this.#brushes = [...SEED_BRUSHES];
    }
  }

  // ----- reading --------------------------------------------------------------

  get brushes(): readonly BrushAsset[] {
    return this.#brushes;
  }

  get tips(): readonly TipAsset[] {
    return this.#tips;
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

  /** The engine description of brush `id` (what a stroke paints with). */
  resolve(id: string): Brush | null {
    const b = this.brush(id);
    return b ? this.#resolve(b, this.tip(b.tip)?.points ?? []) : null;
  }

  #resolve(b: BrushAsset, tip: readonly TipPoint[]): Brush {
    const s = b.settings;
    return {
      tip,
      size: s.size,
      spacing: s.spacing,
      innerRotation: s.innerRotation,
      squashX: s.squashX,
      squashY: s.squashY,
      pixelPerfect: s.pixelPerfect,
      // Omitted rather than null: the engine reads a missing curve as "none".
      ...(s.pressureSize ? { pressureSize: s.pressureSize } : {}),
      ...(s.pressureDensity ? { pressureDensity: s.pressureDensity } : {}),
    };
  }

  /** Call `listener` after every change. Returns a function that stops it. */
  onChange(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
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
      settings: { ...old.settings, ...change.settings },
    };
    const tip = this.tip(next.tip);
    if (!tip) return `no tip ${next.tip}`;
    const problem = this.#core.brushProblem(this.#resolve(next, tip.points));
    if (problem) return problem;
    this.#brushes = this.#brushes.map((b) => (b.id === id ? next : b));
    this.#changed();
    return null;
  }

  /** A new brush: a copy of `fromId` (named "… copy"), placed after it. Returns its id. */
  duplicateBrush(fromId: string): string | null {
    const from = this.brush(fromId);
    if (!from) return null;
    const copy: BrushAsset = { ...from, id: newId("b"), name: `${from.name} copy` };
    const at = this.#brushes.indexOf(from) + 1;
    this.#brushes = [...this.#brushes.slice(0, at), copy, ...this.#brushes.slice(at)];
    this.#changed();
    return copy.id;
  }

  /** Remove brush `id`. The last brush stays: something must paint. */
  deleteBrush(id: string): boolean {
    if (this.#brushes.length <= 1 || !this.brush(id)) return false;
    this.#brushes = this.#brushes.filter((b) => b.id !== id);
    this.#changed();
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
    for (const b of this.usersOf(id)) {
      const problem = this.#core.brushProblem(this.#resolve(b, next.points));
      if (problem) return `${b.name}: ${problem}`;
    }
    this.#tips = this.#tips.map((t) => (t.id === id ? next : t));
    this.#changed();
    return null;
  }

  /** A new tip with `points` (copied), named `name`. Returns its id. */
  addTip(name: string, points: readonly TipPoint[]): string {
    const tip: TipAsset = { id: newId("t"), name, points: points.map((p) => ({ ...p })) };
    this.#tips = [...this.#tips, tip];
    this.#changed();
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
      this.#changed();
    }
    return users;
  }

  // ----- storage ----------------------------------------------------------------

  #changed() {
    this.version++;
    // Saving waits for a pause: a slider drag changes the library many
    // times a second, and only where it ends matters.
    clearTimeout(this.#saveTimer);
    this.#saveTimer = setTimeout(() => this.save(), 400);
    for (const listener of this.#listeners) listener();
  }

  /** Write the library to storage now (also called after each pause). */
  save() {
    clearTimeout(this.#saveTimer);
    if (!this.#storage) return;
    const record = { version: RECORD_VERSION, tips: this.#tips, brushes: this.#brushes };
    try {
      this.#storage.setItem(STORAGE_KEY, JSON.stringify(record));
    } catch {
      // Storage full or unavailable (private browsing): the library still
      // works for this visit.
    }
  }

  /** The stored library, keeping only what's well-formed and paintable. */
  #load(): { tips: TipAsset[]; brushes: BrushAsset[]; problems: string[] } {
    const problems: string[] = [];
    const empty = { tips: [], brushes: [], problems };
    let record: unknown;
    try {
      const text = this.#storage?.getItem(STORAGE_KEY);
      if (!text) return empty;
      record = JSON.parse(text);
    } catch {
      problems.push("the stored brush library was damaged; starting over");
      return empty;
    }
    if (!isRecord(record) || record.version !== RECORD_VERSION) {
      problems.push("the stored brush library is from another version; starting over");
      return empty;
    }
    const tips = (Array.isArray(record.tips) ? record.tips : []).filter(isTip);
    const brushes: BrushAsset[] = [];
    for (const b of Array.isArray(record.brushes) ? record.brushes : []) {
      if (!isBrush(b)) continue;
      const tip = tips.find((t) => t.id === b.tip);
      const problem = tip
        ? this.#core.brushProblem(this.#resolve(b, tip.points))
        : "its tip is missing";
      if (problem) problems.push(`left out brush “${b.name}”: ${problem}`);
      else brushes.push(b);
    }
    return { tips, brushes, problems };
  }
}

// ----- shape checks for stored data ----------------------------------------------
// localStorage can hold anything (an older version, a hand edit); these only
// check the shape, and the engine then checks the values.

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

const isNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

function isCurve(v: unknown): v is PressureCurve | null {
  return v === null || (isRecord(v) && isNumber(v.atZero) && isNumber(v.atFull));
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

function isBrush(v: unknown): v is BrushAsset {
  if (!isRecord(v) || !isRecord(v.settings)) return false;
  const s = v.settings;
  return (
    typeof v.id === "string" &&
    typeof v.name === "string" &&
    typeof v.tip === "string" &&
    (v.texture === null || typeof v.texture === "string") &&
    ["size", "spacing", "innerRotation", "squashX", "squashY"].every((k) => isNumber(s[k])) &&
    isCurve(s.pressureSize) &&
    isCurve(s.pressureDensity) &&
    typeof s.pixelPerfect === "boolean"
  );
}
