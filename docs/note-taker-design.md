# Note-taker: design brief (draft, for handoff)

A living brief for a separate project: a self-hosted note-taking app with minxel
as a central component. It's refined alongside minxel, and handed to another
agent or project once it's coherent. **This repo does not build the note-taker.**
This file exists to keep minxel's design compatible with it.

Status legend: **Decided** · **Proposed** · **Open**

---

## Goals (Decided)

- **Self-hosted**: a sync server on a private machine the owner controls.
- **Many local clients**: native or local apps on several devices (desktop,
  tablet, small phone). Each works offline and syncs when it can reach the server.
- **Drawings are first-class**: minxel documents live inside notes, not as
  attachments bolted on.
- **The stack is undecided** and should stay flexible.

## How minxel fits (Proposed)

- minxel is embedded as a library (`@minxel/core` plus optionally `@minxel/ui`).
  The note-taker owns storage and sync. minxel only edits documents it's handed
  and reports changes. See `docs/architecture.md` §5.
- A note references drawings by ID. The `thumbnail.png` inside each `.minxel`
  file lets a note render a preview without starting the editor.
- **Longevity (owner requirement):** if the notes app stops being maintained,
  notes and their drawings must stay readable by other programs. Store or
  export each drawing as a flattened **indexed PNG** alongside the `.minxel`
  working file, so the plain-files view of a notebook is useful without any
  minxel code.

## Sync and minxel's data model

minxel's design gives sync some useful properties:

- **Per-layer history means independent change streams.** Two devices editing
  _different_ layers of one drawing can merge without conflict: each layer's
  history is appended to separately.
- **Same-layer conflicts** are the hard case. Options:
  1. Keep both: the conflicting device's work becomes a duplicate layer.
     Simple and lossless, and fits the layered mental model.
  2. Replay: stroke records are raw input, so one device's strokes could be
     replayed on top of the other's. This only works if the brush engine is
     deterministic, which minxel already requires.
  3. Last-writer-wins per layer. Simple, but loses work.
- **The palette is document-wide**, so concurrent palette edits need their own
  rule. Per-entry last-writer-wins is probably fine.
- **Flattened layers** sync as plain rasters.

**Open:** which conflict strategy to use. Option 1 is the likely starting point.

## Open questions for the note-taker itself

- Note format: Markdown with embedded drawing references? A block-based document?
- Sync mechanism: a CRDT library such as Automerge or Yjs, a custom
  operation-log server, or file-level sync such as Syncthing with conflict
  files. Note that minxel's per-layer history is already close to an operation
  log.
- Client stack: web plus Tauri (desktop and mobile), Capacitor, or native shells
  around a shared web core.
- Auth and encryption: is end-to-end encryption wanted, or is server trust enough?
- Search: OCR or handwriting recognition on drawings? Probably out of scope at first.

## Requirements this places on minxel

These are constraints minxel should honor, collected as we go:

- [ ] Core must run headless, with no DOM, so a server can read and validate
      `.minxel` files and generate thumbnails.
- [ ] Documents and layers need stable unique IDs (UUIDs), not array positions.
- [ ] History entries should be individually serializable and appendable. Sync
      wants to send deltas, not whole files.
- [ ] Brush-engine determinism and versioning (already required for replay).
- [ ] UI must work on small phone screens.
