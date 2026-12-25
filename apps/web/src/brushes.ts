/**
 * Brush presets for the debug harness: a small sampler of what the tip
 * model can do. Brushes are app-level data (see docs/brush-engine.md §9);
 * a real UI would keep a library of these and let you edit them.
 *
 * Tip coordinates run from −0.5 to 0.5 across the brush's full size.
 */
import type { Brush, TipPoint } from "@minxel/core";

const round: TipPoint[] = [{ x: 0, y: 0, radius: 0.5 }];

const square: TipPoint[] = [
  { x: -0.5, y: -0.5 },
  { x: 0.5, y: -0.5 },
  { x: 0.5, y: 0.5 },
  { x: -0.5, y: 0.5 },
];

/** A five-pointed star: alternating outer and inner points (concave). */
const star: TipPoint[] = Array.from({ length: 10 }, (_, i) => {
  const r = i % 2 === 0 ? 0.5 : 0.2;
  const a = (i * 36 - 90) * (Math.PI / 180);
  return { x: r * Math.cos(a), y: r * Math.sin(a) };
});

/** A triangle with two rounded corners and one sharp one. */
const softTriangle: TipPoint[] = [
  { x: 0, y: -0.5 },
  { x: 0.5, y: 0.45, radius: 0.2 },
  { x: -0.5, y: 0.45, radius: 0.2 },
];

/** Light pressure → 20% of full size. */
const pressureToSize = { atZero: 0.2, atFull: 1 };

export interface Preset {
  readonly name: string;
  readonly brush: Brush;
}

export const PRESETS: readonly Preset[] = [
  { name: "pixel", brush: { tip: round, size: 1 } },
  { name: "round", brush: { tip: round, size: 12, pressureSize: pressureToSize } },
  { name: "square", brush: { tip: square, size: 12, pressureSize: pressureToSize } },
  // A round tip squashed flat: turn the rotation slider to angle the nib.
  { name: "nib", brush: { tip: round, size: 20, squashY: 0.2, pressureSize: pressureToSize } },
  { name: "star", brush: { tip: star, size: 28, spacing: 0.6 } },
  { name: "soft tri", brush: { tip: softTriangle, size: 20, pressureSize: pressureToSize } },
  {
    name: "hairline",
    brush: {
      tip: [
        { x: -0.5, y: 0 },
        { x: 0.5, y: 0 },
      ],
      size: 16,
    },
  },
  // Dots spaced apart; pressing harder packs them into a solid line.
  {
    name: "stipple",
    brush: {
      tip: round,
      size: 6,
      spacing: 2.5,
      pressureDensity: { atZero: 1, atFull: 6 },
    },
  },
];
