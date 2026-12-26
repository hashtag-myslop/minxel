/**
 * Color math for the color editor: 0xRRGGBB numbers (how minxel stores
 * colors) to and from hue / saturation / value, each 0 to 1.
 *
 * HSV is what the editor's sliders show. Converting back and forth loses
 * nothing visible, but HSV → RGB → HSV isn't always the way back: a gray
 * has no hue and black no saturation. So the editor keeps its own HSV
 * while you drag, instead of re-reading it from the color each time (which
 * would make those handles jump).
 */

export type Hsv = readonly [hue: number, saturation: number, value: number];

export function toHsv(color: number): Hsv {
  const r = ((color >> 16) & 255) / 255;
  const g = ((color >> 8) & 255) / 255;
  const b = (color & 255) / 255;
  const max = Math.max(r, g, b);
  const range = max - Math.min(r, g, b);
  let hue = 0;
  if (range > 0) {
    if (max === r) hue = ((g - b) / range + 6) % 6;
    else if (max === g) hue = (b - r) / range + 2;
    else hue = (r - g) / range + 4;
  }
  return [hue / 6, max === 0 ? 0 : range / max, max];
}

export function fromHsv([hue, saturation, value]: Hsv): number {
  // The standard formula: each channel is the value, pulled down by the
  // saturation according to how far the hue is from that channel's color.
  const channel = (n: number) => {
    const k = (n + hue * 6) % 6;
    const t = Math.max(0, Math.min(k, 4 - k, 1));
    return Math.round(255 * (value - value * saturation * t));
  };
  return (channel(5) << 16) | (channel(3) << 8) | channel(1);
}

/** 0xRRGGBB as a CSS color. */
export const cssColor = (color: number) => `#${color.toString(16).padStart(6, "0")}`;
