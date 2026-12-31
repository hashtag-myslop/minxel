// The palette library's rules (palette-library.ts): what storage hands
// back, names, the strip pictures' layout, and the store itself.
import { describe, expect, it } from "vitest";
import {
  cleanName,
  cleanPalettes,
  fileSafe,
  MAX_NAME,
  nameFromFile,
  PaletteLibrary,
  type PaletteStorage,
  stripLayout,
} from "./palette-library";

/** A storage stand-in (tests run without a browser), optionally full. */
function memoryStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  let full = false;
  const storage: PaletteStorage = {
    getItem: (key) => items.get(key) ?? null,
    setItem: (key, value) => {
      if (full) throw new Error("quota exceeded");
      items.set(key, value);
    },
  };
  return { storage, items, fill: () => (full = true) };
}

const starter = { name: "starter", colors: [0xffffff, 0x000000] };

describe("cleanPalettes", () => {
  it("keeps usable palettes and drops the rest", () => {
    const stored = [
      { id: "p1", name: "ok", colors: [1, 2] },
      { id: "p1", name: "same id", colors: [3] }, // duplicate id: the first stays
      { id: "p2", name: "no colors", colors: [] },
      { id: "p3", name: "bad color", colors: [0x1000000] },
      { id: "p4", name: "too many", colors: Array(256).fill(0) },
      { name: "no id", colors: [1] },
      "not a palette",
      { id: "p5", name: 7, colors: [5] }, // a bad name: renamed, kept
    ];
    expect(cleanPalettes(stored)).toEqual([
      { id: "p1", name: "ok", colors: [1, 2] },
      { id: "p5", name: "palette", colors: [5] },
    ]);
    expect(cleanPalettes({ not: "a list" })).toEqual([]);
  });
});

describe("names", () => {
  it("are one trimmed line, never blank, not too long", () => {
    expect(cleanName("  sunset\nsky ")).toBe("sunset sky");
    expect(cleanName("   ")).toBe("palette");
    expect(cleanName("", "kept")).toBe("kept");
    expect([...cleanName("x".repeat(200))]).toHaveLength(MAX_NAME);
  });
  it("come from file names without their extension", () => {
    expect(nameFromFile("endesga-32.hex")).toBe("endesga-32");
    expect(nameFromFile("my.palette.gpl")).toBe("my.palette");
    expect(nameFromFile(".gpl")).toBe("palette");
  });
  it("become file names without characters file systems refuse", () => {
    expect(fileSafe("a/b: c?")).toBe("a-b- c-");
    expect(fileSafe("///")).toBe("-");
  });
});

describe("stripLayout", () => {
  it("is one row for small palettes, a few for big ones", () => {
    expect(stripLayout(8)).toEqual({ columns: 8, rows: 1 });
    expect(stripLayout(32)).toEqual({ columns: 32, rows: 1 });
    expect(stripLayout(33)).toEqual({ columns: 32, rows: 2 });
    expect(stripLayout(255)).toEqual({ columns: 32, rows: 8 });
  });
});

describe("PaletteLibrary", () => {
  /** The names, in order. */
  const names = (library: PaletteLibrary) => library.palettes.map((p) => p.name);

  it("starts with the starter palette, once", () => {
    const { storage } = memoryStorage();
    const library = PaletteLibrary.open(storage, starter);
    expect(library.palettes).toEqual([{ id: expect.any(String), ...starter }]);
    // Emptied, it stays empty: the starter isn't brought back.
    library.remove(library.palettes[0]?.id ?? "");
    expect(PaletteLibrary.open(storage, starter).palettes).toEqual([]);
  });

  it("adds (newest first), renames and removes, storing each change", () => {
    const { storage, items } = memoryStorage();
    const library = PaletteLibrary.open(storage, starter);
    const first = library.palettes[0]?.id ?? "";
    const added = library.add(" warm ", [0xff0000, 0xffaa00]);
    expect(added).toMatchObject({ name: "warm", colors: [0xff0000, 0xffaa00] });
    expect(added.id).not.toBe(first);
    library.rename(added.id, "warmer");
    library.rename(first, " "); // blank: kept as it was
    expect(JSON.parse(items.get("minxel-palettes") ?? "")).toMatchObject({ version: 1 });
    const reopened = PaletteLibrary.open(storage, starter);
    expect(names(reopened)).toEqual(["warmer", "starter"]);
    expect(reopened.problems).toEqual([]);
    // Ids are never reused.
    reopened.remove(added.id);
    expect(reopened.add("next", [1]).id).not.toBe(added.id);
    expect(() => reopened.add("none", [])).toThrow("1 to 255 colors");
  });

  it("backs up what it can't read, before writing over it", () => {
    for (const text of [
      "{not json",
      JSON.stringify({ palettes: [{ id: "p1", name: "unversioned", colors: [1] }] }),
      JSON.stringify({ version: 1, palettes: [{ id: "a", name: "ok", colors: [1] }, { id: "b" }] }),
    ]) {
      const { storage, items } = memoryStorage({ "minxel-palettes": text });
      const library = PaletteLibrary.open(storage, starter);
      expect(items.get("minxel-palettes-backup")).toBe(text);
      expect(library.problems[0]).toContain("minxel-palettes-backup");
      library.add("new", [2]); // (writes over the stored text: it's backed up)
    }
  });

  it("reads the first test builds' bare list", () => {
    const text = JSON.stringify([{ id: "p1", name: "early", colors: [1] }]);
    const library = PaletteLibrary.open(
      memoryStorage({ "minxel-palettes": text }).storage,
      starter,
    );
    expect(names(library)).toEqual(["early"]);
    expect(library.problems).toEqual([]);
  });

  it("never writes over a newer minxel's library", () => {
    const text = JSON.stringify({
      version: 2,
      palettes: [{ id: "a", name: "future", colors: [1] }],
    });
    const { storage, items } = memoryStorage({ "minxel-palettes": text });
    const library = PaletteLibrary.open(storage, starter);
    expect(names(library)).toEqual(["future"]); // shown as far as it can be read
    expect(() => library.add("mine", [2])).toThrow("newer minxel");
    expect(items.get("minxel-palettes")).toBe(text);
  });

  it("keeps memory and storage agreeing when storage is full", () => {
    const { storage, fill } = memoryStorage();
    const library = PaletteLibrary.open(storage, starter);
    fill();
    expect(() => library.add("big", [1, 2, 3])).toThrow("couldn't save the palette library");
    expect(library.palettes).toHaveLength(1);
  });
});
