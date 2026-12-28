/**
 * Where a tile (or a group) being dragged in `<mx-tiles>` would land if let
 * go now. Pure geometry: the component measures what's on screen into a
 * `DropScene` and asks `findDrop`; nothing here touches the page, so the
 * rules can be tested with made-up boxes (tile-drop.test.ts).
 *
 * The rules, for a dragged **tile**:
 * - over a group's header: into that group, at its end; but the header's
 *   top third means "just before this group, ungrouped" (otherwise there'd
 *   be no way to drop between two groups that sit next to each other);
 * - inside an open group's area: beside the nearest of its tiles (before
 *   or after it, by which half of it the pointer is over) if one is close;
 *   otherwise (the group has none, or the pointer is in a gap, like the
 *   empty cells beside a short last row) into the group, at its end;
 * - elsewhere: beside the nearest ungrouped tile, if one is close;
 * - below everything: at the very end, ungrouped.
 *
 * For a dragged **group** (only ever at the top level: one level deep):
 * over another group's header, just before it; over its body, just after
 * it; beside the nearest ungrouped tile; or at the end.
 *
 * Letting go over the dragged thing's own place is no drop at all (null).
 */

/** A box on screen, in CSS pixels (as `getBoundingClientRect` gives). */
export interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

/** What's on screen, measured, for working out a drop. */
export interface DropScene {
  /** Each tile shown, in reading order: its id, its group (null: ungrouped) and box. */
  readonly tiles: readonly {
    readonly id: string;
    readonly group: string | null;
    readonly box: Box;
  }[];
  /** Each group: its header's box, and its whole box (header and tiles). */
  readonly groups: readonly { readonly id: string; readonly head: Box; readonly whole: Box }[];
  /** The top level, in order: ungrouped tiles' and groups' ids. */
  readonly top: readonly string[];
  /** Each group's tiles' ids, in order (shown or not: a folded group's too). */
  readonly members: ReadonlyMap<string, readonly string[]>;
  /** Tiles sit side by side (before/after goes by left/right), or one per row (by up/down). */
  readonly across: boolean;
  /** The bottom of everything shown: past it is "at the end, ungrouped". */
  readonly bottom: number;
}

/** Where to show the drop: beside or into an element (by id), or at the end. */
export type DropMark =
  { readonly id: string; readonly side: "before" | "after" | "into" } | { readonly end: true };

export interface Drop {
  /** Where the dragged entry goes (arrangement.ts `Place`, in the app). */
  readonly place: { readonly group: string | null; readonly before: string | null };
  readonly mark: DropMark;
}

/**
 * How far (CSS px) the pointer may be from the nearest tile and still drop
 * beside it. Further (in a gap between groups, say) is no drop: a tile far
 * away would be a surprising place to land.
 */
const REACH = 32;

/** The share of a group's header, from its top, that means "before the group". */
const BEFORE_SHARE = 1 / 3;

/**
 * Where `dragged` (a tile's or group's id; `isGroup` says which) would land
 * with the pointer at (`x`, `y`), or null for nowhere (let go, nothing moves).
 */
export function findDrop(
  scene: DropScene,
  dragged: string,
  isGroup: boolean,
  x: number,
  y: number,
): Drop | null {
  if (y > scene.bottom) return { place: { group: null, before: null }, mark: { end: true } };

  const over = scene.groups.find((g) => y >= g.whole.top && y <= g.whole.bottom);
  if (over && isGroup) {
    if (over.id === dragged) return null;
    return y <= over.head.bottom
      ? { place: { group: null, before: over.id }, mark: { id: over.id, side: "before" } }
      : {
          place: { group: null, before: next(scene.top, over.id) },
          mark: { id: over.id, side: "after" },
        };
  }
  if (over && y <= over.head.bottom) {
    const beforeLine = over.head.top + (over.head.bottom - over.head.top) * BEFORE_SHARE;
    return y < beforeLine
      ? { place: { group: null, before: over.id }, mark: { id: over.id, side: "before" } }
      : { place: { group: over.id, before: null }, mark: { id: over.id, side: "into" } };
  }
  // Beside a tile: one of the open group's under the pointer, or else an
  // ungrouped one.
  const group = over?.id ?? null;
  const candidates = scene.tiles.filter((t) => t.group === group);
  let nearest: (typeof candidates)[number] | undefined;
  let nearestDistance = Infinity;
  for (const t of candidates) {
    const d = distance(t.box, x, y);
    if (d < nearestDistance) {
      nearest = t;
      nearestDistance = d;
    }
  }
  if (!nearest || nearestDistance > REACH) {
    // Nothing close. Inside a group, that's still the group (its end); out
    // in the top level's gaps, it's nowhere.
    return over
      ? { place: { group: over.id, before: null }, mark: { id: over.id, side: "into" } }
      : null;
  }
  if (nearest.id === dragged) return null;
  const b = nearest.box;
  const first = scene.across ? x < (b.left + b.right) / 2 : y < (b.top + b.bottom) / 2;
  const container = group === null ? scene.top : (scene.members.get(group) ?? []);
  return {
    place: { group, before: first ? nearest.id : next(container, nearest.id) },
    mark: { id: nearest.id, side: first ? "before" : "after" },
  };
}

/** The entry after `id` in `list`, or null if it's the last (or not there). */
function next(list: readonly string[], id: string): string | null {
  const at = list.indexOf(id);
  return at === -1 ? null : (list[at + 1] ?? null);
}

/** How far point (`x`, `y`) is from box `b` (0 inside it). */
function distance(b: Box, x: number, y: number): number {
  const dx = Math.max(b.left - x, 0, x - b.right);
  const dy = Math.max(b.top - y, 0, y - b.bottom);
  return Math.hypot(dx, dy);
}
