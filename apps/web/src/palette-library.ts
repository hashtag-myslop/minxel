/**
 * The palette library (owner, 2026-12-30): named palettes kept in this
 * browser, to start new drawings from, and to bring in and send out as
 * files (`.hex`, `.gpl`, `.pal`, `.png`: the engine reads and writes them,
 * minxel-core's palette_file.rs).
 *
 * Two parts, like new-drawing.ts:
 * - **`PaletteLibrary`**, the store: a list of `{ id, name, colors }` in
 *   localStorage (a palette is at most 255 numbers: a few KB at most),
 *   versioned, with a backup of anything it couldn't read whole, as the
 *   brush library's. The rules for what storage hands back
 *   (`cleanPalettes`) are plain functions, tested in
 *   palette-library.test.ts.
 * - **`PaletteLibraryPanel`**, the "palette library" panel: the palettes
 *   as tiles (a strip of each one's colors, and its name), and for the
 *   selected one its name to edit, export, and delete. Import and "save
 *   this palette" are in its title bar.
 *
 * Whatever opens the panel says what it's for (`open(opener)`, a
 * `LibraryOpener`): which palette "save" keeps, and what can be done with
 * the selected palette there. So the panel knows nothing of its openers:
 * - the palette panel: "save" keeps the drawing's palette, and "swap into
 *   this drawing" starts a palette swap (palette-swap.ts);
 * - a new drawing's palette: "save" keeps the one being edited there, and
 *   "use for the new drawing" hands the selected palette's colors to it.
 */
import { MAX_PALETTE_FILE_BYTES, type MinxelCore, type PaletteFormat } from "@minxel/core";
import type { IconName, Menu, Panel, Tile, Tiles } from "@minxel/ui";
import { cleanColors, MAX_COLORS } from "./palette-rules";

/** The longest palette name kept (longer ones are cut). */
export const MAX_NAME = 80;

/** A palette in the library. */
export interface SavedPalette {
  readonly id: string;
  readonly name: string;
  /** `0xRRGGBB`, in order: 1 to `MAX_COLORS` of them. */
  readonly colors: readonly number[];
}

/** What a palette is shown as (and named, if given none). */
const UNNAMED = "palette";

/**
 * A name as kept: one line, trimmed, at most `MAX_NAME` characters; blank
 * (or not a string) gives `fallback`.
 */
export function cleanName(name: unknown, fallback = UNNAMED): string {
  if (typeof name !== "string") return fallback;
  // Line breaks and other control characters become spaces (`\p{Cc}`).
  const line = name.replace(/\p{Cc}/gu, " ").trim();
  return line === "" ? fallback : [...line].slice(0, MAX_NAME).join("");
}

/**
 * Make a stored library safe to use: `stored` comes from localStorage (an
 * older version, a hand edit), so palettes without usable colors or ids
 * are dropped (a duplicate id keeps its first), and names are cleaned.
 * Anything that isn't a list is an empty library.
 */
export function cleanPalettes(stored: unknown): SavedPalette[] {
  if (!Array.isArray(stored)) return [];
  const seen = new Set<string>();
  const palettes: SavedPalette[] = [];
  for (const entry of stored) {
    if (typeof entry !== "object" || entry === null) continue;
    const { id, name, colors } = entry as Record<string, unknown>;
    const clean = cleanColors(colors);
    if (typeof id !== "string" || id === "" || seen.has(id) || !clean) continue;
    seen.add(id);
    palettes.push({ id, name: cleanName(name), colors: clean });
  }
  return palettes;
}

/** A palette's name as a file's: without characters file systems refuse. */
export function fileSafe(name: string): string {
  return name.replace(/[\\/:*?"<>|]+/g, "-").trim() || "palette";
}

/** A file's name as a palette's: without its extension ("sunset.gpl" → "sunset"). */
export function nameFromFile(fileName: string): string {
  return cleanName(fileName.replace(/\.[^.]*$/, ""));
}

/**
 * How a strip picture of `count` colors is laid out: square cells, at
 * most `STRIP_COLUMNS` to a row, so a small palette is one row and a big
 * one a few, rather than a line too thin to see.
 */
export function stripLayout(count: number): { columns: number; rows: number } {
  const columns = Math.max(1, Math.min(count, STRIP_COLUMNS));
  return { columns, rows: Math.max(1, Math.ceil(count / STRIP_COLUMNS)) };
}
const STRIP_COLUMNS = 32;

/** Where the library keeps itself: localStorage, or a stand-in in tests. */
export interface PaletteStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const STORAGE_KEY = "minxel-palettes";
/** Where a stored library that couldn't be read whole is copied, untouched. */
const BACKUP_KEY = "minxel-palettes-backup";
/** The stored record's layout version (`{ version, palettes }`); bump it
 *  when the layout changes incompatibly. */
const RECORD_VERSION = 1;

/** A new id: short and random, as the brush library's (not a secret, just
 *  unlikely to repeat; and never one in `taken`). */
function newId(taken: readonly SavedPalette[]): string {
  for (;;) {
    const id = `p-${Math.random().toString(36).slice(2, 10)}`;
    if (!taken.some((p) => p.id === id)) return id;
  }
}

/**
 * The library: palettes, newest first, kept in `storage` after every
 * change. A browser that's never had one starts with `starter` (the
 * starting palette), so the library isn't empty the first time.
 *
 * What it couldn't read (damaged storage, palettes it had to drop) is
 * copied untouched to a backup key before anything is written over it,
 * and said in `problems`. A library saved by a newer minxel (a higher
 * record version) is shown as far as it can be read, but never written
 * over: changes are refused, so this older version can't lose what it
 * doesn't understand.
 *
 * Changes can throw if storage is full (the host shows the message); the
 * list in memory is then put back as it was, so the two agree.
 */
export class PaletteLibrary {
  readonly #storage: PaletteStorage;
  #palettes: SavedPalette[];
  /** Why changes are refused (a newer minxel's library), or null. */
  readonly #readOnly: string | null;
  /** What went wrong reading it, for the app to show. */
  readonly problems: readonly string[];

  private constructor(
    storage: PaletteStorage,
    palettes: SavedPalette[],
    readOnly: string | null = null,
    problems: string[] = [],
  ) {
    this.#storage = storage;
    this.#palettes = palettes;
    this.#readOnly = readOnly;
    this.problems = problems;
  }

  /** The library kept in `storage` (see the class docs). */
  static open(storage: PaletteStorage, starter: Omit<SavedPalette, "id">): PaletteLibrary {
    const text = storage.getItem(STORAGE_KEY);
    if (text === null) {
      // Never had one (an empty list stored means one was emptied: kept).
      return new PaletteLibrary(storage, [{ ...starter, id: newId([]) }]);
    }
    let record: unknown;
    try {
      record = JSON.parse(text);
    } catch {
      record = null; // not JSON: damaged (below)
    }
    // A bare list: this branch's first test builds stored that, before
    // the record had a version. The same palettes: read it as version 1.
    if (Array.isArray(record)) record = { version: 1, palettes: record };
    const { version, palettes: stored } =
      typeof record === "object" && record !== null ? (record as Record<string, unknown>) : {};
    const known = typeof version === "number" && Array.isArray(stored);
    const palettes = known ? cleanPalettes(stored) : [];
    const problems: string[] = [];
    if (!known || palettes.length < (stored as unknown[]).length) {
      // Damaged, or with palettes that couldn't be used: keep the text as
      // it was before anything is written over it.
      try {
        storage.setItem(BACKUP_KEY, text);
        problems.push(
          `some saved palettes couldn't be read; the library was kept as it was, under “${BACKUP_KEY}”`,
        );
      } catch {
        problems.push("some saved palettes couldn't be read");
      }
    }
    const readOnly =
      known && (version as number) > RECORD_VERSION
        ? "the palette library was saved by a newer minxel: it can't be changed here"
        : null;
    if (readOnly) problems.push(readOnly);
    return new PaletteLibrary(storage, palettes, readOnly, problems);
  }

  /** The palettes, newest first. */
  get palettes(): readonly SavedPalette[] {
    return this.#palettes;
  }

  get(id: string): SavedPalette | undefined {
    return this.#palettes.find((p) => p.id === id);
  }

  /** Keep a palette (first in the list), and return it. */
  add(name: string, colors: readonly number[]): SavedPalette {
    const clean = cleanColors(colors);
    if (!clean) throw new Error(`a palette has 1 to ${MAX_COLORS} colors`);
    const palette = { id: newId(this.#palettes), name: cleanName(name), colors: clean };
    this.#change([palette, ...this.#palettes]);
    return palette;
  }

  /** Rename palette `id` (a blank name leaves it as it was). */
  rename(id: string, name: string): void {
    this.#change(
      this.#palettes.map((p) => (p.id === id ? { ...p, name: cleanName(name, p.name) } : p)),
    );
  }

  remove(id: string): void {
    this.#change(this.#palettes.filter((p) => p.id !== id));
  }

  /** Swap in `palettes` and store them; if storing fails (or the library
   *  is a newer minxel's), put the old list back and throw. */
  #change(palettes: SavedPalette[]): void {
    if (this.#readOnly) throw new Error(this.#readOnly);
    const before = this.#palettes;
    this.#palettes = palettes;
    try {
      this.#storage.setItem(STORAGE_KEY, JSON.stringify({ version: RECORD_VERSION, palettes }));
    } catch (error) {
      this.#palettes = before;
      throw new Error(`couldn't save the palette library (${String(error)})`);
    }
  }
}

// ----- the panel ---------------------------------------------------------------------

/** What opened the panel, and what it's for there (see the module docs). */
export interface LibraryOpener {
  /** Which opener this is (`closeFor` compares it). */
  readonly id: string;
  /** The save button's label ("save this drawing's palette"…). */
  readonly saveLabel: string;
  /** The palette "save" keeps: the one in front of the user. */
  current(): { name: string; colors: readonly number[] };
  /** What can be done with the selected palette, first in its menu. */
  readonly actions: readonly LibraryAction[];
}

/** Something to do with a library palette (`LibraryOpener.actions`). The
 *  panel closes once it's run. */
export interface LibraryAction {
  /** Unique among the opener's actions, and not "export" (the panel's own). */
  readonly id: string;
  readonly label: string;
  readonly icon: IconName;
  run(palette: SavedPalette): void;
}

/** The page's elements the panel uses (index.html, `#palettes-panel`). */
export interface PaletteLibraryElements {
  panel: Panel;
  list: Tiles;
  importButton: HTMLElement;
  save: HTMLElement;
  remove: HTMLElement;
  /** The selected palette's name and actions (hidden with none selected). */
  selected: HTMLElement;
  name: HTMLInputElement;
  menu: Menu;
  /** A file picker of its own (not the drawings' import). */
  fileInput: HTMLInputElement;
}

/** What the panel needs from the app. */
export interface PaletteLibrarySetup {
  library: PaletteLibrary;
  core: MinxelCore;
  /** Save bytes as a file (main.ts's `download`). */
  download(bytes: Uint8Array<ArrayBuffer>, name: string, type: string): void;
  /** Show what went wrong (as the drawings' import does: it stays). */
  report(message: string): void;
}

/** The strip pictures' frame: the theme's slate (`--mx-slate`, theme.ts). */
const FRAME = "#464656";

/** The export formats, as the menu's choices: label → format. */
const EXPORTS: Record<string, PaletteFormat> = { ".hex": "hex", ".gpl": "gpl", ".png": "png" };

/**
 * The "palette library" panel (see the module docs). `open(opener)` shows
 * it; the app's panel group closes it like the others.
 */
export class PaletteLibraryPanel {
  readonly #el: PaletteLibraryElements;
  readonly #setup: PaletteLibrarySetup;
  #opener: LibraryOpener | null = null;
  /** The selected palette's id ("" for none). */
  #selected = "";
  /** The palette whose name the name field holds: the selected one, but
   *  for a moment longer while it's being typed in (a tap on another tile
   *  may not take the focus away first, on iPads). */
  #naming = "";
  /** Strip pictures already drawn, by colors (a library redraw draws only
   *  new ones). */
  readonly #pictures = new Map<string, string>();

  constructor(elements: PaletteLibraryElements, setup: PaletteLibrarySetup) {
    this.#el = elements;
    this.#setup = setup;
    const { library } = setup;

    elements.list.addEventListener("tile-select", (e) => {
      // A name being typed goes to the palette it was typed for (blurring
      // fires its `change` now, before the selection moves).
      if (document.activeElement === elements.name) elements.name.blur();
      this.#selected = (e as CustomEvent<{ id: string }>).detail.id;
      this.#show();
    });
    elements.save.addEventListener("click", () => {
      if (!this.#opener) return;
      const { name, colors } = this.#opener.current();
      this.#try(() => {
        this.#selected = library.add(name, colors).id;
      });
    });
    elements.name.addEventListener("change", () => {
      this.#try(() => library.rename(this.#naming, elements.name.value));
      // Back to the name as kept (a blank one keeps the old, spaces go),
      // for the selected palette: even while the field has the focus.
      elements.name.value = library.get(this.#selected)?.name ?? "";
      this.#naming = this.#selected;
    });
    elements.remove.addEventListener("click", async () => {
      const palette = library.get(this.#selected);
      if (!palette) return;
      if (!(await elements.panel.ask(`delete “${palette.name}”?`, "delete"))) return;
      this.#try(() => {
        library.remove(palette.id);
        this.#selected = library.palettes[0]?.id ?? "";
      });
    });
    elements.menu.addEventListener("choose", (e) => {
      const { id, choice } = (e as CustomEvent<{ id: string; choice?: string }>).detail;
      const palette = library.get(this.#selected);
      if (!palette) return;
      const action = this.#opener?.actions.find((a) => a.id === id);
      if (action) {
        elements.panel.open = false;
        action.run(palette);
      } else if (id === "export") {
        const format = EXPORTS[choice ?? ".hex"] ?? "hex";
        this.#try(() => {
          const bytes = setup.core.writePalette(palette.colors, format, palette.name);
          // Text formats as plain bytes: browsers then keep the name as
          // given (as text, some add ".txt").
          const type = format === "png" ? "image/png" : "application/octet-stream";
          setup.download(new Uint8Array(bytes), `${fileSafe(palette.name)}.${format}`, type);
        });
      }
    });

    // Import: no `accept` filter, as for drawings (iOS greys out types it
    // doesn't know, like .gpl); the engine reads the contents.
    elements.importButton.addEventListener("click", () => elements.fileInput.click());
    elements.fileInput.addEventListener("change", async () => {
      const file = elements.fileInput.files?.[0];
      elements.fileInput.value = ""; // so choosing the same file again still fires
      if (!file) return;
      // Too big to be a palette: refused before it's read, as reading it
      // would copy it all into the engine's memory, which never shrinks.
      if (file.size > MAX_PALETTE_FILE_BYTES) {
        const kb = (bytes: number) => Math.round(bytes / 1024);
        setup.report(
          `${file.name}: can't read palette: too big for a palette (${kb(file.size)} KB; at most ${kb(MAX_PALETTE_FILE_BYTES)} KB)`,
        );
        return;
      }
      try {
        const read = setup.core.readPalette(new Uint8Array(await file.arrayBuffer()));
        this.#try(() => {
          this.#selected = library.add(read.name ?? nameFromFile(file.name), read.colors).id;
        });
      } catch (error) {
        // (The engine's message names the problem: "can't read palette: …".)
        setup.report(`${file.name}: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
  }

  /** Close the panel if `opener` (an id) opened it (its opener closed). */
  closeFor(opener: string): void {
    if (this.#opener?.id === opener) this.#el.panel.open = false;
  }

  /** Show the panel, for what `opener` wants it for. */
  open(opener: LibraryOpener): void {
    this.#opener = opener;
    const { library } = this.#setup;
    if (!library.get(this.#selected)) this.#selected = library.palettes[0]?.id ?? "";
    this.#el.save.setAttribute("label", opener.saveLabel);
    this.#show();
    this.#el.panel.open = true;
  }

  /** Run a library change; show its error, if any. Redraws either way. */
  #try(change: () => void): void {
    try {
      change();
    } catch (error) {
      this.#setup.report(error instanceof Error ? error.message : String(error));
    }
    this.#show();
  }

  /** Bring the elements up to date with the library. */
  #show(): void {
    const el = this.#el;
    const { palettes } = this.#setup.library;
    el.list.tiles = palettes.map(
      (p): Tile => ({
        id: p.id,
        label: `${p.name} · ${p.colors.length}`,
        image: this.#picture(p.colors),
      }),
    );
    el.list.active = this.#selected;
    const palette = this.#setup.library.get(this.#selected);
    el.selected.hidden = !palette;
    el.remove.toggleAttribute("disabled", !palette);
    // Not while it's being typed in (a redraw would undo the typing).
    if (el.name !== document.activeElement) {
      el.name.value = palette?.name ?? "";
      this.#naming = this.#selected;
    }
    el.menu.items = [
      ...(this.#opener?.actions ?? []).map(({ id, label, icon }) => ({ id, label, icon })),
      { id: "export", label: "export", icon: "download" as const, choices: Object.keys(EXPORTS) },
    ];
  }

  /**
   * A strip of `colors` (`stripLayout`), as an image URL, drawn once. Each
   * color a `CELL`-pixel square, inside a 1-pixel frame in the interface's
   * slate, so white and pale colors still show on a white tile. (The tile
   * scales the picture, pixelated: the frame stays about as thin as a
   * hairline.)
   */
  #picture(colors: readonly number[]): string {
    const key = colors.join(",");
    let url = this.#pictures.get(key);
    if (url === undefined) {
      const CELL = 10;
      const { columns, rows } = stripLayout(colors.length);
      const canvas = document.createElement("canvas");
      canvas.width = columns * CELL + 2;
      canvas.height = rows * CELL + 2;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        // The frame: slate behind everything, the cells inset 1 pixel.
        // (A last row that's short leaves slate where colors stop.)
        ctx.fillStyle = FRAME;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        for (const [i, color] of colors.entries()) {
          ctx.fillStyle = `#${color.toString(16).padStart(6, "0")}`;
          ctx.fillRect(1 + (i % columns) * CELL, 1 + Math.floor(i / columns) * CELL, CELL, CELL);
        }
      }
      url = canvas.toDataURL();
      this.#pictures.set(key, url);
    }
    return url;
  }
}
