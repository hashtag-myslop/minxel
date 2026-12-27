/**
 * The starting brush library: what a new user (or a damaged library) gets.
 * A small sampler of what the tip model can do. Users edit, copy and add
 * to these in the brush studio; brush-library.ts keeps them.
 *
 * Tips are their own library entries, shared by brushes: the round tip
 * below serves four brushes, and editing it changes all four.
 * Tip coordinates run from −0.5 to 0.5 across the brush's full size.
 *
 * Ids are permanent names other things refer to (the hotbar stores brush
 * ids). These brush ids are the names the old built-in presets had, so
 * shortcuts made before the library existed keep working.
 */
import type { TipPoint } from "@minxel/core";
import type { BrushAsset, BrushSettings, TipAsset } from "./brush-library";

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
  // Rounded to 3 decimals: tidy numbers in the tip editor.
  const tidy = (v: number) => Math.round(v * 1000) / 1000;
  return { x: tidy(r * Math.cos(a)), y: tidy(r * Math.sin(a)) };
});

/** A triangle with two rounded corners and one sharp one. */
const softTriangle: TipPoint[] = [
  { x: 0, y: -0.5 },
  { x: 0.5, y: 0.45, radius: 0.2 },
  { x: -0.5, y: 0.45, radius: 0.2 },
];

/** A straight line: two points, no width of its own (squash or size give it some). */
const line: TipPoint[] = [
  { x: -0.5, y: 0 },
  { x: 0.5, y: 0 },
];

/**
 * A plus-shaped cross, arms a quarter of the size wide: one outline of
 * twelve corners. Lines that cross or bend are made this way, as a single
 * shape around them, on the tip editor's 1/16 grid (owner, wishing for a
 * clean, scalable cross or V).
 */
const w = 0.125; // half an arm's width
const cross: TipPoint[] = [
  { x: -w, y: -0.5 },
  { x: w, y: -0.5 },
  { x: w, y: -w },
  { x: 0.5, y: -w },
  { x: 0.5, y: w },
  { x: w, y: w },
  { x: w, y: 0.5 },
  { x: -w, y: 0.5 },
  { x: -w, y: w },
  { x: -0.5, y: w },
  { x: -0.5, y: -w },
  { x: -w, y: -w },
];

/** A V: two arms a quarter of the size wide, meeting at the bottom. */
const vee: TipPoint[] = [
  { x: -0.5, y: -0.5 },
  { x: -0.25, y: -0.5 },
  { x: 0, y: 0.125 },
  { x: 0.25, y: -0.5 },
  { x: 0.5, y: -0.5 },
  { x: 0.125, y: 0.5 },
  { x: -0.125, y: 0.5 },
];

export const SEED_TIPS: readonly TipAsset[] = [
  { id: "round", name: "round", points: round },
  { id: "square", name: "square", points: square },
  { id: "star", name: "star", points: star },
  { id: "soft-tri", name: "soft tri", points: softTriangle },
  { id: "line", name: "line", points: line },
];

/** Every setting at its engine default; brushes below change what they need. */
export const DEFAULT_SETTINGS: BrushSettings = {
  size: 12,
  spacing: 0.1,
  innerRotation: 0,
  squashX: 1,
  squashY: 1,
  // Curves start flat (no effect) and off; brushes below switch them on.
  pressureSize: { atZero: 1, atFull: 1, gamma: 1 },
  pressureSizeOn: false,
  pressureDensity: { atZero: 1, atFull: 1, gamma: 1 },
  pressureDensityOn: false,
  pixelPerfect: true,
};

/** Light pressure → 20% of full size. */
const pressureToSize = { pressureSize: { atZero: 0.2, atFull: 1, gamma: 1 }, pressureSizeOn: true };

const brush = (id: string, tip: string, settings: Partial<BrushSettings>): BrushAsset => ({
  id,
  name: id,
  tip,
  texture: null,
  settings: { ...DEFAULT_SETTINGS, ...settings },
});

export const SEED_BRUSHES: readonly BrushAsset[] = [
  brush("pixel", "round", { size: 1 }),
  brush("round", "round", { size: 12, ...pressureToSize }),
  brush("square", "square", { size: 12, ...pressureToSize }),
  // A round tip squashed flat: turn the rotation slider to angle the nib.
  brush("nib", "round", { size: 20, squashY: 0.2, ...pressureToSize }),
  brush("star", "star", { size: 28, spacing: 0.6 }),
  brush("soft tri", "soft-tri", { size: 20, ...pressureToSize }),
  brush("hairline", "line", { size: 16 }),
  // Dots spaced apart; pressing harder packs them into a solid line.
  brush("stipple", "round", {
    size: 6,
    spacing: 2.5,
    pressureDensity: { atZero: 1, atFull: 6, gamma: 1 },
    pressureDensityOn: true,
  }),
];

/** Starting shapes for a new tip, offered by the studio's "new tip". */
export const TIP_STARTERS: readonly {
  readonly name: string;
  readonly points: readonly TipPoint[];
}[] = [
  { name: "round", points: round },
  { name: "square", points: square },
  { name: "line", points: line },
  { name: "triangle", points: softTriangle.map(({ x, y }) => ({ x, y })) },
  { name: "cross", points: cross },
  { name: "v", points: vee },
];
