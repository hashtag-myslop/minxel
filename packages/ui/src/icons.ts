/**
 * The app's icons: Ionicons' "sharp" set (MIT licensed, the library the
 * owner's earlier projects used), imported by name from `ionicons/icons`,
 * so only the icons listed here end up in the bundle. They sit on a 512 × 512
 * grid. Most are solid shapes; a few (like `add`) are stroked lines. Both
 * rely on Ionicons' CSS classes, which the page must style:
 * `.ionicon { fill: currentColor; stroke: currentColor }`,
 * `.ionicon-fill-none { fill: none }`, `.ionicon-stroke-width { stroke-width: 32px }`.
 * Then CSS `color` sets an icon's color.
 *
 * Ionicons has no eraser, so `eraser` is drawn here in the same style, and
 * no alpha lock, so `alphaLock` is: Ionicons' closed lock with the
 * transparency checker cut into its body.
 */
import {
  addSharp,
  arrowDownCircleSharp,
  arrowRedoSharp,
  arrowUndoSharp,
  bookmarkSharp,
  brushSharp,
  checkmarkSharp,
  chevronDownSharp,
  chevronForwardSharp,
  closeSharp,
  cogSharp,
  colorFillSharp,
  colorPaletteSharp,
  colorWandSharp,
  copySharp,
  createSharp,
  cutSharp,
  downloadSharp,
  ellipsisHorizontalSharp,
  eyedropSharp,
  eyeOffSharp,
  eyeSharp,
  folderOpenSharp,
  folderSharp,
  imagesSharp,
  layersSharp,
  lockClosedSharp,
  lockOpenSharp,
  moveSharp,
  refreshSharp,
  removeSharp,
  saveSharp,
  scanSharp,
  swapHorizontalSharp,
  swapVerticalSharp,
  trashSharp,
} from "ionicons/icons";

/**
 * Ionicons exports each icon as a data URL (`data:image/svg+xml;utf8,` then
 * the SVG markup); the markup is what goes into the page.
 */
const svg = (dataUrl: string) => dataUrl.slice(dataUrl.indexOf(",") + 1);

/** An eraser block, its tip split off by a gap, resting on a line. */
const eraser = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" class="ionicon">
<path d="M312 40 472 200 336 336 176 176Z"/>
<path d="M152 200 312 360 248 424H152L40 312Z"/>
<path d="M296 424H472V464H256Z"/>
</svg>`;

/**
 * An alpha lock: Ionicons' `lock-closed-sharp` (its path, unchanged), and
 * two squares of a 2 × 2 checker cut out of the body (the even-odd rule
 * makes the inner shapes holes): "the transparency is locked".
 */
const alphaLock = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512" class="ionicon">
<path fill-rule="evenodd" d="M420 192h-68v-80a96 96 0 1 0-192 0v80H92a12 12 0 0 0-12 12v280a12 12 0 0 0 12 12h328a12 12 0 0 0 12-12V204a12 12 0 0 0-12-12m-106 0H198v-80.75a58 58 0 1 1 116 0ZM124 236H256V344H124ZM256 344H388V452H256Z"/>
</svg>`;

export const ICONS = {
  /** A layer's locks (see `<mx-layers>`). */
  alphaLock,
  add: svg(addSharp),
  brush: svg(brushSharp),
  close: svg(closeSharp),
  /** A group's header: folded shut (▸) or open (▾). */
  collapsed: svg(chevronForwardSharp),
  expanded: svg(chevronDownSharp),
  done: svg(checkmarkSharp),
  edit: svg(createSharp),
  /** A reference layer: lineart fills can see (see `<mx-layers>`). */
  reference: svg(bookmarkSharp),
  /** Splitting a layer by color. */
  split: svg(cutSharp),
  /** Duplicating a layer, and merging one down onto the layer below. */
  duplicate: svg(copySharp),
  mergeDown: svg(arrowDownCircleSharp),
  /** Colorize: flats behind lineart. */
  colorize: svg(colorWandSharp),
  download: svg(downloadSharp),
  eraser,
  eyedrop: svg(eyedropSharp),
  /** The fill (bucket) tool. */
  fill: svg(colorFillSharp),
  group: svg(folderSharp),
  hidden: svg(eyeOffSharp),
  layers: svg(layersSharp),
  minus: svg(removeSharp),
  library: svg(imagesSharp),
  locked: svg(lockClosedSharp),
  more: svg(ellipsisHorizontalSharp),
  open: svg(folderOpenSharp),
  /** The palette library: a painter's palette. */
  palettes: svg(colorPaletteSharp),
  redo: svg(arrowRedoSharp),
  save: svg(saveSharp),
  /** The select tool: the corners of a frame. */
  select: svg(scanSharp),
  settings: svg(cogSharp),
  /** Swapping two things (a new drawing's width and height); also flipping
   *  left to right. */
  swap: svg(swapHorizontalSharp),
  /** Flipping top to bottom. */
  swapVertical: svg(swapVerticalSharp),
  /** The transform tool: arrows four ways. */
  transform: svg(moveSharp),
  trash: svg(trashSharp),
  /** A quarter turn clockwise. */
  turn: svg(refreshSharp),
  undo: svg(arrowUndoSharp),
  unlocked: svg(lockOpenSharp),
  visible: svg(eyeSharp),
} as const;

export type IconName = keyof typeof ICONS;

/** Put icon `name` inside `element`, replacing what was there. */
export function setIcon(element: Element, name: IconName) {
  element.innerHTML = ICONS[name];
}
