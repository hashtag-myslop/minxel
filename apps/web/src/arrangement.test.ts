// Library arrangements (arrangement.ts): order, groups one level deep, and
// making a stored arrangement fit the items that really exist.
import { describe, expect, it } from "vitest";
import {
  type Arrangement,
  addGroup,
  flatten,
  type Group,
  insertAfter,
  move,
  present,
  reconcile,
  remove,
  ungroup,
  updateGroup,
} from "./arrangement";

const group = (id: string, items: string[], open = true): Group => ({
  id,
  name: id,
  open,
  items,
});

// a, [g: b c], d
const sample: Arrangement = ["a", group("g", ["b", "c"]), "d"];

describe("reconcile", () => {
  it("lays out a library from before groups in its own order", () => {
    expect(reconcile(undefined, ["a", "b", "c"])).toEqual(["a", "b", "c"]);
  });

  it("keeps groups, drops deleted items, adds new ones at the end", () => {
    const stored = ["a", group("g", ["b", "gone", "c"]), "gone2"];
    expect(reconcile(stored, ["a", "b", "c", "new"])).toEqual(["a", group("g", ["b", "c"]), "new"]);
  });

  it("places an item listed twice only once, and keeps empty groups", () => {
    const stored = ["a", group("g", ["a", "b"]), group("h", [])];
    expect(reconcile(stored, ["a", "b"])).toEqual(["a", group("g", ["b"]), group("h", [])]);
  });

  it("leaves out what isn't shaped like an entry, and repeated group ids", () => {
    const stored = [
      42,
      null,
      { id: "g", name: "g", open: "yes", items: [] }, // open isn't a boolean
      group("h", ["a"]),
      group("h", ["b"]), // a second group "h"
      group("b", []), // a group named like an item
      { id: "k", name: "k", open: true, items: ["c", 7] },
    ];
    expect(reconcile(stored, ["a", "b", "c"])).toEqual([group("h", ["a"]), group("k", ["c"]), "b"]);
  });

  it("starts over from something that isn't a list", () => {
    expect(reconcile({ not: "a list" }, ["a"])).toEqual(["a"]);
  });
});

describe("move", () => {
  it("reorders ungrouped items", () => {
    expect(move(sample, "d", { group: null, before: "a" })).toEqual([
      "d",
      "a",
      group("g", ["b", "c"]),
    ]);
    expect(move(sample, "a", { group: null, before: null })).toEqual([
      group("g", ["b", "c"]),
      "d",
      "a",
    ]);
  });

  it("moves items into, within and out of a group", () => {
    expect(move(sample, "a", { group: "g", before: "c" })).toEqual([
      group("g", ["b", "a", "c"]),
      "d",
    ]);
    expect(move(sample, "b", { group: "g", before: null })).toEqual([
      "a",
      group("g", ["c", "b"]),
      "d",
    ]);
    expect(move(sample, "c", { group: null, before: "g" })).toEqual([
      "a",
      "c",
      group("g", ["b"]),
      "d",
    ]);
  });

  it("moves a group whole, at the top level only", () => {
    expect(move(sample, "g", { group: null, before: null })).toEqual([
      "a",
      "d",
      group("g", ["b", "c"]),
    ]);
    const two = [...sample, group("h", ["e"])];
    // One level deep: a group never goes inside a group.
    expect(move(two, "h", { group: "g", before: null })).toBe(two);
  });

  it("changes nothing for unknown ids, or a place by itself", () => {
    expect(move(sample, "nope", { group: null, before: null })).toBe(sample);
    expect(move(sample, "a", { group: "nope", before: null })).toBe(sample);
    expect(move(sample, "a", { group: null, before: "a" })).toBe(sample);
    // Before the entry that already follows it: where it is.
    expect(move(sample, "a", { group: null, before: "g" })).toEqual(sample);
  });

  it("puts it at the end when `before` isn't in the target container", () => {
    expect(move(sample, "a", { group: "g", before: "d" })).toEqual([
      group("g", ["b", "c", "a"]),
      "d",
    ]);
  });

  it("never changes the arrangement it's given", () => {
    const copy = JSON.stringify(sample);
    move(sample, "b", { group: null, before: null });
    expect(JSON.stringify(sample)).toBe(copy);
  });
});

describe("adding and removing", () => {
  it("puts a copy just after its original, in the same group", () => {
    expect(insertAfter(sample, "b", "b2")).toEqual(["a", group("g", ["b", "b2", "c"]), "d"]);
    expect(insertAfter(sample, "a", "a2")).toEqual(["a", "a2", group("g", ["b", "c"]), "d"]);
    expect(insertAfter(sample, null, "n")).toEqual([...sample, "n"]);
    expect(insertAfter(sample, "unknown", "n")).toEqual([...sample, "n"]);
  });

  it("removes a deleted item, keeping its group", () => {
    const empty = remove(remove(sample, "b"), "c");
    expect(empty).toEqual(["a", group("g", []), "d"]);
    expect(flatten(empty)).toEqual(["a", "d"]);
  });

  it("adds groups first, renames and folds them", () => {
    const more = addGroup(sample, group("h", []));
    expect(more[0]).toEqual(group("h", []));
    expect(updateGroup(more, "g", { name: "inks", open: false })[2]).toEqual({
      ...group("g", ["b", "c"], false),
      name: "inks",
    });
  });

  it("deletes a group, keeping its items in its place", () => {
    expect(ungroup(sample, "g")).toEqual(["a", "b", "c", "d"]);
  });
});

describe("present", () => {
  it("turns items into tiles and groups into tile groups, leaving out unknowns", () => {
    const shown = present(sample, (id) =>
      id === "c" ? undefined : { id, label: id.toUpperCase() },
    );
    expect(shown).toEqual([
      { id: "a", label: "A" },
      { id: "g", label: "g", open: true, tiles: [{ id: "b", label: "B" }] },
      { id: "d", label: "D" },
    ]);
  });
});
