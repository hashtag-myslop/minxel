// Thumbnail fitting (thumbnail-fit.ts): always inside the box, as big as
// whole steps allow, and agreeing with the engine's own step rule.
import { describe, expect, it } from "vitest";
import { fitThumbnail } from "./thumbnail-fit";

/** The engine's rule (Document::thumbnail_size): step from the longest side. */
function engineSize(width: number, height: number, maxSide: number) {
  const step = Math.ceil(Math.max(width, height) / Math.max(1, maxSide));
  return [Math.ceil(width / step), Math.ceil(height / step)];
}

describe("fitThumbnail", () => {
  it("matches what the engine will make, and fits the box", () => {
    // Includes the cases a review found overflowing (near-square canvases
    // around 2100 px at dpr 1, and fractional boxes like 45 × 1.5).
    const boxes: [number, number][] = [
      [60, 45],
      [90, 67.5],
      [75, 56.25],
      [120, 90],
    ];
    for (const [bw, bh] of boxes) {
      for (let w = 1; w <= 2400; w += 37) {
        for (const h of [1, Math.round(w * 0.75), w - 27, w, w + 13, 3 * w]) {
          if (h < 1) continue;
          const fit = fitThumbnail(w, h, bw, bh);
          expect([fit.width, fit.height]).toEqual(engineSize(w, h, fit.maxSide));
          expect(fit.width * fit.enlarge).toBeLessThanOrEqual(Math.floor(bw));
          expect(fit.height * fit.enlarge).toBeLessThanOrEqual(Math.floor(bh));
        }
      }
    }
  });

  it("uses the smallest whole step that fits", () => {
    expect(fitThumbnail(512, 384, 120, 90)).toMatchObject({ width: 103, height: 77, enlarge: 1 });
    // No maxSide gives step 47 here; 48 (45 × 44) is the next that fits.
    expect(fitThumbnail(2116, 2089, 60, 45)).toMatchObject({ width: 45, height: 44 });
  });

  it("enlarges small canvases by whole numbers", () => {
    expect(fitThumbnail(32, 32, 120, 90)).toMatchObject({ width: 32, height: 32, enlarge: 2 });
    expect(fitThumbnail(16, 8, 120, 90)).toMatchObject({ enlarge: 7 });
  });
});
