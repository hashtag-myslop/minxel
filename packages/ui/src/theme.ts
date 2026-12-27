/**
 * The theme: every color, font and size the UI uses, as CSS custom
 * properties ("variables") named `--mx-*`. Components read them with
 * `var(--mx-…)`; custom properties pass into web components' shadow DOM,
 * so setting them once on the page themes everything. A theme is just a
 * set of these values (docs/ui-design.md: themes, and later a theme editor
 * that derives them from a few core colors).
 *
 * The values here are the light theme, from the owner's earlier projects
 * (the old minxel and Paintbunny).
 */

export const LIGHT_THEME: Readonly<Record<string, string>> = {
  // Neutrals. The drawing's palette is the only saturated color on screen.
  "--mx-paper": "#ffffff",
  "--mx-alt": "#f5f5f5",
  "--mx-base": "#dcdcdc",
  "--mx-line": "#bdbdc2",
  "--mx-text": "#66666b",
  "--mx-text-strong": "#2c2c30",
  "--mx-ink": "#000000",
  // The one accent pair: slate buttons with sky glyphs, swapped when active.
  "--mx-slate": "#464656",
  "--mx-sky": "#c4d9ff",
  // Focus rings only (Paintbunny's teal).
  "--mx-focus": "#00b0c4",
  // Panels: an opaque title bar over a translucent body.
  "--mx-title": "#e6e6e8",
  "--mx-glass": "rgba(245, 245, 245, 0.82)",
  "--mx-shadow": "0 0 1.4mm rgba(0, 0, 0, 0.3)",
  // Glass gets a hairline edge, the color of the canvas's (render's
  // LIGHT_CANVAS edge), sharp against the shadow. Drawn as an inset shadow
  // (`--mx-glass-edge`), which paints under the glass's contents: opaque
  // things on the glass (title bars, buttons) cover it and sit above it.
  "--mx-edge": "#fcfcfc",
  "--mx-glass-edge": "inset 0 0 0 0.5px var(--mx-edge)",
  // Title bars sit forward of what's under them: a short drop shadow, not
  // a dividing line.
  "--mx-raise": "0 1px 3px rgba(0, 0, 0, 0.25)",
  // Items in a panel (rows, tiles, menu entries) stand apart by a small
  // space that shows the panel's glass, not by lines (owner, 2026-12-26).
  "--mx-gap": "4px",
  // Opaque sheets on glass (a section of sliders, which carry information)
  // sit this far in from the glass's sides; their slider bars run to the
  // sheet's edges.
  "--mx-sheet-side": "12px",
  "--mx-handle-shadow": "0 1px 1.4mm rgba(0, 0, 0, 0.5)",
  // Thin: everything a touch target needs and no more.
  "--mx-tap": "34px",
  // Courier is the identity; a sturdier system monospace for small text.
  "--mx-font": '"Courier New", Courier, monospace',
  "--mx-font-small": 'ui-monospace, "SF Mono", Menlo, monospace',
};

/** Set a theme's values on an element (by default the whole page). */
export function applyTheme(
  theme: Readonly<Record<string, string>>,
  target: HTMLElement = document.documentElement,
) {
  for (const [name, value] of Object.entries(theme)) target.style.setProperty(name, value);
}
