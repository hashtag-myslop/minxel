/**
 * CANVAS LAB (see canvas-lab.html): the stand-in drawing under a set of
 * treatments, each a background behind the pixels and/or shadows outside
 * them, optionally with the workspace softened around it. Never a border or
 * padding: the drawing's edge is the canvas's edge.
 *
 * Colors come from CSS variables (`--veil`, `--shade`), so each treatment
 * also works on the dark workspace. Throwaway code, for choosing.
 */
import { H, paint, pixels, W } from "./mockup-art";

interface Treatment {
  name: string;
  note: string;
  /** CSS for the canvas element: its background (behind the pixels) and shadow. */
  canvas: string;
  /** CSS for a layer over the workspace (not the canvas), to soften the checker. */
  soften?: string;
}

// Building blocks, in the theme's colors (see canvas-lab.html).
const center = (alpha: number) => `rgba(var(--center), ${alpha})`;
const shade = (alpha: number) => `rgba(var(--shade), ${alpha})`;

/**
 * A radial sheet: `peak` opacity at the center falling to `edge` at the
 * edges, over a `base` opacity everywhere. `shape` is the CSS gradient
 * shape (e.g. "ellipse farthest-corner").
 */
const radial = (peak: number, edge: number, base = 0, shape = "ellipse at center") =>
  `background: radial-gradient(${shape}, ${center(peak)}, ${center(edge)})${base ? `, ${center(base)}` : ""}`;
const shadows = (...parts: string[]) => `box-shadow: ${parts.join(", ")}`;

/** The hairline edge: half a CSS px (one pixel on retina), the theme's extreme. */
const hairline = (width = 0.5) => `0 0 0 ${width}px rgba(var(--edge), 1)`;
/** The lifted shadows: a wide soft ambient and a tight key below. */
const lift = (ambient = 22, ambientAlpha = 0.18, key = 3, keyAlpha = 0.28) => [
  `0 0 ${ambient}px ${shade(ambientAlpha)}`,
  `0 ${key}px ${key + 2}px ${shade(keyAlpha)}`,
];
const WIDE = "ellipse farthest-corner at center";

const TREATMENTS: Treatment[] = [
  {
    name: "wide + lifted + hairline",
    note: "round 2's E falloff, H's shadows, I's edge",
    canvas: `${radial(0.6, 0.05, 0.12, WIDE)}; ${shadows(hairline(), ...lift())}`,
  },
  {
    name: "more lift",
    note: "a wider, softer ambient shadow",
    canvas: `${radial(0.6, 0.05, 0.12, WIDE)}; ${shadows(hairline(), ...lift(36, 0.2, 4, 0.26))}`,
  },
  {
    name: "most lift",
    note: "the canvas floats further off the workspace",
    canvas: `${radial(0.6, 0.05, 0.12, WIDE)}; ${shadows(hairline(), ...lift(52, 0.22, 6, 0.24))}`,
  },
  {
    name: "less base",
    note: "base 5%: the checker clearer toward the edges",
    canvas: `${radial(0.6, 0.02, 0.05, WIDE)}; ${shadows(hairline(), ...lift(36, 0.2, 4, 0.26))}`,
  },
  {
    name: "more base",
    note: "base 25%: calmer overall",
    canvas: `${radial(0.55, 0.05, 0.25, WIDE)}; ${shadows(hairline(), ...lift(36, 0.2, 4, 0.26))}`,
  },
  {
    name: "brighter middle",
    note: "peak 80%: a stronger lit center",
    canvas: `${radial(0.8, 0.05, 0.12, WIDE)}; ${shadows(hairline(), ...lift(36, 0.2, 4, 0.26))}`,
  },
  {
    name: "softer middle",
    note: "peak 40%: gentler, closer to even",
    canvas: `${radial(0.4, 0.05, 0.12, WIDE)}; ${shadows(hairline(), ...lift(36, 0.2, 4, 0.26))}`,
  },
  {
    name: "1 px edge",
    note: "the same with a full CSS pixel (two on retina), to compare",
    canvas: `${radial(0.6, 0.05, 0.12, WIDE)}; ${shadows(hairline(1), ...lift(36, 0.2, 4, 0.26))}`,
  },
  {
    name: "no edge",
    note: "the same without the hairline, to see what it adds",
    canvas: `${radial(0.6, 0.05, 0.12, WIDE)}; ${shadows(...lift(36, 0.2, 4, 0.26))}`,
  },
];

const grid = document.getElementById("grid") as HTMLElement;
grid.replaceChildren(
  ...TREATMENTS.map((t, i) => {
    const tile = document.createElement("div");
    tile.className = "tile";
    const ws = document.createElement("div");
    ws.className = "ws";
    if (t.soften) {
      const soften = document.createElement("div");
      soften.className = "soften";
      soften.style.cssText = t.soften;
      ws.append(soften);
    }
    const canvas = document.createElement("canvas");
    canvas.style.cssText = t.canvas;
    paint(canvas, pixels, W, H);
    ws.append(canvas);
    const label = document.createElement("div");
    label.className = "label";
    label.innerHTML = `${String.fromCharCode(65 + i)}. ${t.name}<small>${t.note}</small>`;
    tile.append(ws, label);
    // Tap: show this one large; tap again: back to the grid.
    tile.onclick = () => {
      const large = document.body.classList.toggle("large");
      tile.classList.toggle("shown", large);
      if (!large) tile.scrollIntoView({ block: "center" });
    };
    return tile;
  }),
);

const themeButton = document.getElementById("theme") as HTMLButtonElement;
themeButton.onclick = () => {
  const dark = document.body.classList.toggle("dark");
  themeButton.textContent = dark ? "light workspace" : "dark workspace";
};
