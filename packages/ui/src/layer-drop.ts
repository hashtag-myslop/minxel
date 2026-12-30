/**
 * Where a dragged layer row lands in the layer list, groups and all: pure
 * functions, so `<mx-layers>` only has to measure rows and show the result
 * (and so the rules can be tested without a browser).
 *
 * The list is **top first**, as the panel shows it. A layer group (owner,
 * 2026-12-29) is a row whose layers are the rows just below it that name it
 * as their `parent`; one level deep. A folded group's layers aren't shown.
 * Dragging a group carries its layers with it.
 *
 * Gaps between the rows decide the group a dropped layer ends up in:
 *
 * - above a layer in a group: in that group (between its layers, or at its
 *   top, just under its row);
 * - just under an open group with no layers: in it (the way into an empty
 *   group);
 * - at the bottom of a group (under its last layer, above whatever comes
 *   next): ambiguous, so the layer stays as it was: in, if it came from
 *   that group, out otherwise;
 * - anywhere else: in no group.
 *
 * A group can only land where that says "no group" (groups don't go in
 * groups); the other gaps aren't places for it.
 */

/** A row as the drop rules see it (`LayerRow` fits). */
export interface DropRow {
  readonly id: number;
  /** A layer group. */
  readonly group?: boolean;
  /** The group it's in (left out or null: none). */
  readonly parent?: number | null;
  /** A group shown folded shut: its layers aren't shown. */
  readonly folded?: boolean;
}

/** A drop's result: the new order (ids, top first), and the group. */
export interface Drop {
  readonly order: number[];
  /** The dropped row's group (null: none). Always null for a group. */
  readonly parent: number | null;
  /**
   * The dropped row's place in `order` (for a group, its own row's, its
   * layers just below).
   */
  readonly to: number;
}

/** The rows shown: all but the layers of folded groups. */
export function shownRows<T extends DropRow>(rows: readonly T[]): T[] {
  const folded = new Set(rows.filter((r) => r.group && r.folded).map((r) => r.id));
  return rows.filter((r) => r.parent == null || !folded.has(r.parent));
}

/** The rows a drag of `id` carries, top first: a group and its layers, or the row alone. */
export function carried(rows: readonly DropRow[], id: number): number[] {
  const row = rows.find((r) => r.id === id);
  if (!row?.group) return [id];
  return [id, ...rows.filter((r) => r.parent === id).map((r) => r.id)];
}

/**
 * Where row `id` lands if dropped into the `slot`-th gap among the shown
 * rows it doesn't carry (0: above them all; their count: below them all).
 * Null where it can't go (a group into a group), or for an unknown row.
 */
export function dropAt(rows: readonly DropRow[], id: number, slot: number): Drop | null {
  const row = rows.find((r) => r.id === id);
  if (!row) return null;
  const moving = carried(rows, id);
  const others = rows.filter((r) => !moving.includes(r.id));
  const shown = shownRows(others);
  if (slot < 0 || slot > shown.length) return null;
  // The gap is just above the slot-th shown row (or at the very end). A
  // folded group's hidden layers stay with it: the gap under a folded
  // group comes after them.
  const next = shown[slot];
  const at = next ? others.indexOf(next) : others.length;
  const parent = groupAt(others, at, row.parent ?? null);
  if (row.group && parent !== null) return null;
  const order = others.map((r) => r.id);
  order.splice(at, 0, ...moving);
  return { order, parent, to: at };
}

/** Whether a drop changes anything: the row's place or its group. */
export function moves(rows: readonly DropRow[], id: number, drop: Drop): boolean {
  const parent = rows.find((r) => r.id === id)?.parent ?? null;
  return drop.parent !== parent || drop.order.some((x, i) => rows[i]?.id !== x);
}

/**
 * The group a layer dropped into the gap above `others[at]` ends up in
 * (see the module notes); `from` is the group it came from.
 */
function groupAt(others: readonly DropRow[], at: number, from: number | null): number | null {
  const above = others[at - 1];
  const below = others[at];
  const open = (group: number) => !others.find((r) => r.id === group)?.folded;
  // Above a group's layer: in among its layers.
  if (below?.parent != null) return below.parent;
  // Just under an open group's row (one with no layers: they'd be below).
  if (above?.group && !above.folded) return above.id;
  // At the bottom of an open group: as it was.
  if (above?.parent != null && above.parent === from && open(from)) return from;
  return null;
}
