# minxel roadmap

A plain list of what's done, what's next and what's waiting on a decision.
It's yours to edit: add ideas, reorder, cross things off. Nothing here has to
be neat. I read it before planning a feature, and keep it up to date as
things land.

The reasoning and details behind each item live elsewhere:

- `docs/architecture.md` (decisions, §6 has the long version of this list);
- `docs/ui-design.md` (interface);
- `docs/brush-engine.md` (brushes);
- `docs/file-format.md` (`.minxel` files);
- `docs/note-taker-design.md` (the note-taking app minxel is meant to live in).

---

## Ideas inbox

Anything you think of goes here first, no sorting needed. We'll move items
into a section when we pick them up.

- palette colors mappable to hotbar
- separate "paint with alpha" and "eraser" behavior
  - paint with alpha uses the current drawing brush
  - the eraser remembers whatever brush you've chosen to use as the eraser, independent of the current drawing brush

---

## Next up

The order isn't decided: pick from here.

### Layers

- Merge everything visible into one layer.
- Multi-select, to group (or merge) several layers at once.

### Fill

- Pattern and texture fills.
- Faster connected fills on big canvases.

### Palettes

- **Palette library, import and export**: done (#34). The palette panel's
  palette button opens it; so does the new drawing's palette.
  - Saved palettes live in this browser (newest first; the starting
    palette is there to begin with).
  - Import `.hex` (Lospec), `.gpl` (GIMP, Aseprite), `.pal` (JASC) or a
    PNG (its colors in order); export `.hex`, `.gpl` or `.png`. A file of
    more than 255 colors has its repeats dropped (your call, 2026-12-31:
    files padded to 256 come in); still too many is refused.
  - A new drawing can start from any of them ("use for the new drawing").
- **Palette swap**: built (feat/palette-swap), being tested. In the
  palette library, "swap into this drawing".
  - The drawing's colors on the left, the new palette on the right, a line
    from each old color to what it becomes (several can go to one). Drag
    from an old color to a new one (or transparent, to erase it), or tap
    one then the other. Matched to start with by look ("nearest") or "in
    order". (Redrawn 2027-01-02: the first version's pairs were hard to
    read.)
  - The drawing shows the swap while you set it up; nothing changes until
    "swap".
  - One palette undo step, no layer touched. The new colors become the
    palette, in their order; new colors nothing becomes are added too.
  - A new color takes over an old color's palette slot where it can (a
    same-size swap "in order" takes none, nor does trying a swap again
    after undoing it), otherwise a new slot. Removed
    colors keep their slots until slots can be reclaimed ("culling", not
    built), so many big swaps on one drawing can run out of room, with a
    message saying so; the panel stays open, the mapping kept.
  - Removed colors that are still somewhere (a pen holding one, or pixels
    brought back by a layer undo) aren't part of the swap and keep their
    color.

### Canvas

- Crop, and uncrop (adding canvas around the drawing).
- Scale the canvas, with focus on perfect pixel scaling intervals

### Tools

- **Select and transform**: done (#33). Your answers (2026-12-30) are
  how it works:
  - Crawling ants around the selection, a thin dark wash over the rest.
  - A transform has its own undo and redo while you work it (the side
    bar's buttons, the finger taps and ⌘Z step through it); done makes it
    one undo step on the layer.
  - Locked layers (either lock) can't be transformed; the selection stays
    when you unlock, change layers or hide one.
  - Resampling (my call): nearest neighbor from the original pixels. No new
    colors ever; flips, quarter turns and whole-pixel moves are exact.
  - Undoing a finished transform brings its selection back with the
    pixels (redo moves both again).
  - Anything else done during a transform (another tool or layer, a
    palette edit, ⌘A, saving) finishes it first, keeping it.
  - Still open:
    - Should drawing and filling stay inside the selection? (Now they
      ignore it.)
    - Faster transforms on big canvases: a whole painted 8192-wide layer
      takes about 0.4 s a placement and about 200 MB while transforming.
      Moves could copy rows instead of resampling; empty areas could cost
      nothing.
    - Cut, copy, paste, and delete what's selected.
    - Smoother pixel-art rotation (RotSprite-style) for odd angles.
    - A magic wand (select by color).

### Navigation

- **Document navigator**: a small overview of the whole drawing, with zoom
  buttons that step through whole-number zooms (100%, 200%, ½…).

### New drawing menu

Done (#32):

- Choose the dimensions (by default, the device's screen size in its real
  pixels).
- Start from a palette: edit the default before starting.
- An optional background color: the drawing starts with a layer named
  "Background" at the bottom, filled with that color, under the usual
  empty "Layer 1".
  - Done (#33): Background is a "layer 0". New layers are numbered one
    past the highest "Layer N", so after "Layer 1" comes "Layer 2".
- Start from a palette in the library, or a palette file (feat/palette-library).

---

## UX passes

- **Next full UX pass:**
  - hotbar details: the default hotbar has no fill tool, so new users can't
    reach colorize (in the fill panel) until they add it;
  - a shared segmented control for tool options, once a second tool has
    options;
  - the fill panel: its two "sees" switches become the bar's three-way
    segmented choice (owner, 2026-12-30: the most intuitive).
- **Dedicated passes** for small screens (phones, including small ones) and
  for large screens. The phone pass is one big pass once the core features
  are in (owner, 2026-12-30); known so far: the select bar wraps onto two
  rows at 360 px.

---

## Waiting on a decision

- **Merging a group:** the result isn't a reference layer, even if a layer
  in it was. Should it be? - only if ALL merged layers are reference layers
- **Brush lists:** draw textured brush samples bigger, so the texture
  shows?

## Watching

- **Colorize:** while the fill tool is armed during a session, its bar
  takes colorize's place, hiding preview and apply. Fine for now (owner,
  2026-12-30); bring it up if it gets in the way.
- **Colorize "splotch":** now and then a hinted area isn't completely
  filled in the preview (gaps off), and it isn't reproducible yet. If it
  shows up, turn preview off and on:
  - it goes away: the preview was stale (an app timing bug);
  - it stays: it comes from the drawing, so save that file as a test case.

---

## Bigger phases

| Phase | What                                                               | Status    |
| ----- | ------------------------------------------------------------------ | --------- |
| 0–3   | Toolchain, document model, renderer, file format, autosave, export | done      |
| 4     | Brush engine (stroke records deferred, below)                      | core done |
| 5     | The real UI (`@minxel/ui`) and its UX passes                       | under way |
| 6     | Embedding API, packaging, Tauri desktop shell                      | planned   |
| later | The note-taking app; maybe an oekaki revival                       | ideas     |

**Deferred: stroke records** (recording strokes for replay). This waits
until how brushes feel has settled: once strokes are recorded, every change
to brush pixels has to keep the old rules around for replay.

---

## Loose ends

None of these blocks anything. Each is worth a look when its area is next
touched.

- **Brush library backup.** Brushes and textures live only in this browser,
  and there's no export or import yet. A "brush pack" file could do it.
- **Two tabs at once.** Two tabs on the same drawing, or both editing
  brushes, overwrite each other (last writer wins).
- **History size.** Measure how big saved history gets over long sessions;
  trim it automatically if it's a problem on small devices.
- **Autosave:** it rewrites the whole file even when only the view changed.
- **Textures:** they're sent to the engine as JSON on every stroke. That's
  fine at starter sizes, but worth changing if big textures make pen-down
  lag.
- **Memory ceiling.** Nothing stops a drawing growing past what the
  browser allows (about 4 GiB): at 8192², each full layer is 64 MiB, so
  around 60 of them (painted, duplicated, or kept for undo) could crash the
  page. A document-wide memory budget, or tiles shared between copies, if
  big canvases need it (review, 2026-12-29).
- **Colorize** runs on the main thread and takes about 6 bytes a pixel. A
  worker, or tiled labels, if big canvases need it.
- **PNG export limits:** expose them to hosts, so the UI offers only the
  scales that work.
- **A drawing too big for the GPU** (over its largest texture, often 4096
  on phones) stops the app starting, as the open drawing. New drawings are
  kept within it, but an imported file isn't: check imports too, and fall
  back to the library at startup if the renderer refuses (review,
  2026-12-30).
- **Autosave at screen size:** new drawings now default to the screen's
  real pixels (about 19× the old 512 × 384 on an iPad), and every autosave
  re-encodes every layer. Measure; cache each layer's encoding by its
  version if it stutters.
- **No automated browser tests.** UI checks are one-off headless scripts; a
  small smoke suite would catch regressions.

---

## Done

| PR     | What                                                              |
| ------ | ----------------------------------------------------------------- |
| #1–3   | Document model, WebGL renderer, `.minxel` format and autosave     |
| #4–5   | Brush engine; pixel-perfect strokes and the pixel grid            |
| #6–7   | Save/open, indexed PNG export; a library of drawings              |
| #8–9   | The real interface; the editable hotbar                           |
| #10    | Layers panel: thumbnails, drag to reorder, rename                 |
| #11–12 | Brush studio                                                      |
| #13    | Visual pass                                                       |
| #14    | Hidden layers can't change                                        |
| #15    | Brush textures and the texture editor                             |
| #17    | Library organization: reorder, groups, unused highlighting        |
| #18    | Editor gestures; two-/three-finger undo/redo                      |
| #19    | Layer locks (full and alpha)                                      |
| #20    | Per-history undo controls                                         |
| #21    | Rotation jitter and scatter                                       |
| #22–23 | Fill tool; closing gaps in lines                                  |
| #24    | Split a layer by color                                            |
| #25–27 | Reference layers; colorize (#27 brought the stacked pair to main) |
| #28    | This roadmap                                                      |
| #29    | Duplicate a layer; merge down                                     |
| #30    | Layer rows: swipe for a tray of actions, hold to drag             |
| #31    | Layer groups (file format 6)                                      |
| #32    | New drawing menu: size, palette, background                       |
| #33    | Select and transform                                              |
