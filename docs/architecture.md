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

## 2. Layers and history

### History chains (Decided 2026-12-24)

A document has several independent history **chains**:

| Chain         | Records                                          | Count         |
| ------------- | ------------------------------------------------ | ------------- |
| layer chain   | pixel edits to that layer                        | one per layer |
| palette chain | adding, recoloring and removing palette colors   | one           |
| layers chain  | structural operations: add, delete, move, rename | one           |

- **Undo and redo act on the active chain.** Performing an action makes its
  chain active: selecting or drawing on a layer activates that layer's chain,
  editing the palette activates the palette chain, and a layer operation
  activates the layers chain.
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
- **Not recorded in any chain:** view state such as layer visibility, the
  selected layer and the selected color.
- **When the active layer is removed** (deleted, or its add undone), the
  layer that was below it becomes active, or the new bottom layer if it was at
  the bottom. That reverses "add above the active layer" exactly.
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
  brush:   BrushSnapshot   // shape, size, ratio, angle, spacing at stroke time
  color:   u8              // palette index
  engine:  u16             // brush-engine version that rendered it
  samples: { x, y, pressure, dt }[]   // quantized; ~8 bytes each before compression
}
```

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
- Layer IDs are currently counters local to a document. Syncing across devices
  (see the note-taker brief) will need globally unique IDs. Decide when sync
  design starts.

### Notes for upcoming phases

From the review of the core model (2026-12-24):

- **Brush engine:** `Layer::set_pixel` looks up the edit's tile snapshot map on
  every pixel. Fine for 1-pixel lines, but brush stamps write thousands of
  pixels per stamp, mostly in one tile. Cache the last-touched tile (or keep a
  per-tile "touched this edit" flag), still emitting a sorted entry at
  `end_edit` for determinism.
- **Renderer:** mutations currently report only "something changed". The GPU
  renderer needs to know _which_ tiles of which layers changed (after strokes,
  undo, redo and layer operations) and when the palette changed, so it can
  upload only those. Add dirty-tile tracking that the renderer drains.
- **Compositing:** `composite_rgba` builds the whole image at once. Export and
  thumbnails at large sizes should composite by region instead (see
  `MAX_DIMENSION`).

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
| `packages/ui` (`@minxel/ui`)         | TS       | default UI as web components (`<minxel-painter>`)                        |
| `apps/web`                           | TS       | dev/demo app; later a Tauri desktop shell                                |

`render`, `input` and `ui` are created when their phases begin, not before.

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

## 4. File format

**Proposed: `.minxel` = a zip container**, similar in spirit to OpenRaster (`.ora`).

```
manifest.json         // format version, canvas size, palette, layer order/names/visibility
layers/<id>.png       // 8-bit grayscale PNG of palette indices (lossless, inspectable)
history/<id>.bin      // optional per-layer history (absent once flattened)
thumbnail.png         // flattened RGBA preview, for file browsers and note embeds
```

Export: flattened PNG and WebP. Later perhaps indexed PNG or GIF, which can keep
the palette when the image fits in one.

## 5. Embedding contract

**Proposed:** the host owns storage and sync, and minxel owns editing.

- The host passes minxel a document (bytes or a parsed object).
- minxel emits change events and can serialize on request.
- minxel never does network or filesystem I/O itself. That keeps it usable in
  the note-taker, an oekaki site or a desktop app without changes.

See `docs/note-taker-design.md` for the main consumer of this contract.
