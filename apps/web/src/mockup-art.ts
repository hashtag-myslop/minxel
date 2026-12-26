/**
 * The mockups' stand-in drawing: a bunny on a hill, stored as palette
 * indices like a real minxel document, so recoloring a swatch recolors it.
 * Shared by mockup.ts and canvas-lab.ts. Throwaway code.
 */

/** Paintbunny's palette (minxel's starting palette too). Index 0 = transparent. */
export const palette = [
  0, 0xffffff, 0xf5c86e, 0xe67d55, 0xbe3228, 0x64734b, 0x4b4678, 0x3c2837, 0x000000,
];
export const hex = (c: number) => `#${c.toString(16).padStart(6, "0")}`;

/** A bunny on a hill, as palette indices (rows of characters, '.' empty). */
const KEY: Record<string, number> = { ".": 0, w: 1, s: 2, p: 3, r: 4, g: 5, v: 6, o: 7, e: 8 };
const BUNNY = [
  "..o....o....",
  ".owo..owo...",
  ".opo..opo...",
  ".opo..opo...",
  ".owo..owo...",
  "..owwwwo....",
  ".owwwwwwo...",
  "owwewwewwo..",
  "owwwwwwwwo..",
  "owwwppwwwwo.",
  ".owwwwwwwwo.",
  "..owwwwwwwo.",
  "..oooooooo..",
];
export const W = 64;
export const H = 48;
export const pixels = new Uint8Array(W * H);
const put = (x: number, y: number, i: number) => {
  if (x >= 0 && y >= 0 && x < W && y < H) pixels[y * W + x] = i;
};
// Sun.
for (let y = -6; y <= 6; y++)
  for (let x = -6; x <= 6; x++) if (x * x + y * y <= 30) put(50 + x, 9 + y, 2);
// Hill, with a shadow band and some flowers.
for (let x = 0; x < W; x++) {
  const top = 36 + Math.round(3 * Math.sin(x / 9));
  for (let y = top; y < H; y++) put(x, y, y > top + 6 ? 6 : 5);
}
for (const [x, y] of [
  [6, 37],
  [14, 39],
  [41, 36],
  [57, 38],
  [33, 40],
])
  put(x ?? 0, y ?? 0, 4);
// The bunny.
BUNNY.forEach((row, y) => {
  [...row].forEach((ch, x) => {
    if (ch !== ".") put(24 + x, 22 + y, KEY[ch] ?? 0);
  });
});

/** Draw palette indices into a canvas, looking each up in the palette. */
export function paint(canvas: HTMLCanvasElement, source: Uint8Array, w: number, h: number) {
  canvas.width = w;
  canvas.height = h;
  const image = new ImageData(w, h);
  source.forEach((index, i) => {
    if (index === 0) return;
    const c = palette[index] ?? 0;
    image.data.set([c >> 16, (c >> 8) & 255, c & 255, 255], i * 4);
  });
  canvas.getContext("2d")?.putImageData(image, 0, 0);
}
