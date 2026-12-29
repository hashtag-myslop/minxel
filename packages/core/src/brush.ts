/**
 * Brush descriptions and pen samples, as the engine expects them.
 *
 * A brush is plain data (it's serialized to JSON for the engine), so hosts
 * can store, export and share brushes however they like. The engine
 * validates every brush it's given. Field meanings are documented in full
 * on the Rust side (`minxel_core::brush::Brush`) and in docs/brush-engine.md.
 */

/**
 * One point of a tip outline, in tip units: −0.5 to 0.5 spans the brush's
 * full size. `radius` rounds that corner (0 or omitted = sharp).
 */
export interface TipPoint {
  readonly x: number;
  readonly y: number;
  readonly radius?: number;
}

/** Pressure → multiplier: `atZero + (atFull − atZero) · pressure^gamma`. */
export interface PressureCurve {
  readonly atZero: number;
  readonly atFull: number;
  readonly gamma?: number;
}

export interface Brush {
  /**
   * Brush description version (default 1). A brush from a newer minxel is
   * refused with a clear message; unknown fields are errors.
   */
  readonly version?: number;
  /**
   * The tip outline, points in order around the shape. One point with a
   * radius is a round tip; two points a line or capsule; more, a polygon
   * (concave allowed) with optionally rounded corners.
   */
  readonly tip: readonly TipPoint[];
  /** Rotation of the tip inside the cage, degrees. */
  readonly innerRotation?: number;
  /** Cage width/height multipliers (default 1): squash the tip. */
  readonly squashX?: number;
  readonly squashY?: number;
  /**
   * Base size in document pixels: the width of the tip box before squash
   * and the pressure → size multiplier.
   */
  readonly size: number;
  /**
   * Stamp spacing as a fraction of the stamp's narrowest width: a round
   * tip's diameter, a nib's thickness, but at least 1 px (default 0.1).
   * Stamps are never closer than 0.5 px.
   */
  readonly spacing?: number;
  /** Pressure → size multiplier (default: none). */
  readonly pressureSize?: PressureCurve;
  /** Pressure → spacing multiplier (2 = stamps twice as far apart; default: none). */
  readonly pressureSpacing?: PressureCurve;
  /**
   * Rotation jitter, in degrees (0–180, default 0): each stamp turns by a
   * random angle up to this far either way. Turns the tip (not a round
   * one) and a stamp texture (not a tiled one), as the brush rotation does.
   */
  readonly rotationJitter?: number;
  /**
   * Scatter, as a fraction of the stamp's size (0–10, default 0): each
   * stamp moves to a random point up to this far from the path.
   */
  readonly scatter?: number;
  /** Pressure → rotation jitter multiplier (default: none). */
  readonly pressureJitter?: PressureCurve;
  /** Pressure → scatter multiplier (default: none). */
  readonly pressureScatter?: PressureCurve;
  /**
   * Pixel perfect (default true): where stamps are single pixels, draw the
   * stroke as a clean pixel path with L-shaped corners removed.
   */
  readonly pixelPerfect?: boolean;
  /** A texture masking the stamps (omitted or null: solid). */
  readonly texture?: BrushTexture | null;
}

/**
 * How a texture is laid over the stamps (docs/brush-engine.md §6):
 * - `distort`: printed on the tip box, following size, squash and the brush
 *   rotation;
 * - `trim`: at its own scale, centered on each stamp, turned with the
 *   brush; the tip cuts a window out of it;
 * - `tile`: pinned to the canvas (never turned by the brush), shifted by
 *   the offsets; strokes reveal it.
 *
 * The tip's inner rotation never turns the texture; `turns` does, in any
 * mode, before it's laid on.
 */
export type TextureMode = "distort" | "trim" | "tile";

/** A brush texture: a mask, one byte a texel (0 = no paint, 1 = paint). */
export interface BrushTexture {
  /** Size in texels, 1 to `MAX_TEXTURE_SIDE` each way. */
  readonly width: number;
  readonly height: number;
  /** The texels, row by row from the top-left, as base64 (`encodeTexels`). */
  readonly texels: string;
  /** Default `distort`. */
  readonly mode?: TextureMode;
  /** Pixels a texel covers in trim and tile modes: 1 to `MAX_TEXTURE_SCALE`, whole (default 1). */
  readonly scale?: number;
  /** Quarter turns clockwise, 0 to 3, before it's laid on (default 0). */
  readonly turns?: number;
  /**
   * Tile mode: the pattern's shift right and down, in whole texels of the
   * turned texture, −512 to 512 (past its size it just repeats; default 0).
   */
  readonly offsetX?: number;
  readonly offsetY?: number;
}

/**
 * Engine limits for textures, in texels and pixels a texel. (Plain
 * constants, usable before the engine loads; a test checks they match it.)
 */
export const MAX_TEXTURE_SIDE = 512;
export const MAX_TEXTURE_SCALE = 64;

/**
 * Texels (one byte each) as the base64 text a `BrushTexture` carries.
 * (`btoa` works on "binary strings", one character a byte, so the bytes are
 * turned into one first, in chunks to keep the argument lists short.)
 */
export function encodeTexels(texels: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < texels.length; i += 0x8000) {
    binary += String.fromCharCode(...texels.subarray(i, i + 0x8000));
  }
  return btoa(binary);
}

/** The reverse of `encodeTexels`. Throws on text that isn't base64. */
export function decodeTexels(text: string): Uint8Array {
  const binary = atob(text);
  const texels = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) texels[i] = binary.charCodeAt(i);
  return texels;
}

/**
 * One pen reading, in document pixels. The engine rounds each value to fixed
 * steps on arrival (1/16 px, 1/4096 pressure, 1/65536 turn, whole ms), so a
 * recorded stroke replays exactly. NaN or infinity refuses the whole batch.
 */
export interface StrokeSample {
  readonly x: number;
  readonly y: number;
  /** 0 to 1; devices without pressure send 1. */
  readonly pressure: number;
  /** Brush rotation in degrees, read live from the rotation control. */
  readonly rotation: number;
  /** Milliseconds since the stroke began. */
  readonly time: number;
}
