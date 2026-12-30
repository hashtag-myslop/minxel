/**
 * Renderer: draws a minxel document onto a canvas with WebGL2.
 *
 * ## How it works
 *
 * The GPU keeps its own copy of the document:
 * - **one texture per layer**, holding palette indices (1 byte per pixel, the
 *   "R8UI" format: one unsigned 8-bit integer channel)
 * - **one 256×1 palette texture**, holding RGBA colors
 *
 * Each frame draws the visible layers bottom to top. For every screen pixel, a
 * small GPU program (the fragment shader) reads the palette index from the
 * layer texture and looks its color up in the palette texture. Index 0
 * (transparent) is skipped, letting lower layers show through. So **recoloring
 * the palette means re-uploading 1 KB**, and the whole image changes on the
 * next frame without touching any layer data.
 *
 * ## Keeping the GPU copy current
 *
 * `frame()` asks the document what changed since last time
 * (`paletteVersion`, `layersVersion`, `takeDirtyTiles`) and uploads only that.
 * A stroke typically touches a few 64×64 tiles, so a frame uploads a few KB.
 * Tile bytes are read straight out of the engine's memory (`tileView`), with
 * no copying on the JS side.
 *
 * ## Pull, not push
 *
 * The document never calls the renderer. The host calls `frame()` once per
 * animation frame, and the renderer pulls what it needs. That keeps the
 * dependency one-way: the engine knows nothing about rendering.
 */
import { TILE_SIZE } from "@minxel/core";
import {
  type CanvasStyle,
  FRAME_SHADER,
  FRAME_VERTEX,
  FULLSCREEN_VERTEX,
  LIGHT_CANVAS,
  rgb,
  shadowReach,
  WORKSPACE_SHADER,
} from "./canvas-style";
import {
  fitState,
  interpolateView,
  nearestQuarterTurn,
  type Point,
  type Size,
  shouldSnapToFit,
  Viewport,
  type ViewState,
} from "./viewport";

/** How long view animations (e.g. snapping to fit) take, in milliseconds. */
const ANIMATION_MS = 220;

/** A view animation in progress. See `animateTo`. */
interface ViewAnimation {
  from: ViewState;
  to: ViewState;
  startTime: number;
  /** The viewport version right after our last step. If it differs, someone else moved the view. */
  version: number;
}

/**
 * What the renderer needs from a document. `MinxelDocument` from
 * @minxel/core already fits this shape. Depending on an interface instead of
 * the class keeps the renderer testable and swappable.
 */
export interface RenderSource {
  readonly width: number;
  readonly height: number;
  /**
   * Bottom layer first. `shown`: whether it shows (it and its group are
   * visible). `group`: a layer group, which has no pixels: nothing to draw.
   */
  layers(): readonly RenderLayer[];
  readonly layersVersion: number;
  readonly paletteVersion: number;
  /**
   * 256 RGBA entries (1024 bytes), one per palette index. Alpha matters:
   * an entry with alpha 0 is drawn as transparent (index 0, missing slots,
   * colors replaced by transparency); every other entry should be opaque.
   */
  paletteRgba(): Uint8Array<ArrayBuffer>;
  takeDirtyTiles(): readonly { readonly layerId: number; readonly tile: number }[];
  /** A tile's 4096 index bytes, or undefined if all transparent. */
  tileView(layerId: number, tile: number): Uint8Array<ArrayBuffer> | undefined;
  /**
   * The selection, if the source has one: bumped whenever it changes, and
   * one byte per document pixel (non-zero: selected), rows top to bottom,
   * or null for nothing selected. Shown as marching ants around it and a
   * dark wash over the rest (`SELECTION_SHADER`).
   */
  readonly selectionVersion?: number;
  selectionMask?(): Uint8Array | null;
  /**
   * While true, the selection isn't drawn: it's moving with a transform,
   * whose host draws its own box (it lands where the pixels do on commit).
   */
  readonly isTransforming?: boolean;
}

/** A layer as the renderer sees it (see `RenderSource.layers`). */
export interface RenderLayer {
  readonly id: number;
  readonly shown: boolean;
  readonly group: boolean;
}

export interface RendererOptions {
  /**
   * How the canvas sits on the workspace (checkerboard, sheet, edge,
   * shadows). Default: the light theme, `LIGHT_CANVAS`. See `Renderer.canvasStyle`.
   */
  canvas?: CanvasStyle;
  /** Show the pixel grid when zoomed in far (default true). See `Renderer.grid`. */
  grid?: boolean;
}

/**
 * The pixel grid fades in between these zoom levels (screen pixels per
 * document pixel): invisible below the first, full strength from the second.
 * Below about 6×, lines one pixel apart would crowd the drawing.
 */
const GRID_FADE_IN: readonly [number, number] = [6, 10];
/** The grid's opacity at full strength: present but quiet. */
const GRID_OPACITY = 0.35;

// ----- shaders ---------------------------------------------------------------
// GLSL ES 3.00: the shading language of WebGL2. A vertex shader runs once per
// corner and decides where it lands on screen. A fragment shader runs once
// per covered screen pixel and decides its color.

/**
 * Draws the document rectangle. It needs no vertex buffer: the four corners
 * are computed from `gl_VertexID` (0–3) as (0,0), (1,0), (0,1), (1,1), then
 * scaled to the document's size and moved by the viewport matrix.
 */
const VERTEX_SHADER = `#version 300 es
uniform mat3 u_matrix;   // document pixels → clip space (from Viewport)
uniform vec2 u_docSize;  // document width and height in pixels
out vec2 v_doc;          // this corner's document position, passed on

void main() {
  vec2 corner = vec2(gl_VertexID & 1, gl_VertexID >> 1);
  v_doc = corner * u_docSize;
  gl_Position = vec4((u_matrix * vec3(v_doc, 1.0)).xy, 0.0, 1.0);
}`;

/**
 * One layer: index → palette color. `v_doc` arrives interpolated, i.e. the
 * document position under this screen pixel. Flooring it gives the document
 * pixel, and `texelFetch` reads exactly that texel with no filtering or
 * blending, which keeps pixels hard-edged at any zoom.
 */
const LAYER_SHADER = `#version 300 es
precision highp float;
precision highp usampler2D;  // "u": unsigned-integer texture

uniform usampler2D u_indices;  // the layer: one palette index per pixel
uniform sampler2D u_palette;   // 256×1 RGBA
in vec2 v_doc;
out vec4 color;

void main() {
  ivec2 size = textureSize(u_indices, 0);
  ivec2 pixel = clamp(ivec2(floor(v_doc)), ivec2(0), size - 1);
  uint index = texelFetch(u_indices, pixel, 0).r;
  if (index == 0u) discard;  // transparent: leave what's underneath
  color = texelFetch(u_palette, ivec2(int(index), 0), 0);
  // A color replaced by transparency has alpha 0 in the palette: also
  // transparent. (Every other entry is fully opaque.)
  if (color.a == 0.0) discard;
}`;

/**
 * Drawn over the layers at high zoom: a line along every document pixel
 * edge, for pixel art, one screen pixel wide.
 *
 * Each screen pixel works out how far it lies past the last document pixel
 * edge (to its left, and above), in screen pixels: its position within the
 * document pixel times the zoom (screen pixels per document pixel, passed
 * in exactly, per axis). The screen pixel whose center lies in a window one
 * pixel wide past the edge draws. Because the view is a similarity
 * transform (zoom, turn, move), that distance doesn't depend on rotation.
 *
 * **Why the window starts 0.1 px past the edge.** Screen pixel centers sit
 * exactly one pixel apart, so a window exactly one pixel wide can have a
 * center on *both* ends, and then rounding decides: the line doubles or
 * vanishes. That happens when edges fall on whole or half screen pixels,
 * which is exactly what whole-number zooms and fit-to-view produce. Shifted
 * by an odd fraction (0.1 px), the window's ends land on centers only for
 * edges at .4 or .6 of a screen pixel, which those views don't produce.
 * The shift is invisible.
 *
 * The document's right and bottom edges have no pixel past them, so their
 * lines are drawn from the inside (0.1 to 1.1 px in). The color is a mid-
 * gray at partial opacity: visible over light and dark colors, faint over
 * mid-tones.
 */
const GRID_SHADER = `#version 300 es
precision highp float;
uniform float u_opacity;
uniform vec2 u_pxPerDoc;  // screen (device) pixels per document pixel, x and y
uniform vec2 u_docSize;
in vec2 v_doc;
out vec4 color;

const float SHIFT = 0.1;  // screen pixels; see above

void main() {
  vec2 past = fract(v_doc - SHIFT / u_pxPerDoc) * u_pxPerDoc;
  vec2 toEnd = (u_docSize - v_doc) * u_pxPerDoc;
  bool inner = min(past.x, past.y) < 1.0;
  bool rightEdge = toEnd.x > SHIFT && toEnd.x <= 1.0 + SHIFT;
  bool bottomEdge = toEnd.y > SHIFT && toEnd.y <= 1.0 + SHIFT;
  if (!(inner || rightEdge || bottomEdge)) discard;
  color = vec4(0.5, 0.5, 0.5, u_opacity);
}`;

/**
 * The selection, over everything: a dark wash over the unselected part of
 * the document, and "marching ants" along its edge (owner, 2026-12-30:
 * "typical crawling ants, with thin dark overlay on unselected items").
 *
 * **The edge**, one screen pixel wide at any zoom or turn: `dFdx(v_doc)`
 * and `dFdy(v_doc)` are how far one screen pixel to the right, and one
 * down, reach in the document. A screen pixel is on the edge if the mask
 * under it differs from the mask one screen pixel right or down: each
 * edge between selected and unselected document pixels is crossed by
 * exactly one such step, so the line is one pixel wide, never two. The
 * left and top of the document have nothing drawn past them (this pass
 * covers the document only), so a selected pixel there whose step left or
 * up leaves the document is an edge too.
 *
 * **The ants**: dashes of black and white along diagonals of the screen,
 * 4 CSS pixels each, shifted by `u_phase` as time passes so they crawl:
 * a quarter dash a step, so the pattern (two dashes long) comes round
 * every 8 steps. (A whole dash a step would just swap black and white:
 * a blink, not a crawl.)
 */
const SELECTION_SHADER = `#version 300 es
precision highp float;
precision highp usampler2D;
uniform usampler2D u_mask;  // non-zero: selected
uniform vec2 u_docSize;
uniform float u_dash;       // dash length, screen (device) pixels
uniform float u_phase;      // how far the ants have crawled, in dashes
in vec2 v_doc;
out vec4 color;

bool outside(vec2 p) {
  return p.x < 0.0 || p.y < 0.0 || p.x >= u_docSize.x || p.y >= u_docSize.y;
}

bool selected(vec2 p) {
  if (outside(p)) return false;
  return texelFetch(u_mask, ivec2(floor(p)), 0).r != 0u;
}

void main() {
  vec2 dx = dFdx(v_doc);
  vec2 dy = dFdy(v_doc);
  bool here = selected(v_doc);
  bool edge = here != selected(v_doc + dx) || here != selected(v_doc + dy)
    || (here && (outside(v_doc - dx) || outside(v_doc - dy)));
  if (edge) {
    float dash = floor((gl_FragCoord.x + gl_FragCoord.y) / u_dash + u_phase);
    color = mod(dash, 2.0) < 1.0 ? vec4(0.0, 0.0, 0.0, 1.0) : vec4(1.0);
  } else if (!here) {
    color = vec4(0.0, 0.0, 0.0, 0.22);  // the wash: dimmed, still readable
  } else {
    discard;
  }
}`;

/** How long the ants take to crawl a quarter dash, in milliseconds. */
const ANT_STEP_MS = 60;

/** Uploaded for tiles that have become empty: 4096 zeros. */
const EMPTY_TILE = new Uint8Array(TILE_SIZE * TILE_SIZE);

interface Program {
  program: WebGLProgram;
  matrix: WebGLUniformLocation | null;
  docSize: WebGLUniformLocation | null;
  /** Other uniforms, looked up once on first use (see `#uniform`). */
  uniforms: Map<string, WebGLUniformLocation | null>;
}

export class Renderer {
  /** Zoom, pan and rotation. Change it freely; the next frame picks it up. */
  readonly viewport = new Viewport();

  #canvas: HTMLCanvasElement;
  #source: RenderSource;
  #gl: WebGL2RenderingContext;
  #canvasStyle: CanvasStyle;

  // GPU resources. Recreated if the browser loses the WebGL context.
  #layerProgram!: Program;
  #workspaceProgram!: Program;
  #frameProgram!: Program;
  #gridProgram!: Program;
  #selectionProgram!: Program;
  #paletteTexture!: WebGLTexture;
  /** The selection's mask, or null for nothing selected. */
  #selectionTexture: WebGLTexture | null = null;
  #layerTextures = new Map<number, WebGLTexture>();

  // What the GPU copy currently reflects. -1 = "never synced".
  #paletteVersion = -1;
  #layersVersion = -1;
  #selectionVersion = -1;
  #layers: readonly RenderLayer[] = [];
  /** The ants' step last drawn (see `ANT_STEP_MS`). */
  #antPhase = 0;
  /** `source.isTransforming` as last drawn. */
  #transforming = false;

  // Whether the screen needs redrawing.
  #viewportVersion = -1;
  #dirty = true;
  #contextLost = false;
  #animation: ViewAnimation | null = null;
  #grid: boolean;
  #vertexArray!: WebGLVertexArrayObject;
  #disposed = false;

  constructor(canvas: HTMLCanvasElement, source: RenderSource, options: RendererOptions = {}) {
    const gl = canvas.getContext("webgl2", {
      antialias: false, // hard pixels
      alpha: false, // the canvas itself is opaque, which composites faster
      depth: false, // 2D only: no depth buffer needed
      preserveDrawingBuffer: false, // we redraw whole frames
    });
    if (!gl) throw new Error("WebGL2 is not available");
    this.#canvas = canvas;
    this.#source = source;
    this.#gl = gl;
    this.#canvasStyle = options.canvas ?? LIGHT_CANVAS;
    this.#grid = options.grid ?? true;

    // Each layer is one texture the size of the whole document. WebGL2 only
    // guarantees textures up to 2048 px, and some GPUs stop at 4096, below
    // minxel's 8192 limit. Without this check an oversized layer would fail
    // silently and render blank.
    const maxSize = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    if (source.width > maxSize || source.height > maxSize) {
      throw new Error(
        `document is ${source.width}×${source.height}, but this GPU's textures are limited to ${maxSize}×${maxSize}`,
      );
    }

    // The browser may take the GPU away (e.g. iPad Safari when the tab is in
    // the background) and give it back later, with every resource gone.
    // preventDefault() asks for it to be restored; then we rebuild everything.
    canvas.addEventListener("webglcontextlost", this.#onContextLost);
    canvas.addEventListener("webglcontextrestored", this.#onContextRestored);

    this.#createResources();
  }

  /** Document pixel under a pointer event's position (fractional). */
  screenToDoc(clientX: number, clientY: number): Point {
    return this.viewport.toDoc(this.clientToView(clientX, clientY));
  }

  /** Page coordinates (e.g. `PointerEvent.clientX/Y`) → canvas-local CSS pixels. */
  clientToView(clientX: number, clientY: number): Point {
    const rect = this.#canvas.getBoundingClientRect();
    return { x: clientX - rect.left, y: clientY - rect.top };
  }

  /**
   * Fit the whole document in the canvas, at the quarter turn nearest the
   * current rotation, centered (or near `focus`, if given). Animated unless
   * `instant`.
   */
  fitToView(instant = false, focus?: Point): void {
    const target = this.#fitState(focus ?? this.#viewCenter());
    if (instant) {
      this.#animation = null;
      this.viewport.setState(target);
    } else {
      this.animateTo(target);
    }
  }

  /**
   * If a gesture zoomed out far enough that the whole document would fit on
   * screen, glide to the fitted view. Call when a zoom gesture ends: pinching
   * out past "fit" snaps to it (as in Procreate), so no fit button is needed.
   *
   * - `startScale`: the zoom when the gesture began. If given, only a
   *   deliberate zoom-out (by `SNAP_MIN_ZOOM_OUT` or more) snaps, so panning
   *   or twisting while already fitted leaves the view where it was put.
   *   Omit it for a gesture that interrupted a snap glide (see `isAnimating`):
   *   the glide's start zoom isn't a meaningful baseline, and the user should
   *   still end up fitted.
   * - `focus`: where the fitted document should land (e.g. where the pinch
   *   ended). Default: where the document's center is now. It moves only as
   *   far as needed to keep the whole document on screen.
   *
   * The fitted view keeps the nearest quarter turn and rounds to a
   * whole-number zoom if one is close. Returns whether it snapped.
   */
  snapToFitIfZoomedOut(gesture: { startScale?: number; focus?: Point } = {}): boolean {
    const { startScale, focus } = gesture;
    const rotation = nearestQuarterTurn(this.viewport.rotation);
    const snap = shouldSnapToFit(this.viewport.scale, this.#docSize(), this.#viewSize(), {
      rotation,
      startScale,
    });
    if (!snap) return false;
    const docCenter = this.viewport.toScreen({
      x: this.#source.width / 2,
      y: this.#source.height / 2,
    });
    this.animateTo(this.#fitState(focus ?? docCenter));
    return true;
  }

  /**
   * Whether a view animation (such as a snap-to-fit glide) is in progress.
   * Input code checks this when a gesture starts: grabbing the canvas
   * cancels the glide, and that gesture should then be allowed to snap
   * without the usual zoom-out test.
   */
  get isAnimating(): boolean {
    return this.#animation !== null;
  }

  /**
   * Glide smoothly to a view over a fraction of a second. Any other change to
   * the viewport meanwhile (e.g. the user grabbing the canvas again) cancels
   * the animation, so the user is never fought for control.
   */
  animateTo(target: ViewState): void {
    this.#animation = {
      from: this.viewport.state,
      to: target,
      startTime: performance.now(),
      version: this.viewport.version,
    };
  }

  #fitState(focus: Point): ViewState {
    return fitState(this.#docSize(), this.#viewSize(), {
      rotation: nearestQuarterTurn(this.viewport.rotation),
      focus,
      wholeZoom: true,
    });
  }

  #docSize(): Size {
    return { width: this.#source.width, height: this.#source.height };
  }

  #viewSize(): Size {
    return { width: this.#canvas.clientWidth, height: this.#canvas.clientHeight };
  }

  #viewCenter(): Point {
    return { x: this.#canvas.clientWidth / 2, y: this.#canvas.clientHeight / 2 };
  }

  /** Advance the view animation, if any, by one frame. */
  #stepAnimation(): void {
    const a = this.#animation;
    if (!a) return;
    if (this.viewport.version !== a.version) {
      this.#animation = null; // someone else moved the view: they win
      return;
    }
    const t = Math.min(1, (performance.now() - a.startTime) / ANIMATION_MS);
    // Ease out: fast at first, settling gently at the end.
    const eased = 1 - (1 - t) ** 3;
    const center = { x: this.#source.width / 2, y: this.#source.height / 2 };
    // On the last step, land exactly on the target rather than on an
    // interpolated value that floating-point rounding may leave a hair off.
    this.viewport.setState(t === 1 ? a.to : interpolateView(a.from, a.to, eased, center));
    a.version = this.viewport.version;
    if (t === 1) this.#animation = null;
  }

  /**
   * Call once per animation frame. Uploads whatever changed in the document
   * and redraws, but only if something changed: the document, the view, or
   * the canvas size. An idle frame costs almost nothing.
   */
  frame(): void {
    if (this.#contextLost || this.#disposed) return;
    this.#stepAnimation();
    this.#resizeIfNeeded();
    this.#sync();
    // The ants crawl: a new step redraws (only while they show).
    if (this.#showsSelection()) {
      const phase = Math.floor(performance.now() / ANT_STEP_MS);
      if (phase !== this.#antPhase) {
        this.#antPhase = phase;
        this.#dirty = true;
      }
    }
    if (this.#dirty || this.viewport.version !== this.#viewportVersion) {
      this.#draw();
      this.#dirty = false;
      this.#viewportVersion = this.viewport.version;
    }
  }

  /**
   * Whether the pixel grid shows when zoomed in far (it fades in from 6×
   * to 10×). A display aid only: it never touches the document.
   */
  get grid(): boolean {
    return this.#grid;
  }

  set grid(on: boolean) {
    if (on !== this.#grid) this.#dirty = true;
    this.#grid = on;
  }

  /**
   * How the canvas sits on the workspace (see canvas-style.ts). Set it to
   * change themes; the next frame redraws.
   */
  get canvasStyle(): CanvasStyle {
    return this.#canvasStyle;
  }

  set canvasStyle(style: CanvasStyle) {
    this.#canvasStyle = style;
    this.#dirty = true;
  }

  /** Release GPU resources and listeners. The renderer is unusable afterwards. */
  dispose(): void {
    this.#disposed = true;
    this.#canvas.removeEventListener("webglcontextlost", this.#onContextLost);
    this.#canvas.removeEventListener("webglcontextrestored", this.#onContextRestored);
    this.#deleteResources();
  }

  // ----- syncing the GPU copy ------------------------------------------------

  #sync(): void {
    const gl = this.#gl;
    const source = this.#source;

    if (source.paletteVersion !== this.#paletteVersion) {
      gl.bindTexture(gl.TEXTURE_2D, this.#paletteTexture);
      gl.texSubImage2D(
        gl.TEXTURE_2D,
        0,
        0,
        0,
        256,
        1,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        source.paletteRgba(),
      );
      this.#paletteVersion = source.paletteVersion;
      this.#dirty = true;
    }

    if (source.layersVersion !== this.#layersVersion) {
      // (Groups have no pixels: no texture, and nothing to draw.)
      this.#layers = source.layers().filter((l) => !l.group);
      const current = new Set(this.#layers.map((l) => l.id));
      // Layers that are gone (deleted, or their add undone): free their textures.
      for (const [id, texture] of this.#layerTextures) {
        if (!current.has(id)) {
          gl.deleteTexture(texture);
          this.#layerTextures.delete(id);
        }
      }
      // Layers that are new to us (added, or restored by undo): upload in full.
      for (const id of current) {
        if (!this.#layerTextures.has(id)) this.#layerTextures.set(id, this.#createLayerTexture(id));
      }
      this.#layersVersion = source.layersVersion;
      this.#dirty = true;
    }

    const selectionVersion = source.selectionVersion ?? -1;
    if (selectionVersion !== this.#selectionVersion) {
      this.#uploadSelection(source.selectionMask?.() ?? null);
      this.#selectionVersion = selectionVersion;
      this.#dirty = true;
    }
    // (Drawn or not, transforming switches it: redraw when that changes.)
    if ((source.isTransforming ?? false) !== this.#transforming) {
      this.#transforming = source.isTransforming ?? false;
      this.#dirty = true;
    }

    const changed = source.takeDirtyTiles();
    for (const { layerId, tile } of changed) {
      const texture = this.#layerTextures.get(layerId);
      if (texture) this.#uploadTile(texture, layerId, tile);
    }
    if (changed.length > 0) this.#dirty = true;
  }

  /** A new index texture for a layer, with all its non-empty tiles uploaded. */
  #createLayerTexture(layerId: number): WebGLTexture {
    const gl = this.#gl;
    const texture = this.#createTexture();
    // R8UI with null data: WebGL fills it with zeros (all transparent), so
    // only non-empty tiles need uploading.
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.R8UI,
      this.#source.width,
      this.#source.height,
      0,
      gl.RED_INTEGER,
      gl.UNSIGNED_BYTE,
      null,
    );
    const count = this.#tilesAcross() * Math.ceil(this.#source.height / TILE_SIZE);
    for (let tile = 0; tile < count; tile++) {
      if (this.#source.tileView(layerId, tile)) this.#uploadTile(texture, layerId, tile);
    }
    return texture;
  }

  /** Copy one tile's bytes into its spot in the layer texture. */
  #uploadTile(texture: WebGLTexture, layerId: number, tile: number): void {
    const gl = this.#gl;
    const across = this.#tilesAcross();
    const x = (tile % across) * TILE_SIZE;
    const y = Math.floor(tile / across) * TILE_SIZE;
    // Tiles on the right and bottom edges can hang off the canvas: only the
    // part inside the texture is uploaded.
    const w = Math.min(TILE_SIZE, this.#source.width - x);
    const h = Math.min(TILE_SIZE, this.#source.height - y);
    // Fetch the view last, just before use: it's only valid until the engine
    // is next called.
    const bytes = this.#source.tileView(layerId, tile) ?? EMPTY_TILE;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    // The tile's rows are 64 bytes apart even when we upload fewer columns.
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, TILE_SIZE);
    gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, w, h, gl.RED_INTEGER, gl.UNSIGNED_BYTE, bytes);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
  }

  /** Replace the selection's texture with `mask` (null: none). */
  #uploadSelection(mask: Uint8Array | null): void {
    const gl = this.#gl;
    if (this.#selectionTexture) gl.deleteTexture(this.#selectionTexture);
    this.#selectionTexture = null;
    if (!mask) return;
    const { width, height } = this.#source;
    if (mask.length !== width * height) return; // not this document's: ignore
    this.#selectionTexture = this.#createTexture();
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.R8UI,
      width,
      height,
      0,
      gl.RED_INTEGER,
      gl.UNSIGNED_BYTE,
      mask,
    );
  }

  /** Whether the selection is drawn now. */
  #showsSelection(): boolean {
    return this.#selectionTexture !== null && !this.#transforming;
  }

  #tilesAcross(): number {
    return Math.ceil(this.#source.width / TILE_SIZE);
  }

  // ----- drawing --------------------------------------------------------------

  #draw(): void {
    const gl = this.#gl;
    const { clientWidth, clientHeight } = this.#canvas;
    gl.viewport(0, 0, this.#canvas.width, this.#canvas.height);

    const matrix = this.viewport.clipMatrix(clientWidth, clientHeight);
    const docSize = [this.#source.width, this.#source.height] as const;
    const style = this.#canvasStyle;
    // Screen (device) pixels per CSS pixel, per axis (#resizeIfNeeded rounds
    // the canvas's width and height separately), and per document pixel.
    const devicePerCss = [
      this.#canvas.width / Math.max(1, clientWidth),
      this.#canvas.height / Math.max(1, clientHeight),
    ] as const;
    const scale = this.viewport.scale;
    const pxPerDoc = [scale * devicePerCss[0], scale * devicePerCss[1]] as const;

    // 1. The workspace: the checkerboard (meaning "transparent") everywhere,
    //    fixed to the screen. It covers every pixel, so no clear is needed.
    gl.useProgram(this.#workspaceProgram.program);
    gl.uniform1f(
      this.#uniform(this.#workspaceProgram, "u_cell"),
      style.checker.size * devicePerCss[0],
    );
    gl.uniform3f(this.#uniform(this.#workspaceProgram, "u_light"), ...rgb(style.checker.light));
    gl.uniform3f(this.#uniform(this.#workspaceProgram, "u_dark"), ...rgb(style.checker.dark));
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);

    // 2. The canvas: its sheet, edge and shadows, blended over the
    //    workspace (premultiplied alpha). Drawn on the document rectangle
    //    grown by the shadows' reach.
    const frame = this.#frameProgram;
    this.#useProgram(frame, matrix, docSize);
    gl.uniform1f(
      this.#uniform(frame, "u_margin"),
      (shadowReach(style) * devicePerCss[0]) / pxPerDoc[0],
    );
    gl.uniform2f(this.#uniform(frame, "u_pxPerDoc"), ...pxPerDoc);
    gl.uniform3f(this.#uniform(frame, "u_sheetColor"), ...rgb(style.sheet.color));
    gl.uniform3f(
      this.#uniform(frame, "u_sheet"),
      style.sheet.peak,
      style.sheet.corner,
      style.sheet.base,
    );
    gl.uniform3f(this.#uniform(frame, "u_edgeColor"), ...rgb(style.edge.color));
    gl.uniform1f(this.#uniform(frame, "u_edgeWidth"), style.edge.width * devicePerCss[0]);
    for (const [i, name] of ["u_shadow0", "u_shadow1"].entries()) {
      const shadow = style.shadows[i];
      const d = devicePerCss[0];
      gl.uniform4f(
        this.#uniform(frame, name),
        (shadow?.blur ?? 0) * d,
        (shadow?.offsetY ?? 0) * d,
        shadow?.alpha ?? 0,
        0,
      );
    }
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    gl.disable(gl.BLEND);

    // 3. Each visible layer on top. Layer pixels are either opaque or
    //    discarded, so no blending is needed: later draws simply overwrite
    //    earlier ones.
    this.#useProgram(this.#layerProgram, matrix, docSize);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.#paletteTexture);
    gl.activeTexture(gl.TEXTURE0);
    for (const layer of this.#layers) {
      const texture = this.#layerTextures.get(layer.id);
      if (!layer.shown || !texture) continue;
      gl.bindTexture(gl.TEXTURE_2D, texture);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }

    // The grid, blended over the layers, once zoomed in far enough.
    const [start, full] = GRID_FADE_IN;
    const fade = Math.min(1, Math.max(0, (this.viewport.scale - start) / (full - start)));
    if (this.#grid && fade > 0) {
      this.#useProgram(this.#gridProgram, matrix, docSize);
      gl.uniform1f(this.#uniform(this.#gridProgram, "u_opacity"), GRID_OPACITY * fade);
      gl.uniform2f(this.#uniform(this.#gridProgram, "u_pxPerDoc"), ...pxPerDoc);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.disable(gl.BLEND);
    }

    // The selection last, over everything (see `SELECTION_SHADER`).
    if (this.#showsSelection()) {
      const p = this.#selectionProgram;
      this.#useProgram(p, matrix, docSize);
      gl.uniform1f(this.#uniform(p, "u_dash"), 4 * devicePerCss[0]);
      gl.uniform1f(this.#uniform(p, "u_phase"), (this.#antPhase % 8) / 4);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.#selectionTexture);
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
      gl.disable(gl.BLEND);
    }
  }

  #useProgram(p: Program, matrix: Float32Array, docSize: readonly [number, number]): void {
    const gl = this.#gl;
    gl.useProgram(p.program);
    gl.uniformMatrix3fv(p.matrix, false, matrix);
    gl.uniform2f(p.docSize, docSize[0], docSize[1]);
  }

  /** A uniform's location in `p`, looked up once. */
  #uniform(p: Program, name: string): WebGLUniformLocation | null {
    if (!p.uniforms.has(name)) p.uniforms.set(name, this.#gl.getUniformLocation(p.program, name));
    return p.uniforms.get(name) ?? null;
  }

  /** Match the canvas's pixel buffer to its on-screen size × device pixel ratio. */
  #resizeIfNeeded(): void {
    const dpr = window.devicePixelRatio || 1;
    const width = Math.max(1, Math.round(this.#canvas.clientWidth * dpr));
    const height = Math.max(1, Math.round(this.#canvas.clientHeight * dpr));
    if (this.#canvas.width !== width || this.#canvas.height !== height) {
      this.#canvas.width = width;
      this.#canvas.height = height;
      this.#dirty = true;
    }
  }

  // ----- GPU resources --------------------------------------------------------

  #createResources(): void {
    const gl = this.#gl;
    this.#layerProgram = this.#createProgram(LAYER_SHADER);
    this.#workspaceProgram = this.#createProgram(WORKSPACE_SHADER, FULLSCREEN_VERTEX);
    this.#frameProgram = this.#createProgram(FRAME_SHADER, FRAME_VERTEX);
    this.#gridProgram = this.#createProgram(GRID_SHADER);
    this.#selectionProgram = this.#createProgram(SELECTION_SHADER);
    // (Its mask is on unit 0, as a layer's is: the default.)
    // Texture units: the layer always on unit 0, the palette on unit 1.
    gl.useProgram(this.#layerProgram.program);
    gl.uniform1i(gl.getUniformLocation(this.#layerProgram.program, "u_indices"), 0);
    gl.uniform1i(gl.getUniformLocation(this.#layerProgram.program, "u_palette"), 1);

    this.#paletteTexture = this.#createTexture();
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, 256, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);

    // Index bytes are tightly packed: rows aren't padded to 4-byte boundaries.
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
    // WebGL2 wants a vertex array object bound, even with no vertex buffers.
    // (Recreated after a context loss, since every GL object dies with the context.)
    this.#vertexArray = gl.createVertexArray();
    gl.bindVertexArray(this.#vertexArray);

    // Force a full upload on the next frame.
    this.#paletteVersion = -1;
    this.#layersVersion = -1;
    this.#layerTextures.clear();
    this.#selectionVersion = -1;
    this.#selectionTexture = null;
    this.#dirty = true;
  }

  #deleteResources(): void {
    const gl = this.#gl;
    for (const texture of this.#layerTextures.values()) gl.deleteTexture(texture);
    this.#layerTextures.clear();
    gl.deleteTexture(this.#paletteTexture);
    gl.deleteProgram(this.#layerProgram.program);
    gl.deleteProgram(this.#workspaceProgram.program);
    gl.deleteProgram(this.#frameProgram.program);
    gl.deleteProgram(this.#gridProgram.program);
    gl.deleteProgram(this.#selectionProgram.program);
    if (this.#selectionTexture) gl.deleteTexture(this.#selectionTexture);
    this.#selectionTexture = null;
    gl.deleteVertexArray(this.#vertexArray);
  }

  /** A texture with nearest-neighbor sampling, bound and ready for data. */
  #createTexture(): WebGLTexture {
    const gl = this.#gl;
    const texture = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, texture);
    // Integer textures must use NEAREST; for the palette it's what we want too.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return texture;
  }

  #createProgram(fragmentSource: string, vertexSource = VERTEX_SHADER): Program {
    const gl = this.#gl;
    const program = gl.createProgram();
    gl.attachShader(program, this.#compile(gl.VERTEX_SHADER, vertexSource));
    gl.attachShader(program, this.#compile(gl.FRAGMENT_SHADER, fragmentSource));
    gl.linkProgram(program);
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(`shader link failed: ${gl.getProgramInfoLog(program)}`);
    }
    return {
      program,
      matrix: gl.getUniformLocation(program, "u_matrix"),
      docSize: gl.getUniformLocation(program, "u_docSize"),
      uniforms: new Map(),
    };
  }

  #compile(type: GLenum, source: string): WebGLShader {
    const gl = this.#gl;
    const shader = gl.createShader(type);
    if (!shader) throw new Error("could not create shader");
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      throw new Error(`shader compile failed: ${gl.getShaderInfoLog(shader)}`);
    }
    return shader;
  }

  // Arrow functions as fields, so `this` is the renderer when the browser
  // calls them as event listeners, and the same function can be removed later.
  #onContextLost = (event: Event): void => {
    event.preventDefault();
    this.#contextLost = true;
  };

  #onContextRestored = (): void => {
    this.#contextLost = false;
    this.#createResources();
  };
}

/**
 * The longest document side this device's GPU can draw: its largest
 * texture (each layer is one texture the whole document's size; the
 * `Renderer` refuses anything bigger). For hosts offering canvas sizes,
 * so they never offer one that can't be shown. Asks a throwaway WebGL2
 * context, then gives it back; 2048 (WebGL2's guaranteed minimum) if none
 * can be had.
 */
export function maxTextureSide(): number {
  const gl = document.createElement("canvas").getContext("webgl2");
  if (!gl) return 2048;
  const size = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
  // Browsers cap live contexts (about 16): free this one now.
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  return size;
}
