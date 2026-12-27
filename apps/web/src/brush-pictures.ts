/**
 * Pictures of brushes and tips, drawn by the real engine, as image URLs:
 * - `sample`: one stamp of a brush, then a stroke with it: the brush
 *   lists (studio, brushes panel);
 * - `stroke`: a short stroke alone, for hotbar shortcuts (a small square);
 * - `preview`: a big stamp and stroke, for the brush editor, where cage
 *   edits (squash, tip rotation) need to show;
 * - `tip`: a tip's shape alone (one dab), for tip tiles and behind the tip
 *   editor;
 * - `texture`: a texture's texels, repeated, for texture tiles (drawn
 *   directly: a texture is already pixels, no engine needed).
 *
 * Each picture is remembered by what it shows (the brush or tip's exact
 * description), so asking again is free until something changes; editing
 * a brush or tip makes new pictures for it and nothing else. Image URLs
 * rather than canvases, so one picture can show in several places.
 */
import {
  type Brush,
  type BrushTexture,
  decodeTexels,
  type MinxelCore,
  type MinxelDocument,
  type StrokeSample,
  type TipPoint,
} from "@minxel/core";

/**
 * Pen samples along a wave from (`x`, `y`), `length` px long, in `count`
 * samples, pressure swelling to full in the middle and fading again.
 */
function wave(x: number, y: number, length: number, count: number): StrokeSample[] {
  return Array.from({ length: count }, (_, i) => {
    const t = i / (count - 1);
    return {
      x: x + t * length,
      y: y + Math.sin(t * Math.PI * 2.4) * 4,
      pressure: 0.4 + 0.6 * Math.sin(t * Math.PI),
      rotation: 30,
      time: i * 16,
    };
  });
}

/** The ink pictures are drawn in. */
const INK = 0x3c2837;
/**
 * At most this many pictures are remembered; past it the longest unused go
 * first (a slider drag leaves a trail of pictures nobody will ask for again,
 * while the ones on screen keep being asked for).
 */
const MAX_REMEMBERED = 300;

/**
 * Short stand-ins for texels in picture keys. A key is the brush as JSON,
 * and a big texture's texels are hundreds of KB of base64: as keys, 300
 * remembered pictures could hold on to many MB. Each distinct texels string
 * gets a number instead (the lookup is quick: the library hands over the
 * same string each time, and a string remembers its hash). The map holds
 * the texels it has seen, so it's cleared once they add up past
 * TEXEL_MEMORY characters (old texels from edits), at worst costing a few
 * pictures redrawn.
 */
const texelIds = new Map<string, number>();
/** How many characters of texels `texelIds` may hold: a few big textures' worth. */
const TEXEL_MEMORY = 4_000_000;
let texelMemory = 0;
/** Never reused (not even after a clear), so an old key can't match new texels. */
let nextTexelId = 0;
function texelId(texels: string): number {
  let id = texelIds.get(texels);
  if (id === undefined) {
    if (texelMemory + texels.length > TEXEL_MEMORY) {
      texelIds.clear();
      texelMemory = 0;
    }
    id = nextTexelId++;
    texelIds.set(texels, id);
    texelMemory += texels.length;
  }
  return id;
}

/** A brush (or any picture's subject) as a key: its JSON, texels by number. */
const keyOf = (subject: unknown) =>
  JSON.stringify(subject, (field, value) =>
    field === "texels" && typeof value === "string" ? `#${texelId(value)}` : value,
  );

export class BrushPictures {
  readonly #core: MinxelCore;
  readonly #remembered = new Map<string, string>();

  constructor(core: MinxelCore) {
    this.#core = core;
  }

  /**
   * A 36×15 picture of a short wave stroked with `brush`, pressure swelling
   * and fading along it, at a size that fits (at most 5 px).
   */
  stroke(brush: Brush): string {
    return this.#remember(`stroke:${keyOf(brush)}`, () =>
      this.#paint(36, 15, (doc) => {
        doc.beginStroke({ ...brush, size: Math.min(brush.size, 5) }, 1);
        doc.addSamples(wave(3, 7.5, 30, 13));
        doc.endStroke();
      }),
    );
  }

  /**
   * A 96×17 picture: one stamp of `brush` (at full pressure, up to 13 px,
   * so its shape shows), then a wave stroked with it, twice the hotbar
   * stroke's length (owner, 2026-12-26).
   */
  sample(brush: Brush): string {
    return this.#remember(`sample:${keyOf(brush)}`, () =>
      this.#paint(96, 17, (doc) => {
        doc.beginStroke({ ...brush, size: Math.min(brush.size, 13) }, 1);
        doc.addSamples([{ x: 8.5, y: 8.5, pressure: 1, rotation: 30, time: 0 }]);
        doc.endStroke();
        doc.beginStroke({ ...brush, size: Math.min(brush.size, 5) }, 1);
        doc.addSamples(wave(22, 8.5, 70, 25));
        doc.endStroke();
      }),
    );
  }

  /**
   * A 256×64 picture for the brush editor: one stamp of `brush` at 48 px,
   * whatever its size (so its shape and cage are plain to see), then a
   * wave stroked with it at its size up to 20 px (unturned: the cage's own
   * tip rotation shows).
   */
  preview(brush: Brush): string {
    const rotation = 0;
    return this.#remember(`preview:${keyOf(brush)}`, () =>
      this.#paint(256, 64, (doc) => {
        doc.beginStroke({ ...brush, size: 48 }, 1);
        doc.addSamples([{ x: 32, y: 32, pressure: 1, rotation, time: 0 }]);
        doc.endStroke();
        doc.beginStroke({ ...brush, size: Math.min(brush.size, 20) }, 1);
        doc.addSamples(
          wave(80, 32, 160, 41).map((sample) => ({
            ...sample,
            y: 32 + (sample.y - 32) * 3,
            rotation,
          })),
        );
        doc.endStroke();
      }),
    );
  }

  /**
   * A `side`×`side` picture of the tip `points` alone (one dab, no cage),
   * the picture spanning `span` tip units (2: −1 to 1, the whole area a tip
   * may use; less zooms in on the tip box).
   */
  tip(points: readonly TipPoint[], side = 128, span = 2): string {
    return this.#remember(`tip:${side}:${span}:${JSON.stringify(points)}`, () =>
      this.#paint(side, side, (doc) => {
        doc.beginStroke({ tip: points, size: side / span, pixelPerfect: false }, 1);
        doc.addSamples([{ x: side / 2, y: side / 2, pressure: 1, rotation: 0, time: 0 }]);
        doc.endStroke();
      }),
    );
  }

  /**
   * A `side`×`side` picture of texture `t`, repeated from the top-left,
   * small textures enlarged (2× a texel, when that fits) so their pattern
   * shows. 30 px by default: what a tile shows (--mx-tile-image), so the
   * picture isn't rescaled, which would make uneven texels.
   */
  texture(t: Pick<BrushTexture, "width" | "height" | "texels">, side = 30): string {
    return this.#remember(`texture:${side}:${t.width}:${t.height}:${texelId(t.texels)}`, () => {
      const texels = decodeTexels(t.texels);
      const zoom = Math.max(1, Math.min(2, Math.floor(side / Math.max(t.width, t.height))));
      const canvas = document.createElement("canvas");
      canvas.width = side;
      canvas.height = side;
      const context = canvas.getContext("2d");
      if (!context) return "";
      const image = context.createImageData(side, side);
      for (let y = 0; y < side; y++) {
        for (let x = 0; x < side; x++) {
          const tx = Math.floor(x / zoom) % t.width;
          const ty = Math.floor(y / zoom) % t.height;
          if (texels[ty * t.width + tx] === 0) continue;
          image.data.set([INK >> 16, (INK >> 8) & 0xff, INK & 0xff, 255], (y * side + x) * 4);
        }
      }
      context.putImageData(image, 0, 0);
      return canvas.toDataURL();
    });
  }

  #remember(key: string, make: () => string): string {
    // A Map keeps insertion order: deleting and re-adding on each use keeps
    // the most recently used last, so the first key is the longest unused.
    let url = this.#remembered.get(key);
    if (url === undefined) {
      url = make();
      if (this.#remembered.size >= MAX_REMEMBERED) {
        const oldest = this.#remembered.keys().next().value;
        if (oldest !== undefined) this.#remembered.delete(oldest);
      }
    } else {
      this.#remembered.delete(key);
    }
    this.#remembered.set(key, url);
    return url;
  }

  /** Paint on a scratch `w`×`h` document with `draw`; its picture as a URL. */
  #paint(w: number, h: number, draw: (doc: MinxelDocument) => void): string {
    const doc = this.#core.createDocument({ width: w, height: h, colors: [INK] });
    try {
      draw(doc);
      const canvas = document.createElement("canvas");
      canvas.width = w;
      canvas.height = h;
      const pixels = new Uint8ClampedArray(doc.compositeRgba());
      canvas.getContext("2d")?.putImageData(new ImageData(pixels, w), 0, 0);
      return canvas.toDataURL();
    } catch {
      return ""; // a brush the engine refuses has no picture
    } finally {
      doc.dispose();
    }
  }
}
