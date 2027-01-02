# The `.minxel` file format, version 6

This is the specification for minxel working files: documents saved with their
palette, layers and full history. It's written so someone could read or write
these files **without minxel's code**. Minxel files must stay readable even if
minxel itself stops being maintained.

The reference implementation is `crates/minxel-core/src/format/`.

## Overview

A `.minxel` file is a standard **zip archive**. Its entries:

| Entry             | Compression | Contents                                               |
| ----------------- | ----------- | ------------------------------------------------------ |
| `mimetype`        | stored      | the ASCII text `application/x-minxel`, no newline      |
| `manifest.json`   | deflate     | document size, palette, layer list, state (UTF-8 JSON) |
| `layers/<id>.png` | stored      | one per live layer: its pixels as an 8-bit indexed PNG |
| `history.bin`     | deflate     | every history chain (binary, described below)          |

`mimetype` comes first and uncompressed, so tools can identify the file from
its first bytes (the same convention as OpenDocument and OpenRaster). Readers
should find entries by name, not position.

**Without any minxel software:** unzip the file and open any `layers/*.png` in
an image viewer. Each layer shows in its real colors, with transparency. To
see the whole picture, stack the layers in the manifest's order, bottom
first, skipping hidden ones.

Writers produce deterministic output: every entry's timestamp is
1980-01-01 00:00:00 (the zip epoch) and no varying metadata is written, so
the same document always produces the same bytes.

### The zip subset

minxel uses a small, plain subset of zip, which any zip tool reads and
writes. A reader may (and the reference implementation does) refuse
archives outside it:

- one end-of-central-directory record, ending exactly at the end of the file
  (an archive comment is allowed: its declared length must account for the
  remaining bytes exactly);
- a single disk (no split archives), and **no zip64** extensions;
- at most **4096 entries**, names at most 1024 bytes, no two entries with the
  same name;
- each entry **stored** (method 0) or **DEFLATE**-compressed (method 8), not
  encrypted, with its sizes and CRC-32 in the central directory;
- entries placed in order before the central directory, without overlapping.

Extra fields, entry comments, data descriptors and additional entries (such
as the folder entries and `__MACOSX/` metadata that archive tools add when
re-zipping) are allowed and ignored. Each entry's CRC-32 is verified.

## The pixel model

Every pixel is a **palette index**, 0–255. Index 0 means transparent. Indices
1 and up refer to **palette slots**, which hold an opaque RGB color. A slot can
be _listed_ (offered in the palette UI) or _unlisted_ (removed from the UI but
kept, because pixels or history may still use it). Unlisted slots render
exactly like listed ones, unless they were **replaced**.

A removed color can be _replaced_ by another slot, or by transparency: its
`replacedBy` names the slot (0 = transparent), and every pixel holding the
removed index shows that slot instead, as if it held that index. A
replacement can itself have been replaced; follow the chain until a slot has
none. (minxel never writes a loop; a reader that finds one should treat those
pixels as transparent. minxel walks at most 256 steps.) The pixels keep their
own index, which is how undoing the removal brings them back.

## `manifest.json`

```json
{
  "format": "minxel",
  "version": 5,
  "width": 512,
  "height": 384,
  "palette": [
    { "color": "#222034", "listed": true },
    { "color": "#be3228", "listed": false },
    { "color": "#5a6988", "listed": false, "replacedBy": 1 }
  ],
  "layers": [
    { "id": 1, "name": "sky", "visible": true, "lock": "alpha" },
    { "id": 2, "name": "lines", "visible": true, "reference": true },
    { "id": 3, "name": "Layer 3", "visible": false }
  ],
  "activeLayer": 3,
  "activeChain": { "kind": "layer", "layer": 3 },
  "nextLayerId": 5
}
```

| Field             | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `format`          | always `"minxel"`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `version`         | format version; this document describes `6`. Readers must refuse versions they don't know.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `width`, `height` | canvas size in pixels, 1–8192 each                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `palette`         | slots 1, 2, 3… in order (array position + 1 = palette index), at most 255. `color` is `#rrggbb`. Optional `replacedBy`: see the pixel model.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `layers`          | live layers, **bottom first**. `id`s are unique positive integers. Optional `lock`: `"alpha"` or `"full"` (left out when unlocked). Optional `reference`: `true` for a reference layer, lineart that fills can see from other layers (left out when not; version 5 on). Optional `role`: a colorize working layer, `"hints"`, `"blockers"` or `"flats"` (left out for an ordinary layer; version 5 on; a file has one of each, or none, and so must every state its layers history undoes or redoes to). Optional `group`: `true` for a layer group (see below; version 6 on). Optional `parent`: the id of the group the layer is in (version 6 on). Optional `folded`: `true` for a group shown folded shut (version 6 on). |
| `activeLayer`     | id of the layer that drawing goes to (must be a live layer)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `activeChain`     | no longer used; written for older readers, ignored when read (see below)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `nextLayerId`     | the id the next new layer will get; greater than every layer id in the file, including deleted layers kept in history                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |

`activeChain` named the history chain undo and redo acted on, until undo and
redo came to name their chain (2026-12-28). It's still written, always as
`{"kind":"layer","layer":<activeLayer>}`, because version 3 readers from
before then require it. Readers ignore it, and it may be absent; older files
may also say `{"kind":"palette"}` or `{"kind":"layers"}`. It goes at the
next format version.

Readers should ignore fields they don't recognize.

**Layer groups** (version 6 on). A group is an entry in `layers` like any
other, with `group: true`, standing for the layers directly below it that
name it as their `parent`. It has a name, visibility and lock, which apply to
every layer in it: a layer shows only if it and its group are visible, and
its lock is the stronger of its own and its group's (full over alpha over
none). A group has no pixels (its PNG is fully transparent) and no history of
its own. Groups go one level deep. The rules, which every state the layers
history undoes or redoes to must keep too:

- a group's layers come directly below it, together: each layer with a
  `parent` sits just below its group or just below another layer of the same
  group (a group with no layers is fine);
- a group has no `parent`, `reference` or `role`; only a group is `folded`.

## `layers/<id>.png`

One per entry in `layers`, named by layer id. Each is a PNG with:

- color type **3 (indexed)**, bit depth **8**, the canvas's width and height;
- a `PLTE` chunk containing **every** palette slot including index 0
  (`palette.length + 1` entries; entry 0's RGB is meaningless). A replaced
  slot's entry holds the color it shows (its replacement's), so ordinary
  viewers see what minxel shows;
- a `tRNS` chunk making index 0 transparent, and any slot replaced by
  transparency; everything else is opaque. Readers take colors from the
  manifest, not from `PLTE`/`tRNS`.

Each pixel's index _is_ the palette index. Every index must be less than
`palette.length + 1`.

## `history.bin`

Minxel keeps several independent **history chains**: one per layer (pixel
edits), one for the palette, and one for the layer list (add, delete, move,
rename). Each chain is an **undo stack** and a **redo stack**.

### Encoding primitives

- **varint**: unsigned LEB128. 7 bits per byte, least significant group first,
  high bit set on every byte except the last. At most 10 bytes.
- **byte**: one raw byte.
- **bool**: one byte, `0` or `1`.
- **string**: varint byte length, then that many bytes of UTF-8.
- **tile**: exactly 4096 bytes: a 64×64 block of palette indices, row by row.

Layers are divided into **64×64 tiles**, numbered row by row:
`tiles_across = ceil(width / 64)`, and tile `t` covers columns
`(t % tiles_across) * 64 …` and rows `floor(t / tiles_across) * 64 …`. Tiles
on the right and bottom edges extend past the canvas. Those extra pixels are
stored but meaningless. Writers set them to 0; readers should ignore them
(the reference implementation zeroes them on load).

### Structure

```text
history.bin   = chain<palette entry>
                chain<layers entry>
                varint layer_count             (must equal the manifest's layer count)
                chain<tile entry> × layer_count (in manifest order, bottom first)

chain<E>      = varint n, E × n                (undo stack)
                varint n, E × n                (redo stack)
                Each stack is in push order: its LAST entry is the one undo
                (or redo) applies next. For the undo stack that's oldest
                action first; for the redo stack, the most recently undone
                action is last.

palette entry = varint n (1 to 255), slot change × n   (each slot at most once)
                (before version 7: exactly one slot change, no count)
slot change   = byte slot_index (1…), byte r, byte g, byte b, bool listed,
                bool replaced, then if replaced: byte replaced_by (0 = transparent)
                (version 1 files: the change ends after `listed`)

layers entry  = byte tag, then by tag:
                  0  Insert:  varint position, layer blob
                  1  Remove:  varint position
                  2  Move:    varint from, varint to
                  3  Rename:  varint position, string name
                  4  Batch:   varint n (1 or more), then n layers entries,
                              none of them a Batch (version 4 on)
                  5  SetParent: varint position, varint group id (0: none)
                              (version 6 on)

tile entry    = varint n, (varint tile_index, tile slot) × n
                (tile indices strictly increasing)
tile slot     = byte 0                         (the tile was empty)
              | byte 1, tile                   (the tile's contents)

layer blob    = varint id, string name, bool visible, byte lock, byte flags,
                varint parent (0: none),
                varint n, (varint tile_index, tile) × n   (non-empty tiles, increasing)
                chain<tile entry>              (that layer's own history)
                (lock: 0 none, 1 alpha, 2 full. Version 1 and 2 blobs
                 have no lock byte: those layers are unlocked)
                (flags: bit 0 set for a reference layer; bits 1-2 a
                 colorize role, 0 none, 1 hints, 2 blockers, 3 flats; bit 3
                 a layer group, bit 4 a group folded (version 6 on); other
                 bits must be 0. Blobs before version 5 have no flags byte,
                 and before version 6 no parent)
```

Positions count layers from 0 at the bottom of the stack.

### What an entry means

Each entry stores **the change that applying it would make**, and applying an
entry turns it into its own opposite. That's how minxel implements undo and
redo with a single copy of the data:

- **undo**: pop the last entry of the undo stack, apply it, push the resulting
  (inverted) entry onto the redo stack;
- **redo**: the same, from redo to undo.

Applying each kind of entry:

| Entry     | Applying it                                                                       | Becomes                                 |
| --------- | --------------------------------------------------------------------------------- | --------------------------------------- |
| palette   | swap each stored slot (color, listed, replacement) with palette slot `slot_index` | the slots' previous values              |
| tile      | swap each stored tile slot with the layer's tile at `tile_index`                  | the tiles' previous contents            |
| Insert    | insert the stored layer at `position`                                             | Remove at `position`                    |
| Remove    | remove the layer at `position`                                                    | Insert of that layer                    |
| Move      | take the layer at `from`, put it at `to`                                          | Move with `from`/`to` swapped           |
| Rename    | swap the stored name with the name of the layer at `position`                     | the layer's previous name               |
| SetParent | swap the stored group id with the group of the layer at `position`                | the layer's previous group              |
| Batch     | apply its entries in order, each to the list the one before left                  | each entry's opposite, in reverse order |

A Batch is several layer changes taken as one step: splitting a layer by
color inserts its pieces and removes it, all undone at once. Within a batch
every position is checked as it applies, just as single entries are, and so
is the layer limit: the list may never hold more than 1000 layers, even for
a moment in the middle of a batch. A batch inside a batch is refused. (Until
layer groups came, 2026-12-29, a batch was called a Group; the tag is the
same.)

So the most recent undo entry, applied to the current document, gives the
state before the last action. Deleted layers have no PNG. They live,
pixels and history included, inside an Insert entry's layer blob.

A reader that only wants the current picture can ignore `history.bin`.

A file **saved without history** (`Document::to_bytes_without_history`) has
the same layout with every chain empty (two zero lengths each), so it needs
nothing special to read. Its deleted layers are gone with the history that
held them.

## Validity rules

A reader must refuse a file (not crash or half-load it) if any of these fail:

- the archive falls outside the zip subset above, an entry's CRC-32 or
  sizes don't match its data, the `mimetype` is wrong, or a required entry
  is missing;
- `version` is unknown, the size is outside 1–8192, there are more than 255
  palette colors, or a color isn't `#rrggbb`;
- there are no layers or more than 1000, a layer id is 0 or duplicated, or
  `nextLayerId` isn't greater than every layer id (live, or in history);
- a layer name (in the manifest, a Rename entry or a layer blob) is longer
  than 256 bytes of UTF-8;
- `activeLayer` isn't a live layer;
- a layer PNG isn't 8-bit indexed at the canvas size;
- a layer's `lock` (manifest) or lock byte (layer blob) isn't one listed above;
- a layer blob's flags byte has a bit set other than bits 0-4 (bits 0-2
  before version 6), or a manifest `role` isn't one listed above;
- the layer list breaks the layer groups rules above (in the manifest, or
  in any state replaying a layers-chain stack gives), or a group has pixels
  or history (in its PNG, its chain, or a layer blob);
- any pixel, anywhere (PNG, tile entry, layer blob), uses an index at or above
  `palette.length + 1`;
- a palette entry changes no slot, or one slot twice;
- a slot change's `slot_index` is 0 or out of range, or a replacement
  (manifest or palette entry) names a slot at or above `palette.length + 1`;
  a tile index is out of range or out of order;
- replaying a layers-chain stack from its last entry to its first (the
  order undo, or redo, would apply them) against the live layer list ever
  needs an out-of-range position, duplicates a layer id, removes the last
  layer, or grows the list past 1000 layers;
- `history.bin` has trailing bytes after the structure above.

**Memory limits.** A small file can describe a huge amount of data, through
compression or through counts. Readers should cap what a load may allocate
and refuse files that exceed it, rather than run out of memory. The reference
implementation reads the zip container itself, checking every size against
the file before trusting it, and charges file-controlled allocations at their
real size before making them (the entry index, entry contents at their
declared size, decoded layer pixels, painted tiles, history entries and
tiles, deleted layers, the parsed manifest). It releases temporary buffers
once freed, so a budget (1 GiB by default, adjustable by the host) bounds the
load's peak memory, give or take ~48 KB of decoder working state. It refuses
a `manifest.json` larger than the most the engine can write (~1.6 MiB) and
checks everything the manifest alone can show (ids, names, layer count,
active layer) before decoding any pixels.

## Versioning

New versions increase `version`. Readers refuse files with a higher version
than they know, with a clear message, rather than guess. Additive, backward
compatible changes (a new optional manifest field) may keep the version.
Readers ignore unknown fields.

| Version | Change                                                                                                                                        |
| ------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| 1       | the first format                                                                                                                              |
| 2       | replaced colors: `replacedBy` in the manifest, and the replacement field in palette history entries                                           |
| 3       | layer locks: `lock` in the manifest's layers, and a lock byte in layer blobs                                                                  |
| 4       | batched layers entries (tag 4, Batch): one undo step for several layer changes                                                                |
| 5       | reference layers and colorize roles: `reference` and `role` in the manifest's layers, a flags byte in layer blobs                             |
| 6       | layer groups: `group`, `parent` and `folded` in the manifest's layers; flag bits 3-4 and a parent in layer blobs; the SetParent entry (tag 5) |
| 7       | palette entries of several slot changes (a count first): a palette swap is one step                                                           |
