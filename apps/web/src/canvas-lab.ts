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

const veil = (alpha: number) => `rgba(var(--veil), ${alpha})`;
const shade = (alpha: number) => `rgba(var(--shade), ${alpha})`;

const TREATMENTS: Treatment[] = [
  { name: "bare", note: "nothing: the checker shows straight through", canvas: "" },
  {
    name: "shadow",
    note: "a soft drop shadow only",
    canvas: `box-shadow: 0 2px 6px ${shade(0.3)}`,
  },
  {
    name: "veil 20%",
    note: "a faint tinted sheet + shadow (the last mockup)",
    canvas: `background: ${veil(0.2)}; box-shadow: 0 2px 6px ${shade(0.3)}`,
  },
  {
    name: "veil 45%",
    note: "a stronger sheet: the checker fades, still there",
    canvas: `background: ${veil(0.45)}; box-shadow: 0 2px 6px ${shade(0.3)}`,
  },
  {
    name: "old minxel",
    note: "the 2023 standalone: 65% sheet, 1.4 mm shadow",
    canvas: `background: ${veil(0.65)}; box-shadow: 0 0 1.4mm ${shade(0.4)}`,
  },
  {
    name: "radial",
    note: "sheet brighter in the middle, thinner at the edges",
    canvas: `background: radial-gradient(ellipse at center, ${veil(0.55)}, ${veil(0.12)}); box-shadow: 0 2px 6px ${shade(0.3)}`,
  },
  {
    name: "radial, inverse",
    note: "clear middle, sheet thickening toward the edges",
    canvas: `background: radial-gradient(ellipse at center, ${veil(0.08)} 40%, ${veil(0.5)}); box-shadow: 0 2px 6px ${shade(0.3)}`,
  },
  {
    name: "lifted",
    note: "a light sheet + two shadows: wide ambient, tight key",
    canvas: `background: ${veil(0.3)}; box-shadow: 0 0 22px ${shade(0.16)}, 0 3px 5px ${shade(0.28)}`,
  },
  {
    name: "softened workspace",
    note: "clear canvas; the workspace around it is dimmed instead",
    canvas: `box-shadow: 0 2px 6px ${shade(0.3)}`,
    soften: `background: ${veil(0.55)}`,
  },
  {
    name: "softened + veil",
    note: "workspace dimmed, a faint sheet on the canvas",
    canvas: `background: ${veil(0.22)}; box-shadow: 0 2px 6px ${shade(0.3)}`,
    soften: `background: ${veil(0.45)}`,
  },
  {
    name: "spotlight",
    note: "workspace darkens away from the canvas (radial)",
    canvas: `background: ${veil(0.2)}; box-shadow: 0 2px 6px ${shade(0.3)}`,
    soften: `background: radial-gradient(ellipse at center, transparent 35%, ${shade(0.18)})`,
  },
  {
    name: "glow",
    note: "a light halo instead of a shadow",
    canvas: `background: ${veil(0.3)}; box-shadow: 0 0 14px 2px ${veil(0.9)}, 0 1px 3px ${shade(0.25)}`,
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
