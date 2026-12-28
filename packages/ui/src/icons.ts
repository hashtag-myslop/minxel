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
 * Ionicons has no eraser, so `eraser` is drawn here in the same style.
 */
import {
  addSharp,
  arrowRedoSharp,
  arrowUndoSharp,
  brushSharp,
  checkmarkSharp,
  chevronDownSharp,
  chevronForwardSharp,
  closeSharp,
  cogSharp,
  createSharp,
  downloadSharp,
  ellipsisHorizontalSharp,
  eyedropSharp,
  eyeOffSharp,
  eyeSharp,
  folderOpenSharp,
  folderSharp,
  imagesSharp,
  layersSharp,
  removeSharp,
  reorderThreeSharp,
  saveSharp,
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

export const ICONS = {
  add: svg(addSharp),
  brush: svg(brushSharp),
  close: svg(closeSharp),
  /** A group's header: folded shut (▸) or open (▾). */
  collapsed: svg(chevronForwardSharp),
  expanded: svg(chevronDownSharp),
  done: svg(checkmarkSharp),
  edit: svg(createSharp),
  download: svg(downloadSharp),
  eraser,
  eyedrop: svg(eyedropSharp),
  group: svg(folderSharp),
  hidden: svg(eyeOffSharp),
  layers: svg(layersSharp),
  minus: svg(removeSharp),
  library: svg(imagesSharp),
  more: svg(ellipsisHorizontalSharp),
  open: svg(folderOpenSharp),
  redo: svg(arrowRedoSharp),
  reorder: svg(reorderThreeSharp),
  save: svg(saveSharp),
  settings: svg(cogSharp),
  trash: svg(trashSharp),
  undo: svg(arrowUndoSharp),
  visible: svg(eyeSharp),
} as const;

export type IconName = keyof typeof ICONS;

/** Put icon `name` inside `element`, replacing what was there. */
export function setIcon(element: Element, name: IconName) {
  element.innerHTML = ICONS[name];
}
