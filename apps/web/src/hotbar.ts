/**
 * The hotbar's contents, as data: an ordered list of shortcut ids, kept in
 * the interface settings. interface.ts turns ids into slots and actions;
 * this module only knows the ids' shapes and the rules for lists of them,
 * so it can be tested without a page.
 *
 * Ids: `"eyedropper"`, `"eraser"`, and `"brush:<brush id>"` (an id in the
 * brush library; the starting brushes' ids are the old preset names).
 * (More tools, like fill, join as they're built.)
 */

/** Most shortcuts the bar holds: what fits beside the sliders on an iPad. */
export const HOTBAR_MAX = 8;

/** A new user's hotbar: the eyedropper and eraser, then two brushes. */
export const DEFAULT_HOTBAR: readonly string[] = [
  "eyedropper",
  "eraser",
  "brush:pixel",
  "brush:round",
];

/** The shortcut id for library brush `id`. */
export const brushShortcut = (id: string) => `brush:${id}`;

/** The library brush id in a brush shortcut, or null if it isn't one. */
export const shortcutBrush = (shortcut: string) =>
  shortcut.startsWith("brush:") ? shortcut.slice(6) : null;

/**
 * Make a stored hotbar safe to use: `stored` comes from localStorage, so it
 * may be anything (missing, damaged, or from an older version that had
 * other brushes). Keeps the strings that are `known` ids, each once, in
 * order, at most `HOTBAR_MAX`. Anything that isn't a list gets the default.
 * An empty list stays empty: the user emptied it on purpose.
 */
export function cleanHotbar(stored: unknown, known: ReadonlySet<string>): string[] {
  const list = Array.isArray(stored) ? stored : DEFAULT_HOTBAR;
  const kept: string[] = [];
  for (const id of list) {
    if (typeof id === "string" && known.has(id) && !kept.includes(id)) kept.push(id);
  }
  return kept.slice(0, HOTBAR_MAX);
}

/** `ids` with `id` moved to position `to` (clamped to the list). */
export function moveShortcut(ids: readonly string[], id: string, to: number): string[] {
  const rest = ids.filter((x) => x !== id);
  if (rest.length === ids.length) return [...ids]; // not on the bar
  const at = Math.max(0, Math.min(rest.length, Math.round(to)));
  return [...rest.slice(0, at), id, ...rest.slice(at)];
}
