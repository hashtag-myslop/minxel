/**
 * @minxel/core: the TypeScript face of minxel's Rust engine.
 *
 * The engine is compiled to WebAssembly by `pnpm build:wasm`, which writes
 * generated files to `packages/core/wasm/`. That folder is git-ignored: it's a
 * build output, like `target/`. This package wraps the generated bindings in a
 * small hand-written API, so the rest of the codebase never imports generated
 * code directly. If the bindings change shape, only this package has to adapt.
 *
 * Loading is asynchronous because the .wasm file has to be fetched and
 * compiled before any engine function can run.
 */

// `init` is the generated loader. The named imports are the items marked
// `#[wasm_bindgen]` in crates/minxel-wasm/src/lib.rs.
import init, {
  brushProblem,
  coreVersion,
  readPalette,
  suggestPaletteMapping,
  tipOutline,
  WasmDocument,
  writePalette,
} from "../wasm/minxel_wasm.js";
import type { Brush, TipPoint } from "./brush";
import { MinxelDocument } from "./document";

export type {
  Brush,
  BrushTexture,
  PressureCurve,
  StrokeSample,
  TextureMode,
  TipPoint,
} from "./brush";
export { decodeTexels, encodeTexels, MAX_TEXTURE_SCALE, MAX_TEXTURE_SIDE } from "./brush";
export type {
  Affine,
  Chain,
  ColorizeOptions,
  DirtyTile,
  FillExtent,
  FillOptions,
  FillSource,
  HistoryDepth,
  LayerInfo,
  LayerLock,
  LayerRole,
  PaletteColor,
  PixelRect,
  Point,
  SelectMode,
} from "./document";
export {
  MAX_BRUSH_SIZE,
  MAX_FILL_GAP,
  MAX_SPECK,
  MAX_TIP_BOX_PX,
  MinxelDocument,
  randomSeed,
  TILE_SIZE,
} from "./document";

export interface NewDocumentOptions {
  width: number;
  height: number;
  /** Starting palette as `0xRRGGBB` numbers. Not recorded in history. */
  colors?: readonly number[];
  /**
   * Start on a background: a "Background" layer at the bottom, filled with
   * this palette index (1 = the first of `colors`; 0, transparent, leaves
   * it empty), under the empty "Layer 1". Left out: just the empty layer.
   * Part of the starting state, not history.
   */
  background?: number;
}

/** The engine API, available once {@link loadCore} has resolved. */
export interface MinxelCore {
  /** Version of the Rust engine (minxel-core's Cargo.toml version). */
  readonly version: string;
  /** Create a new document with one empty layer (and maybe a background). */
  createDocument(options: NewDocumentOptions): MinxelDocument;
  /**
   * Open a document from `.minxel` bytes (e.g. from `doc.save()`), history
   * included. Throws a readable error if the bytes are damaged, not a minxel
   * file, from a newer version of minxel, or would need more than
   * `maxMemory` bytes to open (default 1 GiB; past that, refusing beats
   * crashing).
   */
  openDocument(bytes: Uint8Array, options?: { maxMemory?: number }): MinxelDocument;
  /**
   * Why the engine would refuse `brush` (a readable message), or null if
   * it's fine: the same checks a stroke makes. For brush editors and for
   * brushes loaded from storage or other people.
   */
  brushProblem(brush: Brush): string | null;
  /**
   * The outline the engine fills for tip `points`: a polygon in tip units,
   * `[x0, y0, x1, y1, …]`, rounded corners and circles in segments fine
   * enough to look smooth on a tip box `pxPerUnit` pixels across (at most
   * `MAX_TIP_BOX_PX`). Inside by the nonzero rule (SVG's default). Throws for a tip the
   * engine wouldn't accept. For tip editors: the exact shape at any zoom.
   */
  tipOutline(points: readonly TipPoint[], pxPerUnit: number): Float64Array;
  /**
   * Read a palette file: `.hex`, `.gpl` (GIMP, Aseprite…), `.pal` (JASC)
   * or a PNG (its distinct colors, in reading order), told apart by their
   * contents, not the name. Throws a readable error for anything else, or
   * for more than 255 colors (refused, not cut short).
   */
  readPalette(bytes: Uint8Array): PaletteFile;
  /** A palette file's bytes, in `format`; `name` goes into a `.gpl`. */
  writePalette(colors: readonly number[], format: PaletteFormat, name: string): Uint8Array;
  /**
   * For a palette swap: which of `newColors` each of `oldColors` should
   * become, as `swapPalette` targets (a position plus one). `"nearest"`
   * matches by look (OKLab distance); `"position"` first to first, second
   * to second, past the end by look. The same on every device.
   */
  suggestPaletteMapping(
    oldColors: readonly number[],
    newColors: readonly number[],
    by: PaletteMapping,
  ): number[];
}

/** How `suggestPaletteMapping` matches old colors to new. */
export type PaletteMapping = "nearest" | "position";

/**
 * The biggest palette file `readPalette` reads, in bytes (4 MiB). Check a
 * file's size against it before reading the file: bigger isn't a palette
 * (a photo picked by mistake), and its bytes would be copied into the
 * engine's memory, which never shrinks, just to be refused. (A plain
 * constant, checked against the engine by a test.)
 */
export const MAX_PALETTE_FILE_BYTES = 4 * 1024 * 1024;

/** A palette read from a file (`MinxelCore.readPalette`). */
export interface PaletteFile {
  /** The name the file gives itself (a `.gpl`'s), or null: use the file's name. */
  readonly name: string | null;
  /** `0xRRGGBB` colors, in the file's order: 1 to 255 of them. */
  readonly colors: number[];
}

/** The formats palettes are written in (`MinxelCore.writePalette`). */
export type PaletteFormat = "hex" | "gpl" | "png";

/**
 * What to load the .wasm from. Omit it in browsers: the generated loader finds
 * the file next to itself. Pass the raw bytes in environments that can't fetch
 * local files, such as Node or tests.
 */
export type WasmSource = BufferSource;

// Loading the module twice would waste time and memory, so remember the first
// load's promise and hand it to every caller.
let loading: Promise<MinxelCore> | undefined;

/** Load and initialize the engine. Safe to call repeatedly. */
export function loadCore(source?: WasmSource): Promise<MinxelCore> {
  // `init` resolves to the module's exports, including its memory, which
  // documents need for zero-copy tile views.
  loading ??= init(source === undefined ? undefined : { module_or_path: source }).then(
    ({ memory }) => ({
      version: coreVersion(),
      createDocument: ({ width, height, colors = [], background }) =>
        new MinxelDocument(
          background === undefined
            ? new WasmDocument(width, height, Float64Array.from(colors))
            : WasmDocument.withBackground(width, height, Float64Array.from(colors), background),
          memory,
        ),
      openDocument: (bytes, options) =>
        new MinxelDocument(WasmDocument.fromBytes(bytes, options?.maxMemory), memory),
      brushProblem: (brush) => brushProblem(JSON.stringify(brush)) ?? null,
      // Packed as x, y, radius for each point: numbers cross to WASM cheaply.
      tipOutline: (points, pxPerUnit) =>
        tipOutline(Float64Array.from(points.flatMap((p) => [p.x, p.y, p.radius ?? 0])), pxPerUnit),
      readPalette: (bytes) => {
        const file = readPalette(bytes);
        try {
          return { name: file.name ?? null, colors: Array.from(file.colors) };
        } finally {
          file.free(); // a WASM object: its memory is freed by hand
        }
      },
      writePalette: (colors, format, name) => writePalette(Float64Array.from(colors), format, name),
      suggestPaletteMapping: (oldColors, newColors, by) =>
        Array.from(
          suggestPaletteMapping(Float64Array.from(oldColors), Float64Array.from(newColors), by),
        ),
    }),
  );
  return loading;
}
