/**
 * How a library's items are laid out for the user: their order, and the
 * groups they're sorted into (owner, 2026-12-27). Used for the brush
 * library's three lists (brushes, tips, textures); the same shape may later
 * serve layer groups.
 *
 * An arrangement is a list of **entries**, read top to bottom. An entry is
 * either an item's id (an item sitting ungrouped) or a **group**: a named,
 * ordered list of item ids that can be folded shut. Groups hold items only,
 * never other groups: one level deep is the rule (owner: "groups of groups
 * is too much for this").
 *
 * ```
 * [ "round",                                   ← an ungrouped item
 *   { id: "g-1", name: "inking", open: true,   ← a group, unfolded
 *     items: ["pixel", "pen"] },
 *   "chalk" ]                                  ← ungrouped again
 * ```
 *
 * It's kept apart from the items themselves (`BrushAsset` and the rest):
 * what an item *is* stays separate from where it's *shown*, so moving one
 * never touches its data, and the same functions work for any kind of
 * item. The arrangement holds ids only.
 *
 * Everything here is a pure function: it takes an arrangement and returns
 * a new one, never changing the one passed in. That makes each step easy to
 * test, and lets the library swap in the result in one assignment.
 */

export interface Group {
  /** Unique among the arrangement's groups and items (ids start "g-"). */
  readonly id: string;
  readonly name: string;
  /** Whether its items show in lists (unfolded) or only its header (folded). */
  readonly open: boolean;
  /** Its items' ids, in order. */
  readonly items: readonly string[];
}

/** An item's id (sitting ungrouped), or a group. */
export type Entry = string | Group;

export type Arrangement = readonly Entry[];

/**
 * Where a move puts something: in group `group` (null: ungrouped, at the
 * top level), just before the entry `before` there (null: at the end).
 *
 * Saying "before entry X" rather than "at index 3" means the place is the
 * same whether or not it's counted with the moving entry still in the
 * list, which is a classic source of off-by-one mistakes in drag and drop.
 */
export interface Place {
  readonly group: string | null;
  readonly before: string | null;
}

/** Whether `entry` is a group (rather than an ungrouped item's id). */
export const isGroup = (entry: Entry): entry is Group => typeof entry !== "string";

/** Every item's id, in reading order (groups' items where their group is). */
export function flatten(arrangement: Arrangement): string[] {
  return arrangement.flatMap((e) => (isGroup(e) ? e.items : [e]));
}

/** The group holding item `id`, if it's in one. */
export function groupOf(arrangement: Arrangement, id: string): Group | undefined {
  return arrangement.find((e): e is Group => isGroup(e) && e.items.includes(id));
}

/** The group with id `id`, if there is one. */
export function findGroup(arrangement: Arrangement, id: string): Group | undefined {
  return arrangement.find((e): e is Group => isGroup(e) && e.id === id);
}

/**
 * The arrangement stored as `stored`, made to fit the items there really
 * are (`ids`, in the order to use for any the arrangement doesn't place).
 *
 * Storage can hold anything (an older version, a second tab's edits, a
 * hand edit), so this trusts nothing about `stored`:
 * - anything not shaped like an entry is left out;
 * - ids of items that don't exist (deleted since) are dropped;
 * - an item listed twice keeps its first place; a group id used twice (or
 *   one that's also an item's id) keeps only the first group;
 * - items it doesn't mention (added since, or a library from before
 *   groups) go at the end, ungrouped, in `ids`' order.
 *
 * Empty groups are kept: a group can be made before anything is put in it.
 */
export function reconcile(stored: unknown, ids: readonly string[]): Arrangement {
  const known = new Set(ids);
  const placed = new Set<string>();
  const groupIds = new Set<string>();
  /** Item `id`, if it exists and isn't placed yet (and then it is). */
  const take = (id: unknown): id is string => {
    if (typeof id !== "string" || !known.has(id) || placed.has(id)) return false;
    placed.add(id);
    return true;
  };
  const result: Entry[] = [];
  for (const entry of Array.isArray(stored) ? stored : []) {
    if (typeof entry === "string") {
      if (take(entry)) result.push(entry);
    } else if (isStoredGroup(entry) && !groupIds.has(entry.id) && !known.has(entry.id)) {
      groupIds.add(entry.id);
      result.push({
        id: entry.id,
        name: entry.name,
        open: entry.open,
        items: entry.items.filter(take),
      });
    }
  }
  for (const id of ids) if (take(id)) result.push(id);
  return result;
}

/** Whether `v` has a group's shape (as stored: only the shape is checked here). */
function isStoredGroup(v: unknown): v is Group {
  if (typeof v !== "object" || v === null) return false;
  const g = v as Record<string, unknown>;
  return (
    typeof g.id === "string" &&
    typeof g.name === "string" &&
    typeof g.open === "boolean" &&
    Array.isArray(g.items)
  );
}

/**
 * Move entry `id` (an item, or a whole group) to `place`.
 *
 * Returns the arrangement unchanged when the move can't be made: `id` or
 * the target group doesn't exist, or a group would go inside a group (one
 * level deep). Moving something to where it already is changes nothing
 * either (the result then equals the original, entry for entry).
 *
 * `place.before` names an entry in the target container (the group's items,
 * or the top level); if it isn't there, the entry goes at the end.
 */
export function move(arrangement: Arrangement, id: string, place: Place): Arrangement {
  const moving = arrangement.find((e) => (isGroup(e) ? e.id === id : e === id));
  const group = moving !== undefined && isGroup(moving) ? moving : null;
  // A group can only move at the top level; an item must exist somewhere.
  if (group && place.group !== null) return arrangement;
  if (!group && !flatten(arrangement).includes(id)) return arrangement;
  if (place.group !== null && !findGroup(arrangement, place.group)) return arrangement;
  if (place.before === id) return arrangement; // "just before itself" = where it is

  // Take it out from wherever it is…
  const without: Entry[] = arrangement.flatMap((e): Entry[] => {
    if (isGroup(e)) {
      if (e.id === id) return [];
      return e.items.includes(id) ? [{ ...e, items: e.items.filter((x) => x !== id) }] : [e];
    }
    return e === id ? [] : [e];
  });
  // …and put it back in its new place.
  const entry: Entry = group ?? id;
  if (place.group === null) return insertBefore(without, entry, place.before);
  return without.map((e) =>
    isGroup(e) && e.id === place.group
      ? { ...e, items: insertBefore(e.items, id, place.before) }
      : e,
  );
}

/** `list` with `entry` inserted before the entry with id `before` (or at the end). */
function insertBefore<T extends Entry>(list: readonly T[], entry: T, before: string | null): T[] {
  const at = before === null ? -1 : list.findIndex((e) => entryId(e) === before);
  return at === -1 ? [...list, entry] : [...list.slice(0, at), entry, ...list.slice(at)];
}

/** An entry's id: the item's, or the group's. */
export const entryId = (entry: Entry): string => (isGroup(entry) ? entry.id : entry);

/**
 * Add new item `id` just after item `after`, in the same group (a copy goes
 * beside its original); at the end, ungrouped, if `after` is null or
 * isn't there.
 */
export function insertAfter(
  arrangement: Arrangement,
  after: string | null,
  id: string,
): Arrangement {
  const add = (list: readonly string[]) => {
    const at = after === null ? -1 : list.indexOf(after);
    return at === -1 ? null : [...list.slice(0, at + 1), id, ...list.slice(at + 1)];
  };
  const group = after === null ? undefined : groupOf(arrangement, after);
  if (group) {
    return arrangement.map((e) =>
      e === group ? { ...group, items: add(group.items) ?? group.items } : e,
    );
  }
  const top = after === null ? -1 : arrangement.indexOf(after);
  if (top === -1) return [...arrangement, id];
  return [...arrangement.slice(0, top + 1), id, ...arrangement.slice(top + 1)];
}

/** Take item `id` out (it was deleted). Its group stays, even if now empty. */
export function remove(arrangement: Arrangement, id: string): Arrangement {
  return arrangement.flatMap((e): Entry[] => {
    if (!isGroup(e)) return e === id ? [] : [e];
    return e.items.includes(id) ? [{ ...e, items: e.items.filter((x) => x !== id) }] : [e];
  });
}

/** Add `group` as the first entry (where it's seen without scrolling). */
export function addGroup(arrangement: Arrangement, group: Group): Arrangement {
  return [group, ...arrangement];
}

/** Change group `id`'s name or whether it's open. */
export function updateGroup(
  arrangement: Arrangement,
  id: string,
  change: { readonly name?: string; readonly open?: boolean },
): Arrangement {
  return arrangement.map((e) => (isGroup(e) && e.id === id ? { ...e, ...change } : e));
}

/**
 * Remove group `id`, keeping its items: they take its place, ungrouped,
 * in their order. (Deleting a group never deletes what's in it.)
 */
export function ungroup(arrangement: Arrangement, id: string): Arrangement {
  return arrangement.flatMap((e): Entry[] => (isGroup(e) && e.id === id ? [...e.items] : [e]));
}

/**
 * The arrangement as something to show: each item turned into what the
 * list displays (`show`; undefined leaves the item out) and each group
 * into `{ id, label, open, tiles }`. The shape `<mx-tiles>` takes.
 */
export function present<T extends object>(
  arrangement: Arrangement,
  show: (id: string) => T | undefined,
): (T | PresentedGroup<T>)[] {
  const shown = (ids: readonly string[]): T[] =>
    ids.flatMap((id) => {
      const item = show(id);
      return item === undefined ? [] : [item];
    });
  return arrangement.flatMap((e): (T | PresentedGroup<T>)[] =>
    isGroup(e) ? [{ id: e.id, label: e.name, open: e.open, tiles: shown(e.items) }] : shown([e]),
  );
}

/** A group as `present` shows it. */
export interface PresentedGroup<T> {
  readonly id: string;
  readonly label: string;
  readonly open: boolean;
  readonly tiles: readonly T[];
}
