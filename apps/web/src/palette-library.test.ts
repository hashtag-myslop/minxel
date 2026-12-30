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
  stripLayout,
} from "./palette-library";

/** A Storage stand-in (tests run without a browser), optionally full. */
function memoryStorage(initial: Record<string, string> = {}) {
  const items = new Map(Object.entries(initial));
  let full = false;
  const storage = {
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => {
      if (full) throw new Error("quota exceeded");
      items.set(key, value);
    },
  } as unknown as Storage;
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
  it("starts with the starter palette, once", () => {
    const { storage } = memoryStorage();
    const library = PaletteLibrary.open(storage, starter);
    expect(library.palettes).toEqual([{ id: "p1", ...starter }]);
    // Emptied, it stays empty: the starter isn't brought back.
    library.remove("p1");
    expect(PaletteLibrary.open(storage, starter).palettes).toEqual([]);
  });

  it("adds (newest first), renames and removes, storing each change", () => {
    const { storage } = memoryStorage();
    const library = PaletteLibrary.open(storage, starter);
    const added = library.add(" warm ", [0xff0000, 0xffaa00]);
    expect(added).toEqual({ id: "p2", name: "warm", colors: [0xff0000, 0xffaa00] });
    library.rename("p2", "warmer");
    library.rename("p1", " "); // blank: kept as it was
    const reopened = PaletteLibrary.open(storage, starter);
    expect(reopened.palettes.map((p) => p.name)).toEqual(["warmer", "starter"]);
    reopened.remove("p2");
    // Ids are never reused while the list holds a higher one.
    expect(reopened.add("next", [1]).id).toBe("p2");
    expect(() => reopened.add("none", [])).toThrow("1 to 255 colors");
  });

  it("reads damaged storage as an empty library", () => {
    const { storage } = memoryStorage({ "minxel-palettes": "{not json" });
    expect(PaletteLibrary.open(storage, starter).palettes).toEqual([]);
  });

  it("keeps memory and storage agreeing when storage is full", () => {
    const { storage, fill } = memoryStorage();
    const library = PaletteLibrary.open(storage, starter);
    fill();
    expect(() => library.add("big", [1, 2, 3])).toThrow("couldn't save the palette library");
    expect(library.palettes).toHaveLength(1);
  });
});
