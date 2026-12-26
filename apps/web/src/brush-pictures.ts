/**
 * Pictures of brushes and tips, drawn by the real engine, as image URLs:
 * - `stroke`: a short wave painted with a brush, for brush tiles and
 *   hotbar shortcuts;
 * - `tip`: a tip's shape alone (one dab), for tip tiles and behind the tip
 *   editor.
 *
 * Each picture is remembered by what it shows (the brush or tip's exact
 * description), so asking again is free until something changes; editing
 * a brush or tip makes new pictures for it and nothing else. Image URLs
 * rather than canvases, so one picture can show in several places.
 */
import type { Brush, MinxelCore, TipPoint } from "@minxel/core";

/** The ink pictures are drawn in. */
const INK = 0x3c2837;
/** Past this many remembered pictures, start over (old edits pile up). */
const MAX_REMEMBERED = 300;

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
    return this.#remember(`stroke:${JSON.stringify(brush)}`, () => {
      const [w, h] = [36, 15];
      return this.#paint(w, h, { ...brush, size: Math.min(brush.size, 5) }, (doc) => {
        doc.addSamples(
          Array.from({ length: 13 }, (_, i) => ({
            x: 3 + i * 2.5,
            y: h / 2 + Math.sin(i / 2) * 4,
            pressure: 0.4 + 0.6 * Math.sin((i / 12) * Math.PI),
            rotation: 30,
            time: i * 16,
          })),
        );
      });
    });
  }

  /**
   * A `side`×`side` picture of the tip `points` alone (one dab, no cage),
   * the picture spanning `span` tip units (2: −1 to 1, the whole area a tip
   * may use; less zooms in on the tip box).
   */
  tip(points: readonly TipPoint[], side = 128, span = 2): string {
    return this.#remember(`tip:${side}:${span}:${JSON.stringify(points)}`, () =>
      this.#paint(side, side, { tip: points, size: side / span, pixelPerfect: false }, (doc) => {
        doc.addSamples([{ x: side / 2, y: side / 2, pressure: 1, rotation: 0, time: 0 }]);
      }),
    );
  }

  #remember(key: string, make: () => string): string {
    let url = this.#remembered.get(key);
    if (url === undefined) {
      if (this.#remembered.size >= MAX_REMEMBERED) this.#remembered.clear();
      url = make();
      this.#remembered.set(key, url);
    }
    return url;
  }

  /** Paint one stroke of `brush` on a scratch `w`×`h` document; its picture as a URL. */
  #paint(
    w: number,
    h: number,
    brush: Brush,
    feed: (doc: ReturnType<MinxelCore["createDocument"]>) => void,
  ): string {
    const doc = this.#core.createDocument({ width: w, height: h, colors: [INK] });
    try {
      doc.beginStroke(brush, 1);
      feed(doc);
      doc.endStroke();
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
