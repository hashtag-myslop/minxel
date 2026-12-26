/**
 * How the canvas sits on the workspace: the look chosen in the canvas lab
 * (docs/ui-design.md §2, "Chosen").
 *
 * - The **workspace** is a checkerboard, everywhere: it means "transparent".
 *   It's drawn in screen space, so it doesn't move or turn with the view.
 * - The **canvas** is a faint sheet over it, "glass" by impression only: a
 *   radial gradient, strongest in the middle, over a little base
 *   translucency, so the checker shows through wherever nothing is painted.
 * - Around it: a **hairline edge** and **lifted shadows** (a wide soft one
 *   and a tight one below), outside the drawing, never over it: the
 *   drawing's edge is the canvas's edge.
 *
 * All of it is a few math operations per screen pixel, on the GPU: no blur,
 * no extra passes, nothing that costs cheap chips.
 *
 * Colors are 0xRRGGBB numbers, like palette colors. Sizes are CSS pixels
 * (the renderer converts them to the screen's own pixels).
 */

export interface CanvasStyle {
  /** The workspace checkerboard. */
  readonly checker: { readonly light: number; readonly dark: number; readonly size: number };
  /**
   * The canvas sheet: `color` at `peak` opacity in the middle, fading to
   * `corner` at the corners (an ellipse reaching the corners, like CSS
   * `radial-gradient(ellipse farthest-corner)`), over `base` everywhere.
   */
  readonly sheet: {
    readonly color: number;
    readonly peak: number;
    readonly corner: number;
    readonly base: number;
  };
  /** A thin line just outside the canvas. Width 0.5 is one pixel on retina. */
  readonly edge: { readonly color: number; readonly width: number };
  /**
   * Shadows outside the canvas, like CSS `box-shadow` (black): `blur` and
   * `offsetY` in CSS px, the offset turning with the canvas. At most two.
   */
  readonly shadows: readonly {
    readonly blur: number;
    readonly offsetY: number;
    readonly alpha: number;
  }[];
}

/** The light theme: round 3's "D". */
export const LIGHT_CANVAS: CanvasStyle = {
  checker: { light: 0xffffff, dark: 0xdcdcdc, size: 20 },
  sheet: { color: 0xffffff, peak: 0.6, corner: 0.02, base: 0.05 },
  edge: { color: 0xfcfcfc, width: 0.5 },
  shadows: [
    { blur: 36, offsetY: 0, alpha: 0.2 },
    { blur: 6, offsetY: 4, alpha: 0.26 },
  ],
};

/** The dark theme: the same, mirrored (dark middle, near-black edge). */
export const DARK_CANVAS: CanvasStyle = {
  checker: { light: 0x2b2b31, dark: 0x212126, size: 20 },
  sheet: { color: 0x0a0a0e, peak: 0.6, corner: 0.02, base: 0.05 },
  edge: { color: 0x060608, width: 0.5 },
  shadows: [
    { blur: 36, offsetY: 0, alpha: 0.2 },
    { blur: 6, offsetY: 4, alpha: 0.26 },
  ],
};

/** 0xRRGGBB as three 0–1 numbers, for shader uniforms. */
export function rgb(color: number): [number, number, number] {
  return [((color >> 16) & 255) / 255, ((color >> 8) & 255) / 255, (color & 255) / 255];
}

/** How far, in CSS px, the shadows reach beyond the canvas. */
export function shadowReach(style: CanvasStyle): number {
  return Math.max(style.edge.width, ...style.shadows.map((s) => 2 * s.blur + Math.abs(s.offsetY)));
}

// ----- shaders ----------------------------------------------------------------

/** Covers the whole screen: corners straight in clip space. */
export const FULLSCREEN_VERTEX = `#version 300 es
void main() {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  gl_Position = vec4(corner * 2.0 - 1.0, 0.0, 1.0);
}`;

/**
 * The workspace checkerboard, in screen pixels (gl_FragCoord), so it stays
 * put while the drawing moves.
 */
export const WORKSPACE_SHADER = `#version 300 es
precision highp float;
uniform float u_cell;  // checker square size, in screen (device) pixels
uniform vec3 u_light;
uniform vec3 u_dark;
out vec4 color;

void main() {
  ivec2 cell = ivec2(floor(gl_FragCoord.xy / u_cell));
  bool light = ((cell.x + cell.y) & 1) == 0;
  color = vec4(light ? u_light : u_dark, 1.0);
}`;

/**
 * The document rectangle grown by `u_margin` document pixels on every side,
 * so the frame shader below can draw shadows outside it.
 */
export const FRAME_VERTEX = `#version 300 es
uniform mat3 u_matrix;
uniform vec2 u_docSize;
uniform float u_margin;
out vec2 v_doc;

void main() {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  v_doc = mix(vec2(-u_margin), u_docSize + u_margin, corner);
  gl_Position = vec4((u_matrix * vec3(v_doc, 1.0)).xy, 0.0, 1.0);
}`;

/**
 * The canvas sheet (inside the document) and its edge and shadows (outside
 * it), in one pass. Output is premultiplied alpha, blended over the
 * workspace.
 *
 * Distances are measured in screen pixels: the document position times the
 * zoom (`u_pxPerDoc`). `box` is the signed distance to a rectangle:
 * negative inside, positive outside.
 *
 * A CSS box-shadow is the box blurred by a Gaussian; at distance d from the
 * box its strength falls from 1/2 at the edge to almost nothing at d = blur.
 * `1 - smoothstep(-blur, blur, d)` follows the same curve closely enough.
 */
export const FRAME_SHADER = `#version 300 es
precision highp float;
uniform vec2 u_docSize;
uniform vec2 u_pxPerDoc;
uniform vec3 u_sheetColor;
uniform vec3 u_sheet;      // peak, corner, base
uniform vec3 u_edgeColor;
uniform float u_edgeWidth; // screen pixels
uniform vec4 u_shadow0;    // blur, offset y, alpha (screen pixels), unused
uniform vec4 u_shadow1;
in vec2 v_doc;
out vec4 color;

float box(vec2 p, vec2 size) {
  vec2 d = abs(p - size * 0.5) - size * 0.5;
  return length(max(d, 0.0)) + min(max(d.x, d.y), 0.0);
}

float shadow(vec4 s, vec2 p, vec2 size) {
  if (s.z <= 0.0) return 0.0;
  float d = box(p - vec2(0.0, s.y), size);
  return s.z * (1.0 - smoothstep(-s.x, s.x, d));
}

void main() {
  vec2 p = v_doc * u_pxPerDoc;      // screen pixels from the document's corner
  vec2 size = u_docSize * u_pxPerDoc;
  float d = box(p, size);
  if (d < 0.0) {
    // Inside: the sheet. t is 0 in the middle and 1 at the corners.
    vec2 r = (v_doc - u_docSize * 0.5) / (u_docSize * 0.5 * 1.41421356);
    float t = clamp(length(r), 0.0, 1.0);
    float radial = mix(u_sheet.x, u_sheet.y, t);
    float a = 1.0 - (1.0 - u_sheet.z) * (1.0 - radial);
    color = vec4(u_sheetColor * a, a);
    return;
  }
  // Outside: the shadows, and the edge line over them.
  float s0 = shadow(u_shadow0, p, size);
  float s1 = shadow(u_shadow1, p, size);
  float shade = 1.0 - (1.0 - s0) * (1.0 - s1);
  float edge = clamp(u_edgeWidth + 0.5 - d, 0.0, 1.0);
  vec4 under = vec4(0.0, 0.0, 0.0, shade);
  color = vec4(u_edgeColor * edge, edge) + under * (1.0 - edge);
  if (color.a < 0.002) discard;
}`;
