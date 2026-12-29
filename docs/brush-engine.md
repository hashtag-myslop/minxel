# Brush engine design

Living design doc for minxel's brush engine. It starts from the owner's notes
(kept privately in `passing_notes/brush_engine.md`) and adds the engineering
proposals needed to build it. Status legend as in `architecture.md`:
**Decided** · **Proposed** · **Open**.

---

## 1. Goals (owner)

- **Freeform brush tips.** Anything from a 2-point line to a circle, with a
  proper "round" brush so nobody needs a hundred-point polygon to get one.
  Bonus: round and sharp corners mixed on one tip, if it's cheap.
- **A transform "cage".** Design the tip, then bluntly scale (squash) and
  rotate it _within_ a cage; separately, rotate the whole brush as the
  drawing demands.
- **Brush textures.** A black-and-white bitmap (black = paint, white =
  nothing) applied in one of two ways:
  - **stamp**: each stamp applies a centered sample of the map, with
    rotation jitter and spacing, and either _distorts_ with the cage or
    _trims_ the texture to the tip;
  - **tile**: a continuous pattern anchored to the canvas (grids,
    screentone), with tile orientation (4 options for squares), a freeform
    wallpaper angle, and whole-number scaling; a "continuous mode" editor;
    hex and triangle tilings as a bonus.
- **Open to later**: opacity-like effects aren't targeted now, but the engine
  shouldn't rule them out.

## 2. Constraints from the rest of minxel (Decided)

- **Hard pixels, palette indices.** A stamp decides, per pixel, "painted or
  not"; painted pixels get the brush's palette index (0 = erase).
- **Deterministic.** Replaying the same stroke record through the same engine
  version must produce identical pixels on every device (history editing,
  sync; see `architecture.md` §2). So strokes are rasterized in the Rust core
  on the CPU, never on the GPU.
- **Strokes are edits.** One stroke = one `begin_edit`…`end_edit` = one undo
  step on the active layer's chain. A cancelled or no-op stroke leaves no
  trace.
- **Stroke records.** History keeps the raw input (samples) plus a snapshot of
  the brush and the engine version, for playback and history-based editing.

## 3. Pipeline (Proposed)

```
pen samples (TS: x, y, pressure, tilt, time)
  → batched into the engine            (one call per animation frame, not per sample)
  → path: smoothing + interpolation    (a curve through the samples, not straight segments)
  → stamp placement: spacing along the path, dynamics (pressure → size, …)
  → per stamp: tip footprint (shape × cage transform) ∧ texture mask
  → set covered pixels to the brush's palette index (through the layer edit)
```

Each stage is its own Rust module with its own tests. The renderer needs no
changes: stamps mark tiles dirty like any other edit.

## 4. Brush tips (Decided 2026-12-25: one universal model)

Concave tips (stars, V shapes, crescents) matter more to the owner than
rounding; mixed round and sharp corners are a bonus. One model covers both:

**A tip is a closed outline of points, each with a corner radius** (0 =
sharp). A radius rounds an outward corner off, or fills an inward corner
with a smooth curve. Self-intersecting outlines fill by the nonzero rule.
Degenerate tips still work: one point with a radius is a circle (the proper
round brush); two points are a line, or a capsule if they have radii.

**Cost:** rounded corners are turned into a fine polygon once per brush per
stroke, at a resolution suited to the brush's largest size in that stroke
(finer for bigger stamps, so curves never look faceted). Each stamp then
fills that polygon row by row (scanline filling), which costs about the same
as testing every pixel of a round brush. So the universal model doesn't need
a separate fast path.

## 5. The transform cage (Decided)

Transforms applied to the designed tip, in order:

1. **inner rotation**: rotate the tip _inside_ the cage;
2. **squash**: scale the cage's width and height independently (the old
   minxel's ratio);
3. **brush rotation**: rotate the whole cage, set live by the user (§8);
4. **size**: uniform scale (brush size × pressure dynamics).

Both rotations are needed for full flexibility: because squash comes after
inner rotation, rotating the tip inside a squashed cage produces shapes that
brush rotation alone can't.

## 6. Textures (Decided: sizes, storage and modes, 2026-12-27)

A texture is a bitmap of up to **512×512** (default **128×128**). Color comes
from the palette, so a texture is a **mask**: a pixel is painted only if it's
inside the tip footprint _and_ the texture says paint there.

**Texels are bytes, not bits**: 0 = no paint, 1 = paint with the brush's
color, other values reserved. That keeps **multi-color textures** possible
later at almost no cost (a 512×512 texture is 256 KB). Because brushes are
app-level and palettes belong to documents, extra colors would map to the
brush's _color slots_, chosen when drawing, not to fixed palette indices.

- **Stamp mode**: the texture is sampled in the stamp's frame.
  - _distort_: texture coordinates follow the whole cage transform, so
    squashing squashes the texture;
  - _trim_: the texture keeps its pixel scale and the tip cuts a window out
    of it;
  - rotation jitter: a per-stamp random rotation from a seeded generator (see
    §7); spacing as in §8.
- **Tile mode**: texture coordinates come from the _canvas_ position, so the
  pattern stays put while the brush reveals it (screentone). Tile
  orientation, wallpaper angle and whole-number scale transform the canvas →
  texture lookup. Hex and triangle tilings are different lookup functions
  over the same bitmap.

**Decided (owner, 2026-12-27):**

- **Bytes, not bits** (confirmed): the 8× size only shows at the library's
  storage, never at painting speed, and compressing on save would erase it;
  the room for multi-color textures is worth it.
- **Orientation.** The tip's _inner_ rotation turns the tip and leaves the
  texture alone (so it changes the shape the texture is cut into); the
  _brush_ rotation (the side bar's slider, live per sample) turns the whole
  assembly, texture included. In tile mode the pattern belongs to the
  canvas and doesn't turn with the brush (its own angle comes with the
  freeform wallpaper angle). Quarter turns of a texture are an editor
  operation (rotate the bitmap 90°), which also covers the "4 tile
  orientations", and also a per-brush setting in every mode (`turns`;
  owner, 2026-12-27: redundant with the editor's, on purpose, so one
  texture serves brushes at different turns).
- **Tile offsets (owner, 2026-12-27):** x and y, in whole texels of the
  (turned) texture, where the tiled pattern starts: a 5-wide texture
  shifts up to 5 either way (the studio's sliders span that, with a tick
  at each texel for small textures). Whole texels are whole pixels, so
  texel edges stay on pixel edges. The engine takes up to ±512 (past the
  texture's size it only repeats), so resizing a texture never makes a
  brush's offset invalid.
- **Order of work:** (1) textures: the engine's stamp (distort, trim) and
  square tile modes, a texture library, the studio's textures tab with an
  editor that works roughly like the painter, and a few starter textures;
  (2) rotation jitter and scatter; (3) the wallpaper angle, then hex and
  triangle tilings. Importing an image as a texture comes after (2)–(3),
  specified then.

**How the modes map pixels to texels** (each painted pixel is tested at
its center; texels repeat in every direction):

- _distort_: the texture covers the tip box (its longer side spans −0.5 to
  0.5 tip units, texels square, centered), in the frame of size, squash and
  the brush rotation, but not the inner rotation;
- _trim_: one texel is `scale` pixels, centered on the stamp with its
  top-left corner rounded to whole pixels, so an unrotated texture lands
  exactly on the pixel grid (rounding the center instead would put an
  odd-sized texture's texel edges through pixel centers), turned by the
  brush rotation;
- _tile_: one texel is `scale` pixels, anchored at the canvas's top-left
  corner moved by the offsets, never turned by the brush.

Each mode sees the texture after its `turns` (clockwise; width and height
swap for odd turns). The texels aren't copied: each lookup maps the turned
coordinates back to the stored ones.

**Cost:** a solid stamp fills whole row spans; a textured one tests each
covered pixel (an affine map, a wrap, a lookup). If big textured brushes
at small spacing turn out slow on the iPad (measure first), the lookups
can step along each row instead of mapping every pixel afresh, and tile
mode's rows could be cached (they don't depend on the stamp).

**In the brush description** a texture is `{ width, height, texels, mode,
scale, turns?, offsetX?, offsetY? }` (turns 0–3, offsets in whole texels;
left out when 0), texels as base64 (one byte each; 0 = no paint, 1 = paint, other
values refused for now, reserved). Brushes stay self-contained, so a stroke
record's snapshot needs nothing else. Pixel-perfect paths are masked too: a
single-pixel stamp on a "no paint" texel paints nothing and breaks the
path (a gap, which never forms an L).

## 7. Determinism rules (Proposed)

- Basic floating-point math (+ − × ÷ √) is bit-identical on every platform,
  including WebAssembly, so the engine may use `f64` freely. But
  **transcendental functions** (`sin`, `cos`, `atan2`, `powf`) vary between
  system math libraries. The engine uses the pure-Rust `libm` crate for these,
  so native and WebAssembly builds compute identical results. No fused
  multiply-add or other non-reproducible operations.
- Randomness (rotation jitter, scatter) comes from a seed per stroke,
  given by the host (`begin_stroke`; previews use 0 so they hold still)
  and to be stored in the stroke record. Built (2026-12-28) as a hash
  rather than a stepped generator: each number is SplitMix64's mixer over
  (seed, stamp number, channel), integers only. So a stamp's numbers never
  depend on how many were drawn before it (batches, a setting turned on),
  and native and WebAssembly agree bit for bit (`stroke.rs`, "randomness").
- Pixel coverage is decided at pixel centers with one exact rule.
- The engine has a version number stored in each stroke record; a change that
  alters any pixel output bumps it, and old records replay with the code path
  of their version (or are flattened if that path is ever retired).

## 8. Dynamics, rotation and the stroke path (Decided 2026-12-25)

- **Pressure dynamics** for the first versions: pressure → **size**,
  pressure → **spacing** (a multiplier; until 2026-12-28 a stamp density,
  the other way up), and pressure → **rotation
  jitter** and → **scatter** (separate controls; built 2026-12-28, §12). Each
  through an adjustable curve.
- **Brush rotation is manual**: a thumb slider, later mappable to external
  dials (e.g. Bluetooth keypads). Rotation inferred from pen tilt is _not_
  wanted. Because the slider can move _during_ a stroke, **rotation travels
  with each pen sample** (x, y, pressure, rotation, time) and is part of the
  stroke record, so replay reproduces it.
- **UX note:** the owner is left-handed. Until the proper UX pass makes
  everything ambidextrous, controls go in right-thumb range.
- **Spacing**: distance between stamps, as a fraction of the stamp's
  narrowest width with a pixel minimum (refined in the brush core; see
  §10b).
- **Smoothing**: fit a curve (Catmull-Rom) through the samples instead of
  straight segments, fixing the faceted fast curves seen on 60 Hz devices
  (pen-test spike).
- **Stabilization** (steadier, lagging lines): nice to have, later.

## 9. Where brushes live (Decided 2026-12-25)

**Brushes are app-level**, owned by the host, like palettes will eventually
be. Once the format settles (expected to change as features are tested),
brushes become **exportable and shareable**. The engine defines the brush
description and its (de)serialization, so every host shares one format;
storing the library is the host's job, per the embedding contract. Stroke
records snapshot the brush, so history never depends on a brush that was
later edited or deleted.

**The web app's library (2026-12-26, owner):** a brush is a tip, a texture
(none yet: solid) and settings, with tips (and later textures) in libraries
of their own, shared between brushes. The engine checks any brush without a
document (`brushProblem`), so libraries can refuse what it couldn't paint.

## 10. File format impact

Stroke records join `history.bin` as an optional part of each layer-chain
entry. That's a new format version (2). Version-1 files stay readable.

## 10b. Implementation notes (brush core, 2026-12-25)

- Code: `crates/minxel-core/src/brush/` (`mod.rs` brush description and
  validation, `geometry.rs` outlines and transforms, `fill.rs` scanline fill,
  `stroke.rs` path and stamping). Documents expose `begin_stroke` /
  `add_samples` / `end_stroke` / `cancel_stroke`; TS mirrors them on
  `MinxelDocument`, with samples packed into one array per batch.
- **Fill rule:** a pixel is painted when its center is inside the stamp
  polygon (nonzero winding).
- **Thin stamps:** every tip has a _narrowest band_: the thinnest strip
  between two parallel lines that holds it (measured once per stroke, by
  "rotating calipers" over its convex hull). A stamp whose band is at most a
  pixel wide (a line tip, a sub-pixel capsule, a nib at light pressure)
  would cover pixel centers only here and there, painting dots or a broken
  line. Since the whole shape fits in a one-pixel strip, it is drawn as a
  one-pixel line along the band's center line instead, pulled in half a
  pixel at each end, ends on the 1/16 px grid. Concave and self-crossing
  tips are judged by their hull, so a V or a bowtie is only "thin" when it
  really fits in a one-pixel strip. Each thin stamp is its own line, so
  when thin stamps are spaced at most a pixel apart (by the brush's spacing,
  not the measured distance, which rounding varies), the strip between
  consecutive lines is filled too; otherwise a thin tip moving sideways
  at an angle would leave a checkerboard of holes. Farther apart (a line
  tip with wide spacing: hatching), the gaps stay.
- **Tiny stamps:** a stamp over a pixel wide every way can still miss every
  pixel center (a small shape sitting between them: under about 1.4 px if
  roundish, bigger if spindly or concave). It paints the pixel under its
  middle, so it never vanishes.
- **Small brushes:** a 1-px round brush paints exactly the pixel under each
  stamp: one pixel per column (or row) of a horizontal (vertical) line at
  any sub-pixel offset, and diagonals and curves as clean single-pixel steps
  (pixel perfect, below). Round tips
  centered in their box ignore the inner rotation, and, squashed evenly,
  the live rotation too (turning the polygon standing in for the circle
  would only shuffle which pixels small stamps hit). Circles are polygons of at least
  8 segments, a multiple of 4, with vertices half a step off the axes, so
  they're symmetric both ways and a squashed one's band runs exactly along
  its axis. A point exactly on a pixel edge belongs to the pixel left of /
  above it, matching the fill (which counts a shape's left and top edges as
  inside), and line endpoints are put in a fixed order, so a line tip
  turned 180° paints the same pixels.
- **Pixel perfect** (owner request, 2026-12-25; brush field `pixelPerfect`,
  default on). Stamps that paint a single pixel join a path of pixels, each
  touching the last. That's decided by what a stamp paints, not its size:
  every stamp of the 1-px brush, and stamps up to 2 px across that happen
  to come to one pixel: rounds of about 1.1–1.4 px, short line tips, and
  tapering tails passing through those sizes. (From about 1.5 px, stamps
  mostly paint two or more pixels.) Such small stamps' spans are
  held back to check before they're painted. Where it turns, it tends to leave an
  "L": a pixel side-on to both neighbours, which touch diagonally. Pixel
  artists remove those (Aseprite's "pixel perfect"), and so does the
  engine: each new path pixel is painted at once (no lag), but if the next
  one makes it an L's corner, it is put back to the value it had just
  before. That keeps it painted if the stroke had crossed it earlier, which
  is why the brush engine's view of the layer (`stroke::Target`) can read
  pixels as well as set them. Pixels that don't touch (dotted brushes with
  wide spacing) never form an L, so they stay. Stamps painting more than
  one pixel aren't affected and break the path, so a brush around 1.5 px
  and up, whose stamps mostly paint two or more pixels, draws as before.
  With it off, single-pixel stamps paint as before (pinned by the golden
  fixture).
- **Known limit, for later:** a thin tip longer than a pixel (a line tip,
  a nib at light pressure) drawn along its own direction at a slant comes
  out up to about 2 px thick: each stamp's one-pixel line lands at a
  slightly different sub-pixel phase, and their union widens. Most visible
  on a calligraphy nib's hairlines. Pixel perfect doesn't cover it (those
  stamps are lines, not single pixels); the fix would be to draw a thin
  stroke as one line rather than stamps. Pixel-changing, so best before
  stroke records ship.
- **Spacing** is a fraction of the stamp's narrowest width (its band: a
  round tip's diameter, a square's side, a nib's thickness), but at least of
  one pixel, the width thin stamps are drawn at; never under 0.5 px. So a
  convex tip moving sideways overlaps itself at small spacings, and large
  spacings still work for line tips (hatching). A concave tip with thin
  features (a plus sign with thin arms) is measured by its hull and can
  still leave gaps along those features unless spacing is lowered.
- **Fill internals:** rows are scanned with an active-edge list; edges are
  stored top end first, so a shape's reversed edge pairs give bit-identical
  crossings; stamps are skipped before any work when their bounding circle
  is off the canvas.
- **Input is quantized on arrival** (owner decision, 2026-12-25): positions
  to 1/16 px (clamped to ±65536), pressure to 1/4096 (clamped to 0..1),
  rotation to 1/65536 of a turn (wrapped to 0..360°), time to whole
  milliseconds. This happens before painting, so live drawing and a replay
  of the recorded integers paint the same pixels. Stamp centers along the
  path are rounded to the same 1/16 px grid (as are thin-stamp line ends),
  so float noise can't flip a small stamp between rows on a path that runs
  exactly along a pixel edge. A batch holding NaN or
  infinity is refused whole, before anything paints. Tuned for hard pixels;
  listed in `architecture.md` §1 under "if we ever leave hard pixels".
- **Brush JSON** carries a `version` (default 1). A newer brush is refused
  with a "made by a newer minxel" message; unknown fields are errors, so a
  typo can't silently fall back to a default. The tip box may stretch to at
  most 2048 px (size × biggest pressure → size × bigger squash). Tip points
  can lie outside the box, so whole stamps can be a few times wider; stamps
  are clipped to the canvas, which is what bounds their cost. An extreme
  brush (huge, with very dense spacing) can cost ~5 ms per pixel of stroke on
  a 4096² canvas. A floor on spacing could cap that if it ever matters.
- **Determinism is tested:** `libm` is pinned to an exact version, JSON
  numbers parse exactly (`float_roundtrip`), and a golden-output test hashes
  the pixels of fifteen fixed brushes painting one fixed stroke
  (`crates/minxel-core/tests/golden-strokes.json`). Any change to brush
  pixels fails it, forcing a deliberate `ENGINE_VERSION` decision. The same
  fixture is checked natively (`cargo test`) and through the WebAssembly
  build (`vitest`), so every CI run proves both builds paint identical
  pixels.
- **Curve detail:** rounded corners are flattened once per stroke so no
  polygon edge strays more than ¼ pixel from the true curve at the stroke's
  largest stamp size.
- **Path:** centripetal Catmull-Rom (the basic variant loops on unevenly
  spaced samples). One sample of delay; the last segment is drawn when the
  stroke ends. Stamps are at least ½ pixel apart.
- **Batch independence is tested:** the same samples in any batch sizes paint
  identical pixels (live drawing vs replay).
- **Writes are row spans**, snapshotting each tile once per span, not per
  pixel.
- **Speed (native, release):** a whole 1500 px stroke takes ~2 ms at 12 px,
  ~11 ms at 400 px, ~12 ms for a dense concave star at 100 px.
- **Pixel changes are cheap until stroke records ship** (PR 2). Until
  then, changing brush pixels only means updating the golden hashes. After,
  every change needs an `ENGINE_VERSION` bump, with the old rules kept for
  replaying old strokes.

## 11. Delivery plan (Proposed)

Smaller PRs than the file-format one, each one feature branch:

1. **Brush core** (done, #4): deterministic math, the universal tip model, the cage,
   scanline stamp rasterization, smoothing and spacing, pressure → size and
   → density, per-sample rotation, the stroke input API (`beginStroke` /
   `addSamples` / `endStroke`). The debug page gets a real pressure-sensitive
   brush with a few presets (round, square, star, a squashed calligraphy nib)
   and a rotation slider on the right.
   1b. **Pixel perfect + pixel grid** (owner request, inserted before stroke
   records because it changes pixels): clean one-pixel strokes, and a
   guide grid in the renderer at high zoom.
2. **Stroke records**: samples (as the quantized integers) + brush snapshot +
   engine version stored in history and in the file format (version 2), and
   replay. **Deferred** (owner, 2026-12-25) until minxel is usable for long
   sessions and brush changes settle: see `architecture.md` §6.
3. **Brush studio** (done, `feat/brush-studio`): brush and tip libraries, the
   tip editor, every setting, a scratch pad (docs/ui-design.md, "Brush studio").
4. **Stamp textures**, rotation jitter and scatter (with pressure dynamics), a texture editor.
   (Textures done in #15; jitter and scatter on `feat/brush-jitter`.)
5. **Tile textures**, square first, then hex and triangle.

## 12. Decided along the way

- **Jitter (2026-12-25):** texture _rotation jitter_ and _scatter_ (random
  stamp offsets from the path) are separate controls, each with its own
  pressure dynamics. Both arrive with stamp textures (PR 4).
- **Jitter and scatter, built (2026-12-28, owner approved the plan):**
  - _rotation jitter_ (`rotationJitter`, 0–180°): each stamp turns by a
    random angle up to that far either way, on top of the brush rotation.
    It turns what the brush rotation turns: the tip (not a round one) and
    a stamp texture (not a tiled one, which belongs to the canvas);
  - _scatter_ (`scatter`, 0–10, a fraction of the stamp's size, so it
    follows pressure → size): each stamp moves to a random point up to
    that far away, **anywhere in a circle** around its place on the path
    (evenly over the circle). "Only across the path" could come later as
    an option. Spacing still places stamps along the path; scatter only
    moves each one;
  - each through a pressure curve (`pressureJitter`, `pressureScatter`)
    that multiplies its amount; an amount of 0 leaves stamps exactly as
    they were, so existing brushes paint the same pixels;
  - **pixel perfect:** scattered single pixels are dots, not a line, so
    they skip the pixel path (no L-corner removal). Jitter alone doesn't
    change single pixels, so it keeps the path;
  - a jittered or scattered stamp is never joined to its neighbors by the
    thin-stamp strip (§10b), which assumes stamps lined up along the path;
  - the brush description's version stays 1: no brush description is
    stored anywhere yet (stroke records are deferred), and the new fields
    default to none.
- **Sample precision (2026-12-25):** quantize pen samples on input (steps in
  §10b) rather than keep full `f64`s. Revisit if minxel ever leaves hard
  pixels.
