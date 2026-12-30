// Where a dragged layer row lands (layer-drop.ts), on made-up lists: no
// page needed.
import { describe, expect, it } from "vitest";
import { carried, type DropRow, dropAt, moves, shownRows } from "./layer-drop";

// Top first, as the panel shows it:
//   1          a layer
//   [10]       a group, open
//     2
//     3
//   4
//   [20]       a group, folded (holds 5)
//     5
//   [30]       a group, open and empty
//   6
const rows: DropRow[] = [
  { id: 1 },
  { id: 10, group: true },
  { id: 2, parent: 10 },
  { id: 3, parent: 10 },
  { id: 4 },
  { id: 20, group: true, folded: true },
  { id: 5, parent: 20 },
  { id: 30, group: true },
  { id: 6 },
];

describe("layer drops", () => {
  it("hides a folded group's layers and carries a group's", () => {
    expect(shownRows(rows).map((r) => r.id)).toEqual([1, 10, 2, 3, 4, 20, 30, 6]);
    expect(carried(rows, 10)).toEqual([10, 2, 3]);
    expect(carried(rows, 4)).toEqual([4]);
  });

  it("puts a layer dropped among a group's layers in the group", () => {
    // Layer 1 into the gap above 3 (shown others: 10 2 3 4 20 30 6).
    expect(dropAt(rows, 1, 2)).toEqual({
      order: [10, 2, 1, 3, 4, 20, 5, 30, 6],
      parent: 10,
      to: 2,
    });
    // Just under the group's row: its top.
    expect(dropAt(rows, 1, 1)?.parent).toBe(10);
    // Into the empty open group, just under its row.
    expect(dropAt(rows, 4, 6)).toMatchObject({ parent: 30, to: 7 });
  });

  it("keeps a layer's group at the bottom of it, and leaves it elsewhere", () => {
    // Layer 2 at the bottom of its own group: stays in (shown others: 1 10 3 4…).
    expect(dropAt(rows, 2, 3)).toMatchObject({ order: [1, 10, 3, 2, 4, 20, 5, 30, 6], parent: 10 });
    // Layer 4 there, from outside: stays out (and so doesn't move).
    const drop = dropAt(rows, 4, 4);
    expect(drop).toMatchObject({ parent: null, to: 4 });
    expect(drop && moves(rows, 4, drop)).toBe(false);
    // Layer 2 above the top: out of its group.
    expect(dropAt(rows, 2, 0)).toMatchObject({
      order: [2, 1, 10, 3, 4, 20, 5, 30, 6],
      parent: null,
    });
  });

  it("drops past a folded group's hidden layers, never among them", () => {
    // Layer 4 just under the folded group 20: below its layer 5, outside.
    expect(dropAt(rows, 4, 5)?.order).toEqual([1, 10, 2, 3, 20, 5, 4, 30, 6]);
    expect(dropAt(rows, 4, 5)?.parent).toBe(null);
  });

  it("moves a group whole, and never into a group", () => {
    // Group 10 to the bottom (shown others: 1 4 20 30 6).
    expect(dropAt(rows, 10, 5)).toEqual({
      order: [1, 4, 20, 5, 30, 6, 10, 2, 3],
      parent: null,
      to: 6,
    });
    // Just under the empty open group 30: that would be in it.
    expect(dropAt(rows, 10, 4)).toBe(null);
    expect(dropAt(rows, 10, 9)).toBe(null); // past the end
  });
});
