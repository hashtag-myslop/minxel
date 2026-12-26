/**
 * UI MOCKUP behavior (see mockup.html): opens and closes panels, selects
 * swatches, moves sliders. The stand-in drawing is stored as palette
 * indices, like a real minxel document, so editing a swatch's color
 * recolors the drawing, which is the point of the palette.
 *
 * Throwaway code: the real UI will be built properly once the look is
 * agreed. Kept small and plain.
 */
import { type IconName, setIcon } from "./icons";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;

// ----- the palette and the stand-in drawing ----------------------------------

/** Paintbunny's palette (minxel's starting palette too). Index 0 = transparent. */
const palette = [0, 0xffffff, 0xf5c86e, 0xe67d55, 0xbe3228, 0x64734b, 0x4b4678, 0x3c2837, 0x000000];
let active = 7;

const hex = (c: number) => `#${c.toString(16).padStart(6, "0")}`;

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
const W = 64;
const H = 48;
const pixels = new Uint8Array(W * H);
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
function paint(canvas: HTMLCanvasElement, source: Uint8Array, w: number, h: number) {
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

function redrawArt() {
  paint($<HTMLCanvasElement>("art"), pixels, W, H);
  document.querySelectorAll<HTMLCanvasElement>(".layer-row canvas").forEach((c, i) => {
    // Two pretend layers: the bunny, and the scenery behind it.
    const part = pixels.map((v) =>
      (v === 5 || v === 6 || v === 2 || v === 4) === (i === 1) ? v : 0,
    );
    paint(c, part, W, H);
  });
  $("current-color").style.background = active === 0 ? "" : hex(palette[active] ?? 0);
  renderSwatches();
}

// ----- icons -------------------------------------------------------------------

for (const el of document.querySelectorAll<HTMLElement>("[data-icon]")) {
  setIcon(el, el.dataset.icon as IconName);
}

// ----- panels ------------------------------------------------------------------

const pinned = new Set<string>();
function closeAll(except?: string) {
  for (const p of document.querySelectorAll<HTMLElement>(".popover.open")) {
    if (p.id !== except && !pinned.has(p.id)) p.classList.remove("open");
  }
}
for (const button of document.querySelectorAll<HTMLElement>("[data-popover]")) {
  button.addEventListener("click", (e) => {
    e.stopPropagation();
    const id = button.dataset.popover ?? "";
    const panel = $(id);
    const opening = !panel.classList.contains("open");
    closeAll();
    panel.classList.toggle("open", opening);
    syncColorSliders(); // sliders can only be measured once visible
  });
}
// The palette's edit button opens the color editor inside the panel.
$("edit-toggle").addEventListener("click", () => {
  const open = $("editor").classList.toggle("open");
  $("edit-toggle").classList.toggle("active", open);
  syncColorSliders();
});
for (const button of document.querySelectorAll<HTMLElement>("[data-pin]")) {
  button.addEventListener("click", (e) => {
    e.stopPropagation();
    const id = button.closest(".popover")?.id ?? "";
    const on = !pinned.has(id);
    if (on) pinned.add(id);
    else pinned.delete(id);
    button.classList.toggle("active", on);
  });
}
for (const button of document.querySelectorAll<HTMLElement>("[data-close]")) {
  button.addEventListener("click", () => button.closest(".popover")?.classList.remove("open"));
}
for (const panel of document.querySelectorAll<HTMLElement>(".popover")) {
  panel.addEventListener("click", (e) => e.stopPropagation());
}
// Tapping the drawing closes unpinned panels, as in Procreate.
document.body.addEventListener("click", () => closeAll());

// ----- palette -------------------------------------------------------------------

function renderSwatches() {
  const swatches = $("swatches");
  swatches.replaceChildren(
    ...palette.map((color, index) => {
      const b = document.createElement("button");
      b.className = `swatch${index === 0 ? " eraser" : ""}${index === active ? " active" : ""}`;
      if (index !== 0) b.style.background = hex(color);
      b.title = index === 0 ? "transparent (erase)" : hex(color);
      b.onclick = () => {
        active = index;
        redrawArt();
        syncColorSliders();
      };
      return b;
    }),
    Object.assign(document.createElement("button"), {
      className: "swatch add",
      title: "add a color",
    }),
  );
  setIcon(swatches.lastElementChild as HTMLElement, "add");
}

// Color sliders: hue / saturation / value of the active swatch.
const toHsv = (c: number): [number, number, number] => {
  const [r, g, b] = [(c >> 16) / 255, ((c >> 8) & 255) / 255, (c & 255) / 255];
  const max = Math.max(r, g, b);
  const d = max - Math.min(r, g, b);
  const h =
    d === 0 ? 0 : max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [((h * 60 + 360) % 360) / 360, max === 0 ? 0 : d / max, max];
};
const fromHsv = (h: number, s: number, v: number) => {
  const f = (n: number) => {
    const k = (n + h * 6) % 6;
    return Math.round(255 * (v - v * s * Math.max(0, Math.min(k, 4 - k, 1))));
  };
  return (f(5) << 16) | (f(3) << 8) | f(1);
};
function syncColorSliders() {
  const [h, s, v] = toHsv(palette[active] ?? 0);
  const set = (id: string, t: number, background: string) => {
    const el = $(id);
    el.style.background = background;
    (el.querySelector(".thumb") as HTMLElement).style.left = `${12 + t * (el.clientWidth - 24)}px`;
  };
  set("hue", h, "linear-gradient(90deg, #f00, #ff0, #0f0, #0ff, #00f, #f0f, #f00)");
  set("sat", s, `linear-gradient(90deg, ${hex(fromHsv(h, 0, v))}, ${hex(fromHsv(h, 1, v))})`);
  set("val", v, `linear-gradient(90deg, #000, ${hex(fromHsv(h, s, 1))})`);
}
for (const id of ["hue", "sat", "val"]) {
  const el = $(id);
  const drag = (e: PointerEvent) => {
    if (active === 0) return;
    const t = Math.min(
      1,
      Math.max(0, (e.clientX - el.getBoundingClientRect().left - 12) / (el.clientWidth - 24)),
    );
    let [h, s, v] = toHsv(palette[active] ?? 0);
    if (id === "hue") h = t;
    else if (id === "sat") s = t;
    else v = t;
    palette[active] = fromHsv(h, s, v);
    redrawArt();
    syncColorSliders();
  };
  el.addEventListener("pointerdown", (e) => {
    el.setPointerCapture(e.pointerId);
    drag(e);
  });
  el.addEventListener("pointermove", (e) => {
    if (el.hasPointerCapture(e.pointerId)) drag(e);
  });
}

// ----- side bar sliders ----------------------------------------------------------

function vslider(id: string, start: number, onChange: (t: number) => void) {
  const el = $(id);
  const thumb = el.querySelector(".thumb") as HTMLElement;
  const set = (t: number) => {
    thumb.style.top = `${12 + (1 - t) * (el.clientHeight - 24)}px`;
    onChange(t);
  };
  const drag = (e: PointerEvent) => {
    const r = el.getBoundingClientRect();
    set(Math.min(1, Math.max(0, 1 - (e.clientY - r.top - 12) / (r.height - 24))));
  };
  el.addEventListener("pointerdown", (e) => {
    el.setPointerCapture(e.pointerId);
    drag(e);
  });
  el.addEventListener("pointermove", (e) => {
    if (el.hasPointerCapture(e.pointerId)) drag(e);
  });
  set(start);
}
vslider("size-slider", 0.1, (t) => {
  $("size-label").textContent = `${Math.max(1, Math.round(t * t * 64))}px`;
});
vslider("turn-slider", 0.5, (t) => {
  $("turn-label").textContent = `${Math.round((t - 0.5) * 360)}°`;
});

// ----- brushes and layers ----------------------------------------------------------

const BRUSHES = ["pixel", "round", "square", "nib", "star", "stipple"];

/** A rough stand-in stroke for a brush, drawn small (shown big, pixelated). */
function strokePreview(name: string, w = 36, h = 20) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const g = c.getContext("2d");
  if (g) {
    g.fillStyle = "#3c2837";
    for (let x = 3; x < w - 3; x++) {
      const y = Math.round(h / 2 + (h / 4) * Math.sin((x / w) * 7));
      const size = name === "pixel" ? 1 : name === "nib" ? 1 + (x % 7 < 3 ? 3 : 0) : 3;
      if (name === "stipple" && x % 4) continue;
      if (name === "star" && x % 6) continue;
      g.fillRect(x, y - Math.floor(size / 2), name === "square" ? 3 : 1, size);
    }
  }
  return c;
}

$("brush-tiles").replaceChildren(
  ...BRUSHES.map((name, i) => {
    const tile = document.createElement("button");
    tile.className = `brush-tile${i === 0 ? " active" : ""}`;
    tile.append(strokePreview(name), name);
    tile.onclick = () => {
      for (const t of document.querySelectorAll(".brush-tile")) t.classList.remove("active");
      tile.classList.add("active");
    };
    return tile;
  }),
);

$("layer-rows").replaceChildren(
  ...["bunny", "scenery"].map((name, i) => {
    const row = document.createElement("div");
    row.className = `layer-row${i === 0 ? " active" : ""}`;
    const eye = document.createElement("button");
    eye.className = "icon-button quiet";
    setIcon(eye, "visible");
    row.append(
      document.createElement("canvas"),
      Object.assign(document.createElement("span"), { className: "name", textContent: name }),
      eye,
    );
    return row;
  }),
);

// ----- the hotbar ---------------------------------------------------------------
// Tool shortcuts between the side bar's sliders: the eyedropper and eraser,
// then brush shortcuts (shown only where the screen is tall enough).

const hotbar = $("hotbar");
for (const name of ["pixel", "round"]) {
  const b = document.createElement("button");
  b.className = `shortcut${name === "pixel" ? " active" : ""}`;
  b.title = `${name} brush`;
  b.dataset.tool = "";
  b.append(strokePreview(name, 18, 12));
  hotbar.append(b);
}
for (const tool of hotbar.querySelectorAll<HTMLElement>("[data-tool]")) {
  tool.addEventListener("click", () => {
    for (const t of hotbar.querySelectorAll("[data-tool]")) t.classList.remove("active");
    tool.classList.add("active");
  });
}

redrawArt();
syncColorSliders();
