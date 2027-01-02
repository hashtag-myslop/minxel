# minxel architecture & decision log

Living document. Records _what_ we decided and _why_, so future work (human or
agent) doesn't have to rediscover the reasoning. Update it when a decision
changes, rather than leaving stale text.

Status legend: **Decided** · **Proposed** (default unless someone objects) · **Open**

---

## 1. Pixel model

**Decided: indexed color, hard pixels.**

- Every layer is a raster where each pixel is a 1-byte palette index (`u8`).
- Index `0` is reserved for "transparent", so a palette holds up to 255 usable colors.
- No anti-aliasing. Hard edges are an aesthetic choice, not a limitation.
- Pixels are drawn to screen by a shader that looks each index up in the palette.
  Editing a palette color updates a 256-entry lookup texture, so the change is
  instant and costs nothing per pixel.

Future-proofing, not core:

- Non-destructive effects (for example a layer tint, dithering or palette shifts)
  should live in the _render_ stage as layer properties. They must never modify
  the stored indices.
- More than 256 colors, or soft edges, would need a different pixel format.
  That would be a fork of the project, not a feature. We won't design for it
  beyond keeping the pixel format behind one module boundary.

**If we ever leave hard pixels, revisit these** (each is tuned to hard
pixels, where its precision is invisible):

- the pixel format itself (above);
- **pen sample quantization** (1/16 px positions, 1/4096 pressure, 1/65536
  of a turn; stamp centers on the same 1/16 px grid; `docs/brush-engine.md`
  §10b): soft edges would show finer differences;
- the brush fill rule (a pixel is painted when its center is inside; shapes
  too thin for that become one-pixel lines; tiny shapes between pixel
  centers paint the pixel under their middle) and the ¼-pixel curve tolerance
  for tip outlines;
- nearest-neighbor display at fractional zoom (§3, renderer).

## 2. Layers and history

### History chains (Decided 2026-12-24)

A document has several independent history **chains**:

| Chain         | Records                                                                                    | Count         |
| ------------- | ------------------------------------------------------------------------------------------ | ------------- |
| layer chain   | pixel edits to that layer                                                                  | one per layer |
| palette chain | adding, recoloring and removing palette colors; palette swaps                              | one           |
| layers chain  | structural operations: add, delete, move, rename, duplicate, merge, group, split by color… | one           |

- **Each chain is undone by its own controls (owner, 2026-12-28).** Undo and
  redo name the chain they act on (`Document::undo(chain)`). The app gives
  each chain one obvious place: the gestures (two-finger tap undo,
  three-finger redo), the keyboard and the side bar's buttons undo the
  active layer's drawing only, and the palette and layers panels each have
  undo and redo buttons in their title bars for their own chains. So what a
  gesture undoes never depends on what was done last, and structural
  operations (merging, grouping) are undone from the layers panel,
  never mixed with strokes. (Until then, the most recent action decided an
  "active chain" that undo and redo acted on: renaming a layer, say, made
  the next two-finger tap undo the rename. Files still carry an
  `activeChain`, for older readers: `docs/file-format.md`.)
- **A new action discards that chain's redo entries**, as in most apps. Other
  chains are untouched. Branching history may come later.
- **Chains never invalidate each other.** That's what makes them safe to undo
  independently, and it drives two rules:
  - _Palette slots are never destroyed._ Removing a color, or undoing its
    addition, only **unlists** it: it disappears from the palette UI but keeps
    its color, so pixels and history entries that use it still render
    correctly. Unlisted slots can be reclaimed once nothing references them
    (a later feature).
  - _Deleting a layer keeps the whole layer_, pixels and history chain included,
    inside the layers-chain entry. Undoing the delete brings it back exactly as
    it was, history and all.
  - _One known exception (review, 2026-12-29), left for the owner:_ entries
    made **from** pixels (split by color, merge down, applying colorize)
    keep the layers they made as they were made. Undo one, paint on the
    layers it brought back (or change the palette), then redo it: the redo
    puts back the made layers as they were, so that new paint goes out of
    sight. Nothing is lost (undo brings it back again), but it's the one
    place one chain's step can hide another's. A fix, if wanted: drop the
    layers chain's redo when another chain records a step while such an
    entry is next to redo.
- **Edits that leave no trace aren't history (owner, 2026-12-24).** A
  cancelled edit, or one that changed no pixels (a no-op tap), records
  nothing, so there's no empty step for undo to walk back through.
- **Not recorded in any chain:** view state such as layer visibility and
  locks, the selected layer and the selected color. (Visibility and locks
  are saved in the file all the same.)
- **Hidden layers can't change (owner, 2026-12-27).** "We don't want a
  user to be able to accidentally act on something they can't see." The
  engine refuses, with `Error::LayerHidden` (whose message the app shows
  as is), any edit of a hidden active layer (`begin_edit`, so brush
  strokes too) and undo or redo on its history; its history reports
  nothing to undo or redo, so the buttons grey out. Showing the layer
  allows it all again, history intact. Following from that, hiding the
  layer mid-stroke is refused (`EditInProgress`). Structural operations
  (delete, rename, move, and undoing them) and palette changes still
  work: they act on rows and swatches the user can see.
- **Locked layers (owner, 2026-12-27/28).** Each layer has a lock
  (`layer::Lock`), shown in the layers panel:
  - **full:** no change to its pixels at all, undo and redo included, by
    the hidden-layer rule above (`Error::LayerLocked`, with the same kind
    of message);
  - **alpha:** where the layer has paint can't change. Drawing recolors
    only pixels that have paint: the layer's own pixel writes skip the
    others and never write a color that shows nothing, so every way of
    drawing obeys it. Erasing is refused (a stroke, a pixel or a line in
    transparency, or in a color that shows nothing).
    Undo and redo are allowed when the step keeps the paint where it is
    (recoloring at most: every stroke made under the lock does), and
    refused when it would add or remove paint; that's checked against the
    step's stored tiles before taking it, and the undo / redo buttons grey
    out the same way. The answer never changes for a given step and
    palette (when it's next, the layer is always in the state on its other
    side), so each history entry works it out once and keeps it, with the
    palette mask it was worked out under: the buttons ask on every redraw.
    Only the next step can be checked, so the undo / redo counts there are
    at most 1.
    **"Paint" is what shows (owner, 2026-12-28):** a pixel of a color
    replaced by transparency keeps its index but shows nothing, so it
    counts as empty. Drawing doesn't recolor it, painting with such a color
    is erasing, and undo may add or remove it freely. The palette gives
    each edit, and each check, a `PaintMask` (which indices show). The
    pixels become really empty (index 0) only when culled ("Culling",
    under "Open" below).

  As with hidden layers, the layer list (rename, move, delete, and their
  undo) still works on a locked layer, and palette changes still show on
  it: the palette is the whole document's. A lock isn't history (undo
  never unlocks), but it's saved: in the manifest, and in a deleted
  layer's blob, so undoing a delete brings the lock back (format version
  3). The layer being drawn on can't change lock mid-stroke.

- **When the active layer is removed** (deleted, or its add undone), the
  layer that was below it becomes active, or the new bottom layer if it was at
  the bottom. That reverses "add above the active layer" exactly.
- **Replacing a removed color is a palette change (Decided 2026-12-26).**
  Removing a color the drawing uses asks for a replacement (another color,
  or transparent). Rewriting the pixels would put an entry on every layer's
  chain, and undoing the removal (palette chain) wouldn't bring them back.
  Instead the removed slot records `replaced_by`, and everything that turns
  indices into colors (the palette table the renderer uses, flattening,
  export, the eyedropper) follows it. One palette-chain entry, one undo, no
  layer touched. Replaced pixels then follow the replacement's later
  recolors, as if painted with it. The pixels keep the old index until
  something rewrites them; the planned history-free cleanup can fold them
  into the replacement (see "Culling").
- **Removed colors can still be painted with (Decided, permissive).** The engine
  accepts any existing slot for pixel edits, because replaying old strokes and
  an eyedropper need colors that have since left the palette. Hiding removed
  colors from pickers is the UI's job. Revisit if it causes problems.

**Proposed: a layer-chain entry has two halves.**

```
HistoryEntry {
  tiles:  TileSnapshot[]  // the previous contents of each 64×64 tile the action touched
  stroke: StrokeRecord?   // raw input that produced the change (absent for e.g. imports)
}
```

- `tiles` makes undo and redo fast. Each entry stores **one** copy of each
  touched tile. Undo _swaps_ it with the layer's current tile, so afterwards the
  entry holds the "after" state, ready for redo. Redo swaps back. Its cost depends
  on stroke size, not history length, and it needs half the memory of storing
  before and after copies.
- `stroke` enables playback (timelapse) and history-based editing (see below).

**StrokeRecord stores raw input samples, not stamps.** The old app saved every
interpolated stamp, roughly 1000 per unit of distance, which made files huge.
Instead we store what the pen reported:

```
StrokeRecord {
  brush:   Brush JSON      // the whole brush as it was when the stroke began
  color:   u8              // palette index
  engine:  u16             // brush-engine version that rendered it
  samples: { x, y, pressure, rotation, dt }[]   // integers, already quantized
}
```

Samples are quantized the moment they enter the engine, before painting
(owner decision, 2026-12-25), so recording them loses nothing: replay sees
exactly what live drawing saw. (To settle in the stroke-records PR: a
stroke on an alpha-locked layer also depends on the lock, and on which
colors showed paint then (the palette's `PaintMask`), so a record needs
both to replay faithfully, or the palette's state at that point.) Steps and encoding: `docs/brush-engine.md`
§10b; the exact layout is settled in the stroke-records PR.

A two-second stroke at 240 Hz is about 480 samples, roughly 4 KB raw and much
less once compressed. A tile diff is up to 8 KB raw, but hard-pixel index data
compresses extremely well. Stroke data is expected to be a small fraction of a
working file, so keeping it by default seems affordable. **We'll measure this**
once the engine exists, before committing to it in the file format.

**Constraint that falls out of this: the brush engine must be deterministic and
versioned.** Replaying the same samples through the same engine version must
produce identical pixels. That's why each StrokeRecord carries `engine`.

**History-based editing:** this means changing a stroke in the middle of history,
for example to recolor it, delete it or swap its brush. It works by restoring
the layer to a checkpoint and replaying the strokes after it. Because history is
per layer, a replay only ever touches one layer. That's a nice consequence of the
per-layer design.

**Flatten history (Decided, as a feature):** discard a layer's history entries
and keep only its current raster. The pixels stay palette indices, so recoloring
still works. This is the tool for shrinking large working files.

**Open:**

- History memory limits: should old entries be dropped, or flattened
  automatically, past some size?
- Culling retained data. Deleted layers (stored whole in the layers chain,
  possibly with large histories) and unlisted palette slots are kept forever
  today. We need a process to reclaim them, e.g. when history is flattened,
  past a memory budget, or on explicit user action. Unlisted slots can only be
  reclaimed once no pixel or history entry anywhere still references them.
  This is also a user-visible limit, not only a memory concern: every color
  added (even if later undone or removed) uses one of the 255 slots for good,
  so heavy palette experimentation can exhaust them with few colors listed.
  Saving without history (`to_bytes_without_history`) is a natural moment to
  reclaim unlisted slots: with no history left, only pixels can reference
  them. Today it keeps them all.
  **Fold replaced colors in while culling (owner, 2026-12-28).** Wherever
  history is given up on purpose to save resources (saving without
  history, flattening a layer, a memory budget), rewrite replaced pixels to
  what they show: a color replaced by transparency becomes index 0 (really
  empty, its tiles freed when all-empty), and one replaced by another color
  takes that color's index. Then the removed slots are free to reclaim.
  Not before: rewriting pixels outside a layer's own history would break
  its undo (its entries' tiles would bring the old index back, in patches)
  and the palette's (undoing the removal couldn't restore them). The
  history entries of strokes painted in such a color aren't dropped as if
  they'd done nothing: they covered what was under them, so they act as
  erasures.
- Layer IDs are currently counters local to a document. Syncing across devices
  (see the note-taker brief) will need globally unique IDs. Decide when sync
  design starts.

### Notes for upcoming phases

From the review of the core model (2026-12-24):

- **Brush engine (done in phase 4):** `Layer::set_pixel` looks up the edit's
  tile snapshot map on every pixel, too slow for brush stamps. Brushes write
  whole row spans through `Layer::fill_span` instead, which snapshots each
  tile once per span.
- **Compositing:** whole images are built at once: `composite_rgba` holds
  4 bytes per pixel (256 MiB at 8192²), PNG export one byte per pixel
  (64 MiB). Export and thumbnails at large sizes could flatten by region
  instead, holding only a band of rows (see `MAX_DIMENSION`).

## 3. Tech stack

**Decided (2026-12-24): a Rust core, with TypeScript for everything a user sees
or touches.**

| Unit                                 | Language | Responsibility                                                           |
| ------------------------------------ | -------- | ------------------------------------------------------------------------ |
| `crates/minxel-core`                 | Rust     | palette, layers, tiles, history, brush engine/rasterizer, file format    |
| `crates/minxel-wasm`                 | Rust     | thin wasm-bindgen bindings: type translation only, no logic              |
| `packages/core` (`@minxel/core`)     | TS       | loads the WASM, wraps generated bindings in a hand-written typed API     |
| `packages/render` (`@minxel/render`) | TS       | WebGL2 compositing, palette-lookup shader, viewport                      |
| `packages/input` (`@minxel/input`)   | TS       | pointer events, pressure, coalesced samples, sent in batches to the core |
| `packages/ui` (`@minxel/ui`)         | TS       | default UI as Lit web components (`<mx-panel>`, `<mx-palette>`, …)       |
| `apps/web`                           | TS       | dev/demo app; later a Tauri desktop shell                                |

`input` is created when its phase begins, not before. **`ui` exists since
phase 5 (2026-12-26):** **Lit** web components (owner's choice over plain DOM
or Preact: custom elements embed in any host page or framework, with sealed
styles that still take the theme's CSS variables). The components are
presentational (properties in, events out, no engine calls); `apps/web`
arranges them and wires them to a document (`src/interface.ts`). A single
`<minxel-editor>` element wrapping them for hosts is a later step.

Why Rust for the core:

- **Determinism.** Brush determinism (§2) means strokes must be drawn on the CPU
  with exact math, not on the GPU, because GPUs can disagree on edge pixels.
  The same compiled Rust runs identically in every browser (as WASM), native app
  and server. JS engines don't even guarantee identical `Math.sin` results.
- **Portability.** The note-taker's server and any future native shell (for
  example Swift on iPad) can link the core directly, with no JS engine needed.
  Each host gets its own thin binding crate next to `minxel-wasm`.
- **Predictable performance.** No garbage-collector pauses mid-stroke, and
  near-native speed for replay and flood fill.

Why TypeScript for the rest: pointer events with pen pressure work across
browsers, iPad (Pencil in WKWebView), Android and Windows, which makes the web
platform the widest reach for pen input. Web components embed in any host
framework, and a host that wants its own UI can skip `@minxel/ui`.

**Bridge design rule:** the JS↔WASM API is coarse-grained. Each call across
the boundary has overhead, so we send batches ("these 12 pen samples") rather
than per-sample calls. The renderer reads tile pixels straight out of WASM
memory into textures, with no copy.

**Tooling:** Rust stable, pinned by `rust-toolchain.toml`; wasm-bindgen CLI
(`--target web`, no wasm-pack); pnpm 12 workspaces; TypeScript 7; Vite; Vitest;
Biome for lint and format (one fast tool instead of ESLint plus Prettier);
GitHub Actions CI.

Rejected for the UI layer: all-Rust GUI toolkits (immature on mobile, poor fit
for web embedding) and Flutter (heavy on the web; embedding it pushes hosts
toward Flutter too).

### Pen-input spike results (2026-12-24)

`spikes/pen-test/` is a throwaway page mimicking the planned pipeline: CPU index
buffer, dirty-rect upload to an R8UI texture, palette-lookup shader.

| Device                             | Browser                                        | Result                                              |
| ---------------------------------- | ---------------------------------------------- | --------------------------------------------------- |
| iPad Pro 10.5" with Pencil gen 1   | Safari, Firefox, others (all WebKit on iPadOS) | smooth; ~240 Hz samples; pressure flawless          |
| Samsung phone, finger/basic stylus | Firefox (Gecko)                                | smooth; ~60 Hz samples; fast curves visibly faceted |

Conclusions:

- **Web tech is validated for input and display.** Pen feel on the primary
  device is excellent.
- **Fast curves on 60 Hz devices** look faceted because samples are joined by
  straight lines. Fix in the brush engine by fitting a curve through the samples
  (e.g. Catmull-Rom) instead of straight segments. Low priority: it only shows
  when scribbling fast circles.
- **WebGL2 is required.** The primary device tops out at iPadOS 17, which has no
  WebGPU. WebGPU can only ever be an optional extra.
- **Firefox (Gecko) is a first-class target** for the web build on desktop and
  Android. It's the owner's preferred browser. Native shells (Tauri) use each
  OS's built-in web view instead.
- Not yet tested: the Wacom tablet on desktop browsers (pen not found).

### Renderer (`@minxel/render`, 2026-12-24)

- **GPU copy of the document:** one R8UI texture (palette indices) per layer,
  at full canvas size, plus a 256×1 RGBA palette texture. A fragment shader
  looks each index up in the palette; index 0 is discarded. Recoloring
  re-uploads 1 KB.
- **No blending needed:** layer pixels are opaque or discarded, so layers draw
  bottom to top and simply overwrite.
- **Pull model:** the host calls `renderer.frame()` every animation frame. It
  compares `paletteVersion` and `layersVersion`, drains `takeDirtyTiles()`, and
  uploads only what changed. It redraws only when the document, the view or
  the canvas size changed. The engine never calls the renderer.
- **Zero-copy tile reads:** `tileView()` wraps a tile's bytes in WASM memory in
  a `Uint8Array` that goes straight to `texSubImage2D`. Views are valid only
  until the next engine call.
- **Single consumer:** `takeDirtyTiles()` clears the list, so one renderer per
  document. A second view of the same document would need per-consumer
  tracking (e.g. per-tile generation counters).
- **Viewport:** a similarity transform (zoom, rotation, offset) in CSS pixels.
  All navigation, including two-finger pinch/rotate, composes one screen-space
  transform on top. Zoom is limited to 1/32×–64×.
- **Context loss** (e.g. iPad Safari backgrounding a tab) rebuilds all GPU
  resources and re-uploads everything.
- **Hard pixels at fractional zoom:** nearest-neighbor sampling makes document
  pixels alternate between N and N+1 screen pixels at non-integer zoom (e.g.
  144%). Inherent to hard pixels. Snapping to integer zoom levels could be an
  option later.
- **GPU texture limit:** WebGL2 only guarantees 2048 px textures, and some
  GPUs stop at 4096, below `MAX_DIMENSION` (8192). The renderer checks
  `MAX_TEXTURE_SIZE` up front and throws a clear error rather than rendering
  blank. Tiling large layers across several textures would lift this.
- **To do, deferred to the UI/embedding phase (review, 2026-12-24):** canvas
  sizing uses the rounded `clientWidth/Height`. At fractional CSS sizes
  (common when embedded, or at some page zooms) the backing store doesn't
  exactly match the displayed box, so the browser resamples it, breaking even
  pixels at whole zoom, and pointer mapping drifts up to ~0.4 px at the far
  edge. Fix with a `ResizeObserver` using `devicePixelContentBoxSize`, with a
  fallback for Safari, which lacks it, and use the fractional rect size for
  the view matrix.
- **Future:** full-size textures cost width × height bytes per layer on the GPU
  (64 MiB at 8192²). A sparse tile atlas could cut that for mostly-empty layers
  if memory becomes a problem.

## 4. File format

**Decided (version 1, 2026-12-24): `.minxel` = a zip container**, similar in
spirit to OpenRaster (`.ora`). **Full specification: `docs/file-format.md`.**

```
mimetype              // "application/x-minxel", first and uncompressed
manifest.json         // format version, canvas size, palette, layers, active layer/chain
layers/<id>.png       // 8-bit indexed PNG: palette indices + the palette (any viewer shows real colors)
history.bin           // every history chain, binary; deleted layers live inside it
```

- **Implemented in the engine** (`minxel-core/src/format/`), so every host
  reads and writes identical files. `Document::to_bytes` / `from_bytes`;
  `to_bytes_without_history` for a history-free copy; `export_png` for an
  indexed PNG of the visible layers.
- **One format for autosave and real files.** Autosave keeps full history
  (owner decision). Manual save can leave history out (see §6).
- **Deterministic:** the same document always produces the same bytes (fixed
  zip timestamps, fixed entry order), which helps diffing and sync.
- **Loading trusts nothing:** every structure is validated (sizes, ids,
  palette indices, tile indices, a replay of the layers chain) before a
  document is built, so loaded documents keep the same invariants as new
  ones. Fuzz-style tests flip bytes and truncate files to check this.
- **Our own zip container (decided 2026-12-25, after five review rounds).**
  General-purpose zip libraries are lenient by design, and their internal
  memory use follows whatever a file _claims_ (entry counts, comments,
  zip64 records) before the caller can check anything. Each round found a
  new few-KB file that made the library allocate hundreds of MB, and
  workarounds from outside caused regressions. minxel now reads and writes a
  strict zip subset itself (`format/container.rs`, specified in
  docs/file-format.md): one end record at the very end, no zip64, no
  encryption, stored/deflate only, at most 4096 entries, no overlaps or
  duplicate names, every size checked before allocating, CRC-32 verified.
  Files remain ordinary zips: `unzip`, Python's `zipfile` and Finder open
  them, and re-zipping a file's _contents_ (with `zip`, `bsdtar`, Python, or
  macOS `ditto`, including its `__MACOSX/` entries) still loads. Compressing
  the _folder_ instead (Finder "Compress <folder>", Windows "Send to
  compressed folder") prefixes every name with the folder's, which isn't a
  minxel layout and is refused ("missing mimetype"); accepting a single
  common prefix is a possible later convenience. Dropping the zip library also removed a stray
  `crypto.getRandomValues` import and cut the WebAssembly to ~220 KB
  gzipped. The standard zip library remains a test-only dependency, used to
  prove interoperability both ways.
- **Memory budget on load:** in WebAssembly, running out of memory aborts
  the engine instead of returning an error, and a few KB of crafted zip can
  describe gigabytes. Every file-controlled allocation is charged at its
  real size before it's made (the zip entry index, entry contents, painted
  tiles, lists as they grow including the copy, decoded pixels, the parsed
  manifest), and temporary buffers are released once freed, so the budget
  bounds the load's _peak_ memory, give or take ~48 KB of decoder working
  state. The default is 1 GiB; hosts pick their own via
  `from_bytes_with_budget` / `openDocument(bytes, { maxMemory })`, and a phone
  may want less. Over budget is a clean "too large to open safely" error. A
  test sweeps budgets in fine steps over engine-made documents and every
  crafted shape from the reviews, measuring real allocation with a counting
  allocator. Documents are limited to 1000 layers and 256-byte layer names,
  which bounds manifest size (~1.6 MiB) and keeps history validation fast.
- **Load time isn't budgeted (follow-up).** Every layer's PNG is decoded and
  scanned once, so a document with many large layers is slow to open even
  when mostly empty (reviewers measured ~0.1 s per empty 8192² layer
  natively). Options: skip storing PNGs for empty layers, store layers as
  tiles, or decode lazily.
- **Streaming save:** history is written straight into the zip compressor in
  64 KiB chunks, so saving never holds the whole uncompressed history in
  memory at once.
- **Cost:** the PNG, JSON and DEFLATE libraries grew the engine's
  WebAssembly from ~25 KB to ~220 KB gzipped.
- **Not yet:** a `thumbnail.png` preview entry inside the file (for note
  embeds and file browsers). The harness's library doesn't need it: it keeps
  its own previews, made by `Document::thumbnail_rgba`, which the entry could
  reuse.
  Every autosave re-encodes the whole document and history on the main thread
  (reviewers measured ~60 ms for 33 MiB of history, ~600 ms for 300 MiB). For
  multi-hour sessions, measure first; the likely fix is incremental storage
  (saving only changed chains or tiles), since a Web Worker alone wouldn't
  reduce memory use. Export: a flattened **8-bit indexed PNG** by default (see
  §6, "Long-term readable exports"). Other formats (lossless WebP, GIF) can
  come later. ## 5. Embedding contract **Proposed:** the host owns storage and
  sync, and minxel owns editing.
- The host passes minxel a document (bytes or a parsed object).
- minxel emits change events and can serialize on request.
- minxel never does network or filesystem I/O itself. That keeps it usable in
  the note-taker, an oekaki site or a desktop app without changes.

See `docs/note-taker-design.md` for the main consumer of this contract.

## 6. Roadmap

The short list, for the owner to edit (ideas inbox, what's next, open
decisions), is `ROADMAP.md` at the repo root. This section keeps the long
version: the decisions and details behind each item.

Each item is one or more feature branches, following the workflow in `CLAUDE.md`. Phase 3's
remaining part (download/open `.minxel` files with optional flatten, indexed PNG export) was
put after the brush engine on 2026-12-25, and done right after it, followed by a document
library in the harness (several drawings in browser storage; see "Multi-document storage"
below).

**Stroke records deferred (owner, 2026-12-25).** Recording strokes for replay (brush engine
PR 2) waits until minxel is usable for long sessions and the owner's changes to how brushes
feel have settled: once strokes are recorded, every change to brush pixels needs an
`ENGINE_VERSION` bump and the old rules kept for replay. Until then, brush pixels can change
freely (only the golden hashes need updating).

| Phase | Feature                                                                    | Status    |
| ----- | -------------------------------------------------------------------------- | --------- |
| 0     | Toolchain and scaffold                                                     | done      |
| 1     | Core document model: palette, layers, history chains                       | done (#1) |
| 2     | WebGL2 renderer and viewport (zoom/pan/rotate, pinch-to-fit snap)          | done (#2) |
| 3     | File format (`.minxel`) and autosave (#3); file download/open + PNG export | done      |
| 4     | Brush engine (#4, #5); stroke records deferred (see below)                 | core done |
| 5     | Real UI (`@minxel/ui`): dedicated small-screen and large-screen UX passes  | started   |
| 6     | Embedding API, packaging, Tauri desktop shell                              | planned   |

### Requirements collected along the way

- **Survive aggressive mobile tab sleep (owner, 2026-12-24).** iOS discards
  backgrounded tabs and reloads them later, wiping everything in memory. The
  working document must be autosaved (e.g. to IndexedDB, in the `.minxel`
  format) and restored on reload, ideally with history. This is separate from
  WebGL context loss, which the renderer already recovers from. It depends on
  the file format, so it lands in phase 3. (Moved ahead of the brush engine
  on 2026-12-24: losing multi-layer test setups to tab sleep was getting in
  the way of testing.) **Implemented in the phase-3 harness:** saves to
  IndexedDB about 1 s after changes stop, and immediately on
  `visibilitychange` → hidden (the moment iOS may discard the tab); restores
  the document, history, view and selected color on load. A session that
  fails to open is kept, marked, never deleted. Storage is host code
  (`apps/web/src/library-store.ts`), per §5.
- **Pixel-art basics (owner, 2026-12-25).** For small canvases and the
  coming brush texture editor:
  - **Pixel grid** at high zoom (done): a renderer pass, fading in from 6×
    to 10× zoom, a line one screen pixel wide just past every pixel edge.
    The line's window starts 0.1 screen px past the edge, so lines don't
    double or vanish when edges land on whole or half screen pixels (as at
    whole-number zooms and fit-to-view);
    `Renderer.grid` turns it off. A coarser grid every N pixels (tiles,
    textures) could come with the texture editor.
  - **Pixel-perfect strokes** (done): one-pixel strokes without L-shaped
    corners, as in Aseprite. `docs/brush-engine.md` §10b.
- **Layer locking (owner, 2026-12-27; built 2026-12-28).** Two locks per
  layer: a **full lock** (no pixel changes at all) and an **alpha lock**
  (paint only where the layer already has paint: strokes recolor existing
  pixels, never add or erase coverage). They follow the hidden-layer rule
  (owner): a locked layer refuses every action on it, undo and redo
  included, "much like if it was invisible", with a message saying why;
  unlocking re-enables them. On an alpha lock, undo and redo still work
  when they don't change where the paint is (owner, 2026-12-28). Saved in
  the file. Details in §2 ("Locked layers").
- **Brush textures stored apart (2026-12-27).** The brush library's record
  (brushes, tips, settings) stays in localStorage, but textures go to an
  IndexedDB database of their own, one record each
  (`apps/web/src/texture-store.ts`): a 512×512 texture is 256 KB of texels
  (a third more as base64), past what localStorage comfortably holds, and
  one record each means an edit rewrites one texture, not all of them. The
  record keeps the textures' order and whether the starter textures were
  given. `BrushLibrary.open` loads both before the interface starts; the
  library itself takes its storage as interfaces (§5), so an embedding host
  can keep brushes anywhere.
- **Fill tool (owner, 2026-12-26; built 2026-12-28).** A bucket fill. An
  empty canvas shows the workspace's checkerboard through (transparency);
  filling makes a background. How it works (`flood.rs`, `Document::fill`):
  - the region is every pixel reachable by steps up, down, left or right
    (never diagonally, so a one-pixel diagonal line holds a fill in: the
    pixel-art convention) through the exact same color, as shown (a removed
    color counts as its replacement; transparent-replaced counts as empty);
  - it **sees the selected layer** by default, or **everything visible**,
    so lineart on one layer holds in a fill on another (owner: the layer by
    default, both are useful), or **the reference layers** (owner,
    2026-12-29): layers marked as lineart (`Layer::reference`, from the
    row's tray; shown by a bookmark on the row), composited, and
    nothing else, so flats painted on their own layer don't stop each
    other, only the lines do. Refused with no reference layer visible
    (`Error::NoReferenceLayers`): it would otherwise fill the whole
    canvas. The mark is how the user works with the layer, like a lock:
    saved (format version 5: the manifest, and a flags byte in history's
    layer blobs, room for colorize's working-layer roles), not history. It
    only ever paints the selected layer;
  - it fills the **connected** area by default, or **every pixel** of the
    tapped color, connected or not (`FillExtent`; owner, 2026-12-28);
  - it runs inside an ordinary edit, one undo step on the layer's history.
    The app fills on pen-down (pen, mouse), ending the edit on lift; a
    finger fills on lift instead, if no second finger joined it, so a
    finger starting a pinch or a two-finger undo tap fills nothing, and a
    big fill can't make such a tap too slow to count;
  - the wrapper and bridge name the choices as the engine does: `source`
    `"layer"`, `"visible"` or `"reference"`, `extent` `"connected"` or `"everywhere"`,
    and `closeGaps`, the widest gap to close (0: don't);
  - **closing gaps (owner, 2026-12-29; built 2026-12-29):** a connected
    fill can close gaps in the lines up to a chosen width (2–32 px, in
    twos: whole-pixel geometry makes an odd width act as the next even
    one; over 32 is refused, `Error::InvalidGapSize`), so a
    lineart with small breaks still holds it in. A morphological opening
    (`gaps.rs`): a round brush of half that width goes wherever it fits
    inside the region, starting from the tap; what it reaches is filled,
    up to the lines. The far side of each closed gap grows back too, and
    the two meet halfway, so the fill ends straight across the gap between
    the line ends (owner: "a straight edge is a reasonable default"; if it
    doesn't work, the lineart probably needs refinement).
    Corners too sharp for it and thin spikes of the region with no wide
    part of their own are filled too; the far side of a closed gap has
    one, so it isn't. (A far side thinner than the brush everywhere would
    be filled: the one way through.) The canvas edge counts as a line (a
    line stopping short of it leaves a gap like any other), and the tap
    itself is always painted. A shape narrower than the brush can't close
    its own gap: tapped inside it, the fill leaks as a plain fill would.
    About 2–4× a plain fill's time, depending on how busy the lines are
    (a whole empty 4096² canvas, 0.34 s natively), and at most about 2.5
    bytes a pixel of the region's box, however dense the lineart (the
    grow-back's queue is 8 bitsets, not a list, which on dense hatching
    had reached 10+ bytes a pixel; review, 2026-12-29);
  - locks as for strokes: refused on a hidden or fully locked layer;
    erasing (the eraser on) refused on an alpha-locked one, where a fill
    only recolors paint (a region's empty pixels stay empty);
  - cost: a scanline fill writing spans as it finds them, with one bit per
    canvas pixel to remember what it has looked at (8 MB at 8192×8192),
    and a queue of waiting seeds, taken oldest first so it stays small (a
    stack let seeds pile up to 330 MB around a fine dither at 8192²). A
    whole 4096×4096 canvas fills in about 0.14 s natively (8192², about
    0.6 s); seeing everything visible costs more with each layer (8192²
    with 8 layers, about 1.8 s), and "every pixel" is a plain scan, about
    5× faster than a connected fill. A fill that changes nothing snapshots
    no tiles for history;
- **Colorize: flats behind lineart (owner, 2026-12-28 and 2026-12-29;
  first pass built 2026-12-29).** Something like Krita's Colorize mask:
  scribble a little color into each area, and get every flat at once. The
  engine is `colorize.rs` (steps and costs in its docs); the session lives
  in the document (`Document::start_colorize`):
  - **working layers** (`layer::Role`): hints and blockers at the top,
    drawn on with any brush and color; the flats preview just under the
    lowest reference layer (hidden until previewed, fully locked: it's
    made, not drawn). Highlighted in the layers panel (owner: different and
    temporary). They're ordinary layers with a saved role, so a session
    survives a reload, and each keeps its own undo;
  - **walls** are the visible reference layers' paint and the blockers;
    the areas between them are found as a fill finds its region, with
    gaps closed as the fill closes them, if asked (owner: available here
    too). Every pixel gets a color (owner: no empty pixels): walls take
    the nearest area's, so flats meet under the lines;
  - an area's color: its hint's; shared by nearest hint if it has several
    (nearest through the area, so a line inside it, open at one end, keeps
    its sides apart); without one, a listed palette color (owner: never a
    new one), not the lineart's, preferably not a hint's, different from
    every area it touches as far as the palette allows (owner: separate,
    non-contiguous colors); picked as if at random, by where the area
    starts, so the same each time and kept as other areas come and go.
    Unhinted areas smaller than the speck size (16 px by default) merge
    into their neighbors (owner: within reason);
  - **preview** writes the flats into the preview layer outside history
    (each one whole; any history the layer had goes). The app shows it
    with the bar's "preview" and remakes it a moment after hints,
    blockers, lineart, palette or settings change: at least 250 ms, and
    three times as long as the last one took, so a slow preview waits for
    a longer pause (it runs on the main thread; a worker could take it
    later);
  - the working layers **come and go together**: one can't be deleted or
    split alone (`Error::WorkingLayer`), and a file with only some of them,
    or two of one, is refused;
  - **apply** makes the flats a new ordinary layer ("Flats", where the
    preview was, selected) and takes every working layer away; **cancel**
    takes them away. Start, apply and cancel are one layers-chain step
    each (batched entries, as split's), so undo brings a session back;
  - the result is one layer; **split by color** (below) turns it into
    alpha-lockable pieces, a separate action because it's useful anyway;
  - cost (natively, lineart of 80 long lines): about 0.5 s at 4096², 0.7 s
    closing gaps; about 6 bytes a pixel at the peak (100 MB at 4096²).
    Areas cost by the area: a dithered lineart with specks 0 (an area of
    every other pixel) peaks near 31 bytes a pixel. Room to make it leaner
    (labels by tile) if big canvases need it.
  - **settled** (owner, 2026-12-30): hidden hints and blockers still
    count (hidden reference layers don't), as built. While the fill tool
    is armed, its bar takes colorize's place, hiding apply and preview:
    fine for now, to revisit if it gets in the way.
- **Split a layer by color (owner, 2026-12-29; built 2026-12-29).** The
  layers panel's ⋯ → "split by color" puts one layer per color in the
  selected layer's place (`Document::split_layer_by_color`): each holds
  just that color's pixels, so it can be alpha-locked and painted alone.
  The way colorize's flats become separate layers, but useful for anything,
  so it's its own action. Details:
  - colors as they _show_: a removed color replaced by another goes with
    that one (its pixels keep their own index, so palette undo still
    works); pixels replaced by transparency show nothing and are left out;
  - pieces in palette order from the bottom, named after the layer and
    their color ("Lines #1a1c2c"), with its visibility and lock and new,
    empty histories; the top piece is selected if the layer was;
  - **one step on the layers chain**: a new batched entry
    (`LayerOp::Batch`, the pieces inserted, then the layer removed; the
    way back is each inverse in reverse order). Undo brings the layer back
    whole, history and all, and selects it. Saved as format version 4;
  - a layer of fewer than two colors has nothing to split: nothing
    changes, and the app says so;
  - **limits**: the pieces go in before the layer comes out, so there must
    be room for all of them and it at once (the layer limit holds inside
    a batch too: loading checks every entry). And each painted tile
    becomes a tile per color in it, so a noisy or dithered layer could
    take up to 255 times its memory; a split making more than
    `MAX_SPLIT_TILES` (256 MiB of tiles) is refused before anything is
    made. Flats split whole even at 8192².
- **Later for fill (roadmap):**
  - filling with a pattern or texture;
  - filling with a texture or a brush;
  - faster connected fills on big canvases (reading tile rows directly,
    rather than pixel by pixel);
  - tool options: a shared segmented control (packages/ui) with arrow-key
    moves between choices, once a second tool has options.
- **Duplicate and merge down (owner, 2026-12-29; built 2026-12-29).**
  Both are one step on the layers chain, and neither is offered for
  colorize's working layers:
  - **duplicate** (`Document::duplicate_layer`): a copy of the pixels
    just above, selected, named "‹name› copy", with the layer's
    visibility, lock and reference mark. Its history starts empty: it's a
    new layer from then on (a copied history would double its memory, and
    undo on the copy would go back past its own making);
  - **merge down** (`Document::merge_layer_down`): the selected layer
    painted over the one below, as it shows (a color replaced by
    transparency lets the pixel below through), into one layer in the
    lower one's place, with its name and reference mark, selected. Each
    pixel keeps its own palette index, so the palette's undo still works.
    The merged layer's history starts empty (its pixels came from two
    histories); undo on the layers chain brings both back, histories and
    all. The upper one goes out first, so the batch never holds more
    layers than before, and a full document (1000 layers) merges too;
  - merge down is refused for the bottom layer, when either layer is
    hidden (the hidden-layer rule) and when the lower one is locked,
    fully or alpha (the merge paints on it). The upper one's own lock
    doesn't matter: it goes, as a locked layer may be deleted.
- **Layer groups (owner, 2026-12-29; built 2026-12-29).** One level
  deep. The owner's decisions: a group's row is selectable for the
  group's own actions (rename, hide, lock, move, duplicate, merge into one
  layer, delete), and drawing with it selected is refused with a message;
  "put in a new group" (layers ⋯) starts one, and layers are dragged in
  and out; hiding a group hides its layers and locking it locks them;
  folded or open is saved with the drawing, not history. Multi-select
  ("group these") may come later. The engine's model:
  - **a group is an entry in the same layer list**, a `Layer` marked as a
    group, with no pixels, sitting directly above the layers in it, which
    name it as their `parent`. So the list stays the stacking order, ids,
    selection and the existing history entries (insert, remove, move,
    rename) all just work, and what walks the list (rendering, fills,
    saving) only skips groups and asks whether a layer shows
    (`Document::shown_at`: it and its group are visible). One new history
    entry, `LayerOp::SetParent`, moves a layer into or out of a group. The
    rules (one level deep; a group's layers together, just below it) are
    checked after every change in debug builds, and on load as history
    replays (`check_groups`);
  - the alternative, a tree (groups owning their layers), would make
    every position two-level and every history entry with it, for a
    one-level feature: the flat list keeps groups a small change;
  - **effective state:** a layer shows only if it and its group are
    visible, and its lock is the stronger of its own and its group's
    (`lock_at`). Every check that said "visible" or "locked" (drawing,
    undo and redo, fills' sources, colorize's lineart, thumbnails, the
    composite, merges) reads these;
  - **whole-group actions:** moving, deleting and duplicating a group take
    its layers with it (one step each); merging a group flattens its
    layers, as they stack, into one layer in its place, with its name and
    lock but not a reference layer, whichever its layers were (refused if
    it or a layer in it is hidden, or it's empty); ungrouping
    takes the group away and leaves its layers in place;
  - **inside a group:** a new layer added from a layer in a group joins
    it, and one added with the group selected goes in at its top;
    duplicates, split pieces and merged layers stay in their source's
    group; merge down stays within a group (a group's bottom layer has
    nothing below to merge into, and nothing merges onto a group);
  - **colorize:** working layers can't be grouped or moved in or out of
    groups, and a group holding one can't be deleted, duplicated, merged
    or ungrouped (a session has one of each). A drawing keeps a layer of
    pixels that isn't a working layer (a group has no pixels), so the
    session's end can't leave just a group. The flats preview goes in the
    lineart's group, if it's in one, since it sits just below it;
  - **file format version 6** carries it all (`docs/file-format.md`).
- **Layers, next:** merging everything visible, and multi-select, may
  come later (`ROADMAP.md`).
- **New drawing menu (owner, 2026-12-30; built 2026-12-30).** Choose the
  dimensions (the device's screen size in its real pixels by default:
  owner) and the starting palette (the default, or one from the palette
  library or a file, edited), and optionally a background color, which
  starts the drawing with a filled "Background" layer under the empty
  "Layer 1". The engine makes that layer as part of the starting state
  (`Document::with_background`), like the starting colors: not history,
  since there's nothing before it to undo to. The app's panel and its
  rules are `apps/web/src/new-drawing.ts`; details in `docs/ui-design.md`.
- **Palettes (owner, 2026-12-29):** a palette library; importing and
  exporting palettes; and a palette swap: bring a palette into an existing
  drawing and remap its colors to the new palette.
  - **Palette files (built 2026-12-30)** are the engine's
    (`palette_file.rs`), so every host reads and writes the same ones:
    `.hex` (Lospec), `.gpl` (GIMP, Aseprite, Krita), `.pal` (JASC) and
    PNG (its distinct colors in reading order) in; `.hex`, `.gpl` and a
    one-pixel-per-color PNG out. The format is told from the bytes, not
    the name. More than 255 colors is refused, not cut short (which to
    drop would be a guess). No I/O: hosts hand in bytes and save what
    comes back.
  - **The library (built 2026-12-30)** is the app's
    (`apps/web/src/palette-library.ts`): named palettes in localStorage
    (a few KB), like the brush library, starting with the starting
    palette. It saves the palette in front of you (the drawing's, or a
    new drawing's), imports and exports files, and starts new drawings.
    Not the engine's: what a library is (per browser, per account, per
    note-taking app) is each host's call.
  - **Palette swap (built 2026-12-31):** `Document::swap_palette` makes
    the new colors the palette, in their order. Each takes an old slot
    that maps to it, recolored in place (or a spare slot already holding
    it, as an undone swap leaves), where the palette's slot order
    allows, or else a new slot. Every other old color is removed and
    _replaced_ by the one it becomes (or by transparency), the same
    mechanism as removing a used color. Pixels keep their indices, no
    layer is touched, and it's one palette-chain entry, so one undo brings
    every old color back. That needed palette entries of more than one
    slot change (`PaletteEdit`; file format 7). The mapping names each
    listed color by index, so one made for an older palette is refused.
    Which new color each old one becomes is suggested by the engine
    (`palette_swap::suggest_mapping`: OKLab distance, or position), so
    every host suggests the same, and changed by the user before swapping;
    the app previews the result through its `PreviewSource` until then
    (`apps/web/src/palette-swap.ts`). Only listed colors are mapped: a
    removed color with no replacement keeps its own. Swaps that need new
    slots use them up until culling reclaims removed ones.
- **Canvas (owner, 2026-12-29):** crop, uncrop (adding canvas around the
  drawing), and scaling the canvas.
- **Select and transform tools (owner, 2026-12-28; built 2026-12-30).**
  Selecting part of a layer, and moving, scaling, rotating or flipping
  what's selected (or a whole layer).
  - **The selection** (`selection.rs`) is a bit per canvas pixel, the
    document's, not a layer's (owner: it survives unlocking a layer), and
    like the view it's not saved and not history of its own; but a
    transform's step carries the selection from before and after it, so
    undoing the transform brings the selection back (owner; in memory
    only, so not after a reload). Rectangles and lasso
    polygons (even-odd, pixel centers), combined by replace, add or
    subtract. The renderer draws it from a mask texture: crawling ants one
    screen pixel wide at any zoom (`dFdx`/`dFdy` edge test) and a dark wash
    over the rest (owner).
  - **A transform** (`transform.rs`) lifts the selected pixels of the
    active layer into a floating copy and _places_ them by an affine map
    as often as the host likes, all inside the layer's one pending edit:
    each placement puts back the tiles the last one covered, then stamps
    again. So the preview is exactly the result, commit is one step on
    the layer's chain (owner), and cancel restores everything. While it's
    on, the document is mid-edit: the engine refuses everything else
    (`TransformInProgress`), and the app keeps the transform before any
    other action instead (owner: anything you do finishes it).
  - **Resampling:** nearest neighbor, each placed pixel the lifted pixel
    under its center mapped back. No new colors; flips, quarter turns and
    whole-pixel moves exact. Cost grows with the box: a whole painted
    iPad Pro 12.9-sized layer (2732 × 2049) places in about 30 ms
    natively, an 8192 × 6144 one in about 370 ms, with about 200 MB more
    memory while transforming (review, 2026-12-30). The app places at most
    once a frame, and never the same map twice; faster big transforms are
    a roadmap item.
  - **Locked layers** (either lock) refuse transforms (owner): lifting
    erases what it lifts.
  - **The app** keeps the box as parameters (move, scale, turn), not a
    product of matrices, so quarter turns stay exact; it snaps moves and
    sizes to whole pixels and the box's left and top to pixel edges, and
    has its own working undo and redo until done (owner;
    `apps/web/src/transform-session.ts`).
- **Real UI (owner, 2026-12-26).** Visual language and layout decisions live
  in `docs/ui-design.md`.
- **Document navigator window (owner).** A small overview of the whole
  document, with zoom in/out buttons that step through **whole-number zoom
  levels** (100%, 200%, 300%…, and 1/2, 1/3… when zoomed out) so pixels are
  even. Pinch zoom stays free-form; fractional zoom is an accepted compromise.
- **No fit button (owner, decided).** Zooming out until the whole document
  would fit on screen, by pinch or Ctrl+wheel, glides to a fitted view when
  the gesture ends (the Procreate pattern). The fitted view:
  - keeps the **nearest 90° rotation** rather than forcing the drawing
    upright, because the owner locks device orientation and turns the drawing
    instead;
  - lands **near where the gesture ended**, not dragged to the center. It
    moves only as far as needed to keep the whole document on screen;
  - fills **90%** of the tighter dimension (80% was tried and felt too roomy;
    the cramped feel had come from forced centering);
  - **rounds down to a whole-number zoom** (100%, 200%, ½…) if one is within
    15% below, for even pixels;
  - happens only after a **deliberate zoom-out**: the gesture must end at
    least 15% more zoomed out than it began. Pans and twists while already
    fitted wobble the scale slightly and must not snap (owner: "I pinch
    pretty authoritatively when I want to snap");
  - is skipped for documents so small they'd fit even at maximum zoom, which
    would otherwise trap the view at "fit".

  Implemented in phase 2 as `Renderer.snapToFitIfZoomedOut({ startScale,
focus })`, with `fitState()`, `fitScale()` and `wholeZoomBelow()` in the
  viewport module.

- **Two-finger tap = undo, three-finger tap = redo (owner).** A tap is a touch
  gesture under 350 ms in which no finger moves more than 15 px. A recognized
  tap restores the view, undoing the nudge the fingers gave it. Implemented in
  the phase-2 harness; it moves to `@minxel/input` with the rest of the gesture
  handling.
- **Autosave needs a "pixels changed" signal (done in phase 3).**
  `Document::revision()` is bumped on every change worth saving (finished
  strokes, undo/redo, palette, layers, active layer/chain). Reading it
  consumes nothing, so any number of watchers can use it. A second _view_ of
  one document (the navigator) still needs per-tile change tracking beyond
  the renderer's single-consumer dirty-tile drain (§3).
- **Autosave keeps full history (owner, decided).** Once minxel is complete
  enough for multi-hour sessions, measure how large saved history gets. If
  needed, especially on lightweight devices, add automatic history trimming
  (keep the last N actions per chain, flatten the rest into the layer's
  pixels).
- **Manual save: optional "flatten history" (owner; done in phase 3).**
  Saving a working file offers to drop history, keeping palette-indexed
  layers: `Document::to_bytes_without_history` (TS: `save({ history: false })`),
  the same format with every chain empty. The harness's File section has it
  as a "with history" checkbox.
- **Long-term readable exports (owner).** If the notes app ever dies, drawings
  must still open in ordinary software. Export to common image formats, with
  **PNG as the default**. PNG has an _indexed-color_ mode (a palette of up to
  256 colors, plus a transparency entry for index 0), which matches minxel's
  pixel model exactly: a flattened document exports losslessly as an 8-bit
  indexed PNG, small and readable everywhere, with the palette preserved.
  Other formats (lossless WebP, GIF) can come later if wanted. **Done in
  phase 3:** `Document::export_png(scale)` (TS: `exportPng({ scale })`) writes
  the visible layers as an indexed PNG, optionally enlarged by a whole number
  for sharing pixel art (up to 64×, at most 64 Mpx). Later: expose those
  limits to hosts, so a real UI can offer only the scales that work for the
  canvas size (the harness offers fixed choices and reports the error).
- **Multi-document storage (done in the harness, 2026-12-25).** The harness
  keeps a **library** of drawings in IndexedDB (`apps/web/src/library-store.ts`):
  a small record per drawing (name, dates, size, thumbnail) for listing, the
  drawing itself (`.minxel` bytes, view, pencil color) in a separate store,
  and which one is open. The library screen lists them with thumbnails and
  can create, import, open, rename, duplicate and delete; "new" and "import"
  add drawings instead of replacing one. Version-1 storage (one session) is
  migrated on first load. A drawing that fails to open stays listed with the
  reason, never deleted automatically; at startup the next drawing that
  opens is shown instead. Thumbnails come from the engine
  (`Document::thumbnail_rgba`: any paint in a block shows, so thin lines
  survive; cost grows with painted pixels, ~170 ms native per fully painted
  8192² layer), made when the library is shown or the drawing left, not on
  autosaves (`thumbnailAt` marks a stale one, so the next look redraws it).
  Another tab blocking a storage upgrade, or upgrading it, shows a notice.
  **Later:** autosave rewrites the whole `.minxel` bytes even when only the
  view changed (now also on each library visit); store view and color
  separately, or skip unchanged writes, if large histories make it slow.
  **Still open:** two tabs on the _same_ drawing overwrite each other (last
  writer wins). The real host needs an ownership or locking rule (e.g. Web
  Locks, or a BroadcastChannel that tells other tabs to step back).
- **UX passes (owner).** Both small-screen (phones, including small phones)
  and large-screen UX need dedicated design passes. The current page is a
  debug harness, not a UI.

### Loose ends after textures (2026-12-27)

Things noticed while building and reviewing brush textures (PR #15) that
aren't covered elsewhere. None blocks anything; each is worth a look when
its area is next touched.

- **Library organization (owner; started 2026-12-27).** The engine now
  makes enough kinds of brushes, tips and textures that the studio's flat
  lists needed organizing. The owner's first round: drag-and-drop
  reordering, groups one level deep (foldable; items move in and out or
  sit ungrouped), and picking out unused tips and textures. Built as an
  **arrangement** per list (`apps/web/src/arrangement.ts`): ids and groups
  only, kept apart from the items, saved in the brush library's record
  (`arrangements`), and fitted to the items really there on every load
  (unknown ids dropped, new ones added at the end), so it can't disagree
  with them for long. The record's version stays 1: the field is new, and
  a record without it lays out flat in its stored order. UI: ui-design.md,
  "Organizing the libraries". Layer groups (roadmap) would reuse the
  interface, but not the storage: layers live in the document and their
  grouping would be a layers-chain operation, with undo.
- **No way to back up or move the brush library.** Brushes and tips live in
  localStorage and textures in IndexedDB, in this browser only. Clearing
  site data loses them, and there's no export/import (ui-design.md's
  "sharing brushes" is the same need). It may fit with library
  organization: a brush pack file holding brushes, tips and textures.
- **Two tabs editing the brush library:** the record is last-writer-wins
  (a tab only writes what it changed, but a whole record at a time), and
  textures are written one by one, so two tabs editing at once can mix
  their results. Same shape as the drawing library's open question above.
- **Textures travel as JSON on every stroke.** A brush goes to the engine
  as JSON at each stroke start (and each `brushProblem` check), texels
  included: up to ~350 KB of base64 to encode and parse per pen-down for a
  512×512 texture. Fine at starter sizes. If big textures make pen-down
  lag, register textures with the engine once (by id and revision) and let
  brushes refer to them. The per-pixel cost of textured stamps is noted
  separately (docs/brush-engine.md §6, "Cost").
- **Texture editor details:**
  - after an edit the library refuses, the editor shows the library's
    texture again but its undo history keeps the refused step. Unreachable
    today (the editor only makes textures the engine accepts), but real if
    the engine ever checks textures against each brush;
  - it doesn't redraw when the theme changes, only on its next update.
- **Textured brush samples look sparse** in the brush lists: samples are
  drawn small (a 13 px stamp, a 5 px stroke), so a texture shows only a few
  texels. Drawing textured samples bigger was offered; not decided.
- **iPad page zoom is a compromise (owner: "navigable").** Double-tap zoom
  is cancelled on drawing surfaces and a stray zoom snaps back once the
  fingers lift. The snap-back and the tap blurring a text field were only
  tested in headless Chrome. If zooms come back, look there first.
- **No automated browser tests.** The studio, the editors and the touch
  gestures were checked with ad-hoc headless Chrome scripts that aren't in
  the repo. A small smoke suite (Playwright, or the Chrome DevTools
  Protocol directly) would catch things like the texture editor's bug where
  coalesced pen events had no target. Such scripts should wait for the app
  to be ready, not a fixed time: the first load after Chrome starts is
  sometimes still running when a fixed wait ends.
