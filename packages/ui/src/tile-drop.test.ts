// Drop targets while dragging in <mx-tiles> (tile-drop.ts), on made-up
// boxes: no page needed.
import { describe, expect, it } from "vitest";
import { type Box, type DropScene, findDrop } from "./tile-drop";

/** A box 100 px wide (from x 0), from `top` to `bottom`. */
const row = (top: number, bottom: number): Box => ({ left: 0, top, right: 100, bottom });

// One tile per row, top to bottom:
//   a          0–30
//   [g]       34–64   header
//     b       68–98
//     c      102–132
//   d        136–166
//   [h]      170–200  header, folded (holds e)
const scene: DropScene = {
  tiles: [
    { id: "a", group: null, box: row(0, 30) },
    { id: "b", group: "g", box: row(68, 98) },
    { id: "c", group: "g", box: row(102, 132) },
    { id: "d", group: null, box: row(136, 166) },
  ],
  groups: [
    { id: "g", head: row(34, 64), whole: row(34, 132) },
    { id: "h", head: row(170, 200), whole: row(170, 200) },
  ],
  top: ["a", "g", "d", "h"],
  members: new Map([
    ["g", ["b", "c"]],
    ["h", ["e"]],
  ]),
  across: false,
  bottom: 200,
};

describe("findDrop: a tile", () => {
  it("goes before or after the nearest tile, by which half it's over", () => {
    expect(findDrop(scene, "b", false, 50, 140)?.place).toEqual({ group: null, before: "d" });
    expect(findDrop(scene, "b", false, 50, 160)).toEqual({
      place: { group: null, before: "h" }, // after d = before what follows it
      mark: { id: "d", side: "after" },
    });
  });

  it("goes beside a group's tiles, inside the group", () => {
    expect(findDrop(scene, "a", false, 50, 125)).toEqual({
      place: { group: "g", before: null }, // after c, the last
      mark: { id: "c", side: "after" },
    });
    expect(findDrop(scene, "a", false, 50, 70)?.place).toEqual({ group: "g", before: "b" });
  });

  it("goes into a group dropped on its header, before it on the header's top", () => {
    expect(findDrop(scene, "a", false, 50, 180)).toEqual({
      place: { group: "h", before: null },
      mark: { id: "h", side: "into" },
    });
    expect(findDrop(scene, "b", false, 50, 172)).toEqual({
      place: { group: null, before: "h" },
      mark: { id: "h", side: "before" },
    });
  });

  it("goes at the end, ungrouped, below everything", () => {
    expect(findDrop(scene, "b", false, 50, 230)).toEqual({
      place: { group: null, before: null },
      mark: { end: true },
    });
  });

  it("goes nowhere over its own place, or far from any tile", () => {
    expect(findDrop(scene, "d", false, 50, 150)).toBeNull();
    expect(findDrop(scene, "d", false, 300, 15)).toBeNull(); // 200 px to the right of a
  });

  it("goes at a group's end from a gap inside it, far from its tiles", () => {
    // Side by side, a group holding one tile: the empty cells beside it
    // are inside the group's box, but out of reach of the tile.
    const grid: DropScene = {
      tiles: [{ id: "b", group: "g", box: { left: 0, top: 34, right: 80, bottom: 114 } }],
      groups: [{ id: "g", head: row(0, 30), whole: { left: 0, top: 0, right: 300, bottom: 114 } }],
      top: ["g", "a"],
      members: new Map([["g", ["b"]]]),
      across: true,
      bottom: 200,
    };
    expect(findDrop(grid, "a", false, 250, 70)).toEqual({
      place: { group: "g", before: null },
      mark: { id: "g", side: "into" },
    });
  });

  it("goes into an open group with no tiles yet", () => {
    const empty: DropScene = {
      ...scene,
      groups: [{ id: "g", head: row(34, 64), whole: row(34, 100) }],
      tiles: scene.tiles.filter((t) => t.group === null),
    };
    expect(findDrop(empty, "a", false, 50, 90)?.place).toEqual({ group: "g", before: null });
  });

  it("goes by left and right when tiles sit side by side", () => {
    const grid: DropScene = {
      ...scene,
      across: true,
      tiles: [
        { id: "a", group: null, box: { left: 0, top: 0, right: 30, bottom: 30 } },
        { id: "d", group: null, box: { left: 34, top: 0, right: 64, bottom: 30 } },
      ],
      groups: [],
      top: ["a", "d"],
      bottom: 30,
    };
    expect(findDrop(grid, "a", true, 40, 25)?.place).toEqual({ group: null, before: "d" });
    expect(findDrop(grid, "a", false, 60, 5)?.mark).toEqual({ id: "d", side: "after" });
  });
});

describe("findDrop: a group", () => {
  it("goes before a group over its header, after it over its tiles", () => {
    expect(findDrop(scene, "h", true, 50, 40)?.place).toEqual({ group: null, before: "g" });
    expect(findDrop(scene, "h", true, 50, 110)).toEqual({
      place: { group: null, before: "d" },
      mark: { id: "g", side: "after" },
    });
  });

  it("goes beside ungrouped tiles, never into a group", () => {
    expect(findDrop(scene, "g", true, 50, 5)?.place).toEqual({ group: null, before: "a" });
    expect(findDrop(scene, "h", true, 50, 60)?.place.group).toBeNull();
  });

  it("goes nowhere over itself", () => {
    expect(findDrop(scene, "g", true, 50, 100)).toBeNull();
  });
});
