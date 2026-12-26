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
const ui = (alpha: number) => `rgba(var(--ui), ${alpha})`;
const accent = (alpha: number) => `rgba(var(--accent), ${alpha})`;
const shade = (alpha: number) => `rgba(var(--shade), ${alpha})`;

/**
 * A radial sheet: `peak` opacity at the center falling to `edge` at the
 * edges, over a `base` opacity everywhere. `shape` is the CSS gradient
 * shape (e.g. "ellipse farthest-corner").
 */
const radial = (peak: number, edge: number, base = 0, shape = "ellipse at center") =>
  `background: radial-gradient(${shape}, ${center(peak)}, ${center(edge)})${base ? `, ${center(base)}` : ""}`;
/** A 1 px outline outside the canvas, in the primary UI color. */
const outline = (alpha = 1) => `0 0 0 1px ${ui(alpha)}`;
/** The drop shadow that marks the edges where the radial fades out. */
const drop = `0 2px 6px ${shade(0.32)}`;
const shadows = (...parts: string[]) => `box-shadow: ${parts.join(", ")}`;

const TREATMENTS: Treatment[] = [
  {
    name: "radial (round 1, F)",
    note: "the starting point: bright middle, thin edges, shadow",
    canvas: `${radial(0.55, 0.12)}; ${shadows(drop)}`,
  },
  {
    name: "radial + outline",
    note: "F with a 1 px outline in the UI color",
    canvas: `${radial(0.55, 0.12)}; ${shadows(outline(), drop)}`,
  },
  {
    name: "radial + base 20%",
    note: "a 20% sheet everywhere, the radial on top, outline",
    canvas: `${radial(0.5, 0, 0.2)}; ${shadows(outline(), drop)}`,
  },
  {
    name: "radial + base 35%",
    note: "more translucency throughout: the checker quieter",
    canvas: `${radial(0.45, 0, 0.35)}; ${shadows(outline(), drop)}`,
  },
  {
    name: "wide falloff",
    note: "the radial reaches the corners: gentle, even",
    canvas: `${radial(0.6, 0.05, 0.12, "ellipse farthest-corner at center")}; ${shadows(outline(), drop)}`,
  },
  {
    name: "tight falloff",
    note: "the radial ends well inside the edges: a lit middle",
    canvas: `${radial(0.6, 0, 0.15, "ellipse closest-side at center")}; ${shadows(outline(), drop)}`,
  },
  {
    name: "radial + UI glow",
    note: "outline and a soft halo in the UI color",
    canvas: `${radial(0.5, 0.1, 0.12)}; ${shadows(outline(), `0 0 10px 2px ${ui(0.8)}`, drop)}`,
  },
  {
    name: "radial + lifted",
    note: "base 20%, outline, wide ambient + tight key shadows",
    canvas: `${radial(0.5, 0, 0.2)}; ${shadows(outline(), `0 0 22px ${shade(0.18)}`, `0 3px 5px ${shade(0.28)}`)}`,
  },
  {
    name: "hairline",
    note: "base 20% radial with a half-pixel outline (1 device px on retina)",
    canvas: `${radial(0.5, 0, 0.2)}; ${shadows(`0 0 0 0.5px ${ui(1)}`, drop)}`,
  },
  {
    name: "accent outline",
    note: "outline in the accent (slate / sky) instead of the UI color",
    canvas: `${radial(0.5, 0, 0.2)}; ${shadows(`0 0 0 1px ${accent(0.7)}`, drop)}`,
  },
  {
    name: "radial + softened workspace",
    note: "base 15% radial; the workspace dimmed around it",
    canvas: `${radial(0.5, 0, 0.15)}; ${shadows(outline(), drop)}`,
    soften: `background: ${ui(0.45)}`,
  },
  {
    name: "strong falloff",
    note: "high contrast: very bright middle, nearly clear edges",
    canvas: `${radial(0.8, 0.02, 0.05)}; ${shadows(outline(), drop)}`,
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
