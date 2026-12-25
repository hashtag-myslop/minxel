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
  /** Pressure → stamp density multiplier (default: none). */
  readonly pressureDensity?: PressureCurve;
  /**
   * Pixel perfect (default true): where stamps are single pixels, draw the
   * stroke as a clean pixel path with L-shaped corners removed.
   */
  readonly pixelPerfect?: boolean;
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
