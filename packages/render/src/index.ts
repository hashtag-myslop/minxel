/**
 * @minxel/render: draws minxel documents with WebGL2.
 *
 * - `Renderer`: keeps a GPU copy of a document in sync and draws it.
 * - `Viewport`: zoom, pan and rotation, plus screen ↔ document conversion.
 *
 * Usage:
 *
 * ```ts
 * const renderer = new Renderer(canvas, doc);
 * renderer.fitToView();
 * const loop = () => { renderer.frame(); requestAnimationFrame(loop); };
 * loop();
 * ```
 */
export { type CanvasStyle, DARK_CANVAS, LIGHT_CANVAS } from "./canvas-style";
export {
  maxTextureSide,
  Renderer,
  type RendererOptions,
  type RenderLayer,
  type RenderSource,
} from "./renderer";
export {
  type FitOptions,
  fitScale,
  fitState,
  interpolateView,
  MAX_SCALE,
  MIN_SCALE,
  nearestQuarterTurn,
  type Point,
  type Size,
  SNAP_MIN_ZOOM_OUT,
  shouldSnapToFit,
  Viewport,
  type ViewState,
  WHOLE_ZOOM_TOLERANCE,
  wholeZoomBelow,
} from "./viewport";
