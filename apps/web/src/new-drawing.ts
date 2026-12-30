/**
 * Starting a new drawing (owner, 2026-12-30): the "new drawing" panel and
 * the rules behind it.
 *
 * The panel asks for:
 * - **the size**: by default the device's screen in its real pixels
 *   (owner: "true device pixels"), in the way the device is held now. A
 *   "screen" button puts that back after typing another size, and ⇄
 *   swaps width and height.
 * - **the palette**: a copy of the starting palette to edit before
 *   starting (add, change, remove colors), with the same `<mx-palette>` as
 *   the palette panel, in a tile of its own whose title bar holds the
 *   trash (owner, 2026-12-30: in the panel's title bar it read as
 *   deleting the drawing). Its title bar also opens the palette library
 *   (palette-library.ts): "use for the new drawing" there puts a saved
 *   palette (or an imported file's) here to start from, and "save" keeps
 *   the one being edited here.
 * - **a background**, optionally: the drawing then starts with a layer
 *   named "Background" at the bottom, every pixel the selected color,
 *   under the usual empty "Layer 1". Palette-based drawings can only be
 *   painted in palette colors, so the background is one of them; white,
 *   the first, is selected to start with. With transparent selected the
 *   layer is just empty, already named, ready to paint a background on.
 *
 * Choices are remembered in this browser for the next new drawing.
 *
 * The rules (sizes, cleaning what storage hands back, which color the
 * pencil starts on) are plain functions, tested in new-drawing.test.ts;
 * `NewDrawingPanel` wires them to the page's elements. main.ts owns the
 * library, so it makes the drawing (`onCreate`).
 */
import type { MinxelCore, MinxelDocument } from "@minxel/core";
import type { Palette, Swatch, Toggle } from "@minxel/ui";
import { cleanColors, MAX_COLORS } from "./palette-library";

/** The engine's largest canvas side (minxel-core's `MAX_DIMENSION`). */
export const MAX_SIDE = 8192;
// The most colors a palette lists (index 0 is transparent: 255 left).
export { MAX_COLORS };

/** What a new drawing starts with. */
export interface NewDrawingChoices {
  readonly width: number;
  readonly height: number;
  /** The palette, `0xRRGGBB`, in order: palette index 1 is the first. */
  readonly colors: readonly number[];
  /** Whether to start on a background in the `selected` color. */
  readonly background: boolean;
  /** The selected swatch (a palette index; 0 is transparent). */
  readonly selected: number;
}

/**
 * The screen's size in real device pixels, wider side first if the device
 * is held that way now, each side within 1…`max` (see `clampSide`).
 *
 * `screen.width`/`height` are CSS pixels; times `devicePixelRatio` gives the
 * device's own (an iPad Pro 10.5: 1112 × 834 → 2224 × 1668). Some browsers
 * (iOS Safari) always report the portrait size, so the orientation comes
 * from the window's shape instead.
 */
export function screenSize(
  screen: { width: number; height: number },
  devicePixelRatio: number,
  landscape: boolean,
  max = MAX_SIDE,
): { width: number; height: number } {
  const ratio = devicePixelRatio > 0 ? devicePixelRatio : 1;
  const a = clampSide(screen.width * ratio, max);
  const b = clampSide(screen.height * ratio, max);
  const [long, short] = a >= b ? [a, b] : [b, a];
  return landscape ? { width: long, height: short } : { width: short, height: long };
}

/**
 * A canvas side: a whole number of pixels, 1…`max` (bad input: 1). `max`
 * is the engine's `MAX_SIDE`, or less where the GPU can't draw that big
 * (the host passes `min(MAX_SIDE, maxTextureSide())`: a drawing the
 * renderer refuses couldn't be opened at all).
 */
export function clampSide(value: number, max = MAX_SIDE): number {
  if (!Number.isFinite(value)) return 1;
  return Math.min(max, Math.max(1, Math.round(value)));
}

/**
 * Make stored choices safe to use: `stored` comes from localStorage (an
 * older version, a hand edit), so anything unusable falls back to
 * `defaults`, field by field. Sides are kept within `max` (`clampSide`),
 * which may be less than when they were stored (another GPU).
 */
export function cleanChoices(
  stored: unknown,
  defaults: NewDrawingChoices,
  max = MAX_SIDE,
): NewDrawingChoices {
  if (typeof stored !== "object" || stored === null) return defaults;
  const s = stored as Record<string, unknown>;
  const side = (v: unknown, fallback: number) =>
    typeof v === "number" && Number.isFinite(v) ? clampSide(v, max) : fallback;
  const colors = cleanColors(s.colors) ?? defaults.colors;
  const selected =
    Number.isInteger(s.selected) &&
    (s.selected as number) >= 0 &&
    (s.selected as number) <= colors.length
      ? (s.selected as number)
      : Math.min(defaults.selected, colors.length);
  return {
    width: side(s.width, defaults.width),
    height: side(s.height, defaults.height),
    colors,
    background: typeof s.background === "boolean" ? s.background : defaults.background,
    selected,
  };
}

/**
 * The background's palette index for `choices` (0, transparent: an empty
 * "Background" layer), or null for no background layer.
 */
export function backgroundOf(choices: NewDrawingChoices): number | null {
  return choices.background ? choices.selected : null;
}

/**
 * The palette index the pencil starts on: the last color (black, in the
 * starting palette), or, if that's the background, the first, so the
 * first stroke shows. (With one color, that one: it's all there is.)
 */
export function pencilFor(choices: NewDrawingChoices): number {
  const last = choices.colors.length;
  return last > 1 && backgroundOf(choices) === last ? 1 : last;
}

/** A new document as `choices` describe. */
export function createDrawing(core: MinxelCore, choices: NewDrawingChoices): MinxelDocument {
  const background = backgroundOf(choices);
  return core.createDocument({
    width: choices.width,
    height: choices.height,
    colors: choices.colors,
    ...(background !== null ? { background } : {}),
  });
}

const STORAGE_KEY = "minxel-new-drawing";

/** The choices remembered in `storage`, cleaned (see `cleanChoices`). */
export function loadChoices(
  storage: Storage,
  defaults: NewDrawingChoices,
  max = MAX_SIDE,
): NewDrawingChoices {
  try {
    return cleanChoices(JSON.parse(storage.getItem(STORAGE_KEY) ?? "null"), defaults, max);
  } catch {
    return defaults; // not JSON
  }
}

export function saveChoices(storage: Storage, choices: NewDrawingChoices): void {
  storage.setItem(STORAGE_KEY, JSON.stringify(choices));
}

/** The page's elements the panel uses (index.html, `#new-drawing`). */
export interface NewDrawingElements {
  panel: HTMLElement & { open: boolean };
  width: HTMLInputElement;
  height: HTMLInputElement;
  screen: HTMLButtonElement;
  swap: HTMLElement;
  palette: Palette;
  /** Opens the palette library (`NewDrawingSetup.openLibrary`). */
  library: HTMLElement;
  remove: HTMLElement;
  background: Toggle;
  create: HTMLButtonElement;
  cancel: HTMLButtonElement;
}

/** How the panel is set up (`NewDrawingPanel`). */
export interface NewDrawingSetup {
  /** The longest side this device can show (see `clampSide`). */
  maxSide: number;
  /** The defaults ("screen" takes its size from them). */
  defaults: () => NewDrawingChoices;
  /** Make and open the drawing (main.ts owns the library). */
  onCreate: (choices: NewDrawingChoices) => void;
  /** Open the palette library for this panel (it calls `useColors`). */
  openLibrary: () => void;
  /** The panel closed: close the library too, if it's open for it. */
  onClose: () => void;
}

/**
 * The "new drawing" panel. `open()` shows it with the remembered choices;
 * "create" remembers them and hands them to `onCreate` (which makes and
 * opens the drawing), "cancel" just closes it.
 *
 * The palette here is the panel's own list of numbers, edited in place:
 * nothing is a document yet, so there's no history to keep (the drawing's
 * palette history starts from whatever it's created with).
 *
 * Like the app's other panels it floats without blocking what's behind
 * it; Escape (or cancel) closes it.
 */
export class NewDrawingPanel {
  readonly #el: NewDrawingElements;
  readonly #setup: NewDrawingSetup;
  /** The colors being edited (palette index i is colors[i - 1]). */
  #colors: number[] = [];

  constructor(elements: NewDrawingElements, setup: NewDrawingSetup) {
    this.#el = elements;
    this.#setup = setup;
    const { palette } = elements;
    palette.editing = true; // the editor always shows, for the selected color

    type ColorEvent = CustomEvent<{ index: number; color: number; original: number }>;
    palette.addEventListener("color-select", (e) => {
      palette.active = (e as CustomEvent<{ index: number }>).detail.index;
      this.#show();
    });
    // "+": a copy of the selected color, selected, to change (as in the
    // palette panel).
    palette.addEventListener("add", () => {
      this.#add(this.#colors[palette.active - 1] ?? 0x000000);
    });
    // The editor: live while dragging, kept when let go, or put back.
    const setColor = (index: number, color: number) => {
      if (index < 1 || index > this.#colors.length) return; // (transparent)
      this.#colors[index - 1] = color;
      this.#show();
    };
    palette.addEventListener("preview", (e) => {
      const { index, color } = (e as ColorEvent).detail;
      setColor(index, color);
    });
    palette.addEventListener("commit", (e) => {
      const { index, color } = (e as ColorEvent).detail;
      setColor(index, color);
    });
    palette.addEventListener("revert", (e) => {
      const { index, original } = (e as ColorEvent).detail;
      setColor(index, original);
      palette.restartEditing();
    });
    // "add as new": the edited swatch goes back as it was, the new color
    // is added.
    palette.addEventListener("add-new", (e) => {
      const { index, color, original } = (e as ColorEvent).detail;
      setColor(index, original);
      this.#add(color);
    });
    elements.remove.addEventListener("click", () => this.#remove());
    elements.library.addEventListener("click", () => setup.openLibrary());
    // (Transparent selected: the "Background" layer starts empty, ready
    // to paint one on. Owner, 2026-12-30: no special case for it.)
    elements.background.label = "start with a background layer in the selected color";
    // Width and height trade places (portrait ↔ landscape).
    elements.swap.addEventListener("click", () => {
      [elements.width.value, elements.height.value] = [elements.height.value, elements.width.value];
    });
    elements.screen.onclick = () => {
      const { width, height } = setup.defaults();
      elements.width.value = String(width);
      elements.height.value = String(height);
    };
    // Typed sizes are kept within what this device can show when left; a
    // field left empty (cleared to retype) gets its last size back.
    for (const input of [elements.width, elements.height]) {
      input.min = "1";
      input.max = String(setup.maxSide);
      input.addEventListener("change", () => {
        input.value = String(this.#side(input));
      });
    }
    elements.create.onclick = () => {
      const choices = this.#choices();
      this.#close();
      setup.onCreate(choices);
    };
    elements.cancel.onclick = () => this.#close();
    elements.panel.addEventListener("keydown", (e) => {
      if (e.key === "Escape") this.#close();
    });
  }

  /**
   * The side typed in `input`, within 1…`maxSide`; for an empty or
   * unreadable field, the last size it held (remembered on `dataset.side`).
   */
  #side(input: HTMLInputElement): number {
    const typed = input.value.trim() === "" ? Number.NaN : Number(input.value);
    const side = Number.isFinite(typed)
      ? clampSide(typed, this.#setup.maxSide)
      : Number(input.dataset.side ?? 1);
    input.dataset.side = String(side);
    return side;
  }

  /** Whether the panel is showing. */
  get isOpen(): boolean {
    return this.#el.panel.open;
  }

  /** The palette being edited, `0xRRGGBB` in order (to save it). */
  get colors(): readonly number[] {
    return this.#colors;
  }

  /**
   * Start from `colors` instead (a library palette): they replace the
   * ones being edited, the first selected (and so the background's, if
   * one is on).
   */
  useColors(colors: readonly number[]): void {
    this.#colors = colors.slice(0, MAX_COLORS);
    this.#el.palette.active = 1;
    this.#show();
    this.#el.palette.restartEditing(); // (reads the colors: after #show)
  }

  #close(): void {
    this.#el.panel.open = false;
    this.#setup.onClose();
  }

  /** Show the panel, starting from `remembered`. */
  open(remembered: NewDrawingChoices): void {
    const el = this.#el;
    for (const [input, side] of [
      [el.width, remembered.width],
      [el.height, remembered.height],
    ] as const) {
      input.value = input.dataset.side = String(side);
    }
    this.#colors = [...remembered.colors];
    el.palette.active = remembered.selected;
    el.palette.replacing = 0;
    el.background.on = remembered.background;
    this.#show();
    // After the colors are in: the editor's "was" is the selected color
    // now, not one from the last time the panel was open.
    el.palette.restartEditing();
    el.panel.open = true;
  }

  /** What the panel holds now. */
  #choices(): NewDrawingChoices {
    const el = this.#el;
    return {
      width: this.#side(el.width),
      height: this.#side(el.height),
      colors: [...this.#colors],
      background: el.background.on,
      selected: el.palette.active,
    };
  }

  #add(color: number) {
    if (this.#colors.length >= MAX_COLORS) return;
    this.#colors.push(color);
    this.#el.palette.active = this.#colors.length;
    this.#show();
    this.#el.palette.restartEditing(); // (reads the colors: after #show)
  }

  /** Take the selected color out (never the last one, nor transparent). */
  #remove() {
    const palette = this.#el.palette;
    const index = palette.active;
    if (index < 1 || this.#colors.length <= 1) return;
    this.#colors.splice(index - 1, 1);
    // The next color takes its place, or the new last one. The editor's
    // "was" becomes that color: `restartEditing` reads the palette's
    // colors, so only once `#show` has handed it the new ones (the
    // selection often stays the same index, which alone wouldn't reset it).
    palette.active = Math.min(index, this.#colors.length);
    this.#show();
    palette.restartEditing();
  }

  /** Bring the elements up to date with the choices. */
  #show() {
    const el = this.#el;
    el.palette.colors = this.#colors.map((color, i): Swatch => ({ index: i + 1, color }));
    el.remove.toggleAttribute("disabled", el.palette.active < 1 || this.#colors.length <= 1);
  }
}
