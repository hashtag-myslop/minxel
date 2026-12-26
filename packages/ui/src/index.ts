/**
 * @minxel/ui: minxel's interface, as Lit web components.
 *
 * The components are presentational: data goes in through properties,
 * what the user does comes out as events. None of them touch a document;
 * the host wires them to one (in this repo, apps/web). That keeps the UI
 * embeddable in any page or framework (docs/architecture.md §5), and lets a
 * host arrange the pieces as it likes (docs/ui-design.md).
 *
 * Importing this module registers the custom elements (`<mx-panel>`,
 * `<mx-palette>`, …). Call `applyTheme(LIGHT_THEME)` once to set the
 * colors and fonts they read.
 */
import "./brushes";
import "./color-editor";
import "./hotbar";
import "./icon-button";
import "./layers";
import "./menu";
import "./palette";
import "./panel";
import "./toggle";
import "./vslider";

export type { Brushes, BrushTile } from "./brushes";
export { cssColor, fromHsv, type Hsv, toHsv } from "./color";
export type { ColorEditor } from "./color-editor";
export type { Hotbar, HotbarSlot } from "./hotbar";
export type { IconButton } from "./icon-button";
export { ICONS, type IconName, setIcon } from "./icons";
export type { LayerRow, Layers } from "./layers";
export type { Menu, MenuItem } from "./menu";
export type { Palette, Swatch } from "./palette";
export type { Panel } from "./panel";
export { PanelGroup } from "./panel-group";
export { applyTheme, LIGHT_THEME } from "./theme";
export type { Toggle } from "./toggle";
export type { VSlider } from "./vslider";
