/**
 * The starting brush library: what a new user (or a damaged library) gets.
 * A small sampler of what the tip model and textures can do. Users edit,
 * copy and add to these in the brush studio; brush-library.ts keeps them.
 *
 * Tips are their own library entries, shared by brushes: the round tip
 * below serves six brushes, and editing it changes all six.
 * Tip coordinates run from −0.5 to 0.5 across the brush's full size.
 *
 * Ids are permanent names other things refer to (the hotbar stores brush
 * ids). These brush ids are the names the old built-in presets had, so
 * shortcuts made before the library existed keep working.
 */
import { encodeTexels, type TipPoint } from "@minxel/core";
import type { BrushAsset, BrushSettings, TextureAsset, TipAsset } from "./brush-library";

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

export const SEED_TIPS: readonly TipAsset[] = [
  { id: "round", name: "round", points: round },
  { id: "square", name: "square", points: square },
  { id: "star", name: "star", points: star },
  { id: "soft-tri", name: "soft tri", points: softTriangle },
  { id: "line", name: "line", points: line },
];

// ----- textures -----------------------------------------------------------------
// A few basics, small and quick to delete (owner: "deleting the ones you
// don't use is faster than creating the ones you will"). 1 = paint.

/** A `width × height` texture painting where `paints(x, y)` says. */
function texture(
  id: string,
  width: number,
  height: number,
  paints: (x: number, y: number) => boolean,
): TextureAsset {
  const texels = new Uint8Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) texels[y * width + x] = paints(x, y) ? 1 : 0;
  }
  return { id, name: id, width, height, texels: encodeTexels(texels) };
}

/**
 * Grain: about a third of the texels, scattered. From a small seeded
 * generator (mulberry32), so every library starts with the same grain.
 */
function grain(): TextureAsset {
  let seed = 0x6d696e78; // "minx"
  const random = () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32;
  };
  return texture("grain", 64, 64, () => random() < 0.35);
}

export const SEED_TEXTURES: readonly TextureAsset[] = [
  texture("checker", 2, 2, (x, y) => (x + y) % 2 === 0),
  // A 25% screentone: a round dot of 16 texels in each 8×8 cell.
  texture("dots", 8, 8, (x, y) => (x - 3.5) ** 2 + (y - 3.5) ** 2 <= 4.5),
  texture("lines", 1, 4, (_, y) => y === 0),
  texture("hatch", 8, 8, (x, y) => (x + y) % 8 === 0),
  texture("crosshatch", 8, 8, (x, y) => (x + y) % 8 === 0 || (x - y + 8) % 8 === 0),
  grain(),
];

/**
 * How a brush lays a texture on until it's told otherwise: tiled at one
 * pixel a texel, the crispest (the pattern stays put on the canvas),
 * unturned and unshifted.
 */
export const DEFAULT_TEXTURE = {
  textureMode: "tile",
  textureScale: 1,
  textureTurns: 0,
  textureOffsetX: 0,
  textureOffsetY: 0,
} as const;

/** A pressure curve that changes nothing (1× at any pressure). */
export const FLAT_CURVE = { atZero: 1, atFull: 1, gamma: 1 } as const;

/** Every setting at its engine default; brushes below change what they need. */
const DEFAULT_SETTINGS: BrushSettings = {
  size: 12,
  spacing: 0.1,
  innerRotation: 0,
  squashX: 1,
  squashY: 1,
  // Curves start flat (no effect) and off; brushes below switch them on.
  pressureSize: FLAT_CURVE,
  pressureSizeOn: false,
  pressureSpacing: FLAT_CURVE,
  pressureSpacingOn: false,
  rotationJitter: 0,
  scatter: 0,
  pressureJitter: FLAT_CURVE,
  pressureJitterOn: false,
  pressureScatter: FLAT_CURVE,
  pressureScatterOn: false,
  pixelPerfect: true,
  ...DEFAULT_TEXTURE,
};

/** Light pressure → 20% of full size. */
const pressureToSize = { pressureSize: { atZero: 0.2, atFull: 1, gamma: 1 }, pressureSizeOn: true };

const brush = (
  id: string,
  tip: string,
  settings: Partial<BrushSettings>,
  texture: string | null = null,
): BrushAsset => ({
  id,
  name: id,
  tip,
  texture,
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
    // Spacing shrinks to a sixth at full pressure, mostly early on (the
    // low gamma), as the density curve it replaced did.
    pressureSpacing: { atZero: 1, atFull: 0.17, gamma: 0.25 },
    pressureSpacingOn: true,
  }),
  // Textured (a library from before textures gets these with the textures).
  brush("screentone", "round", { size: 32 }, "dots"),
  brush("grain", "round", { size: 24, ...pressureToSize }, "grain"),
];
