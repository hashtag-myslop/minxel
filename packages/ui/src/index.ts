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
import "./ask";
import "./color-editor";
import "./curve";
import "./hotbar";
import "./icon-button";
import "./layers";
import "./menu";
import "./palette";
import "./panel";
import "./range";
import "./swap-map";
import "./texture-editor";
import "./tiles";
import "./tip-editor";
import "./toggle";
import "./vslider";

export type { Ask } from "./ask";
export { cssColor, fromHsv, type Hsv, toHsv } from "./color";
export type { ColorEditor } from "./color-editor";
export type { Curve, CurveValues } from "./curve";
export type { Hotbar, HotbarSlot } from "./hotbar";
export type { IconButton } from "./icon-button";
export { ICONS, type IconName, setIcon } from "./icons";
export type { LayerLockState, LayerRow, Layers } from "./layers";
export type { Menu, MenuItem } from "./menu";
export type { Palette, Swatch } from "./palette";
export type { Panel } from "./panel";
export { PanelGroup } from "./panel-group";
export type { Range } from "./range";
export { noTapZoom } from "./shared";
export type { SwapMap } from "./swap-map";
export type { TextureEditor } from "./texture-editor";
export { applyTheme, LIGHT_THEME } from "./theme";
export { isTileGroup, type Tile, type TileEntry, type TileGroup, type Tiles } from "./tiles";
export type { EditablePoint, TipEditor } from "./tip-editor";
export type { Toggle } from "./toggle";
export { TAP_MAX_MOVE, TAP_MAX_MS } from "./touch-gesture";
export type { VSlider } from "./vslider";
