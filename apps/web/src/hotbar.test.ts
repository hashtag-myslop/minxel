// The hotbar's list rules (hotbar.ts): cleaning what localStorage hands
// back, and moving shortcuts.
import { describe, expect, it } from "vitest";
import {
  brushShortcut,
  cleanHotbar,
  DEFAULT_HOTBAR,
  HOTBAR_MAX,
  moveShortcut,
  shortcutBrush,
} from "./hotbar";

const known = new Set(["eyedropper", "eraser", "brush:pixel", "brush:round", "brush:star"]);

describe("cleanHotbar", () => {
  it("gives the default when nothing usable was stored", () => {
    expect(cleanHotbar(undefined, known)).toEqual(DEFAULT_HOTBAR);
    expect(cleanHotbar("eraser", known)).toEqual(DEFAULT_HOTBAR);
    expect(cleanHotbar({ length: 2 }, known)).toEqual(DEFAULT_HOTBAR);
  });

  it("keeps an emptied bar empty", () => {
    expect(cleanHotbar([], known)).toEqual([]);
  });

  it("drops unknown, repeated and non-string entries, keeping order", () => {
    expect(cleanHotbar(["brush:star", 7, "brush:gone", "eraser", "brush:star"], known)).toEqual([
      "brush:star",
      "eraser",
    ]);
  });

  it("holds at most HOTBAR_MAX", () => {
    const many = Array.from({ length: 20 }, (_, i) => `brush:${i}`);
    const all = new Set(many);
    expect(cleanHotbar(many, all)).toHaveLength(HOTBAR_MAX);
  });
});

describe("moveShortcut", () => {
  const bar = ["a", "b", "c", "d"];
  it("moves up and down", () => {
    expect(moveShortcut(bar, "c", 0)).toEqual(["c", "a", "b", "d"]);
    expect(moveShortcut(bar, "a", 3)).toEqual(["b", "c", "d", "a"]);
    expect(moveShortcut(bar, "b", 2)).toEqual(["a", "c", "b", "d"]);
  });
  it("clamps positions and ignores ids not on the bar", () => {
    expect(moveShortcut(bar, "a", 99)).toEqual(["b", "c", "d", "a"]);
    expect(moveShortcut(bar, "d", -5)).toEqual(["d", "a", "b", "c"]);
    expect(moveShortcut(bar, "z", 0)).toEqual(bar);
  });
});

describe("brush ids", () => {
  it("round-trip", () => {
    expect(shortcutBrush(brushShortcut("soft tri"))).toBe("soft tri");
    expect(shortcutBrush("eraser")).toBeNull();
  });
});
