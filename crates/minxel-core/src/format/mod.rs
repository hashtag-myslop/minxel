//! The `.minxel` file format: saving and loading whole documents, history
//! included. The full specification is in docs/file-format.md.
//!
//! A `.minxel` file is a **zip archive** containing:
//!
//! | Entry               | Contents                                                   |
//! |---------------------|------------------------------------------------------------|
//! | `mimetype`          | `application/x-minxel` (first, uncompressed, so tools can identify the file) |
//! | `manifest.json`     | size, palette, layer list, active layer, format version       |
//! | `layers/<id>.png`   | each live layer's pixels as an 8-bit **indexed PNG** carrying the palette |
//! | `history.bin`       | every history chain, binary (see `chains`)                 |
//!
//! Indexed PNGs mean that unzipping a working file and opening a layer in any
//! image viewer shows its real colors. The palette lives in the PNG and index
//! 0 is marked transparent.
//!
//! Two rules shape the code:
//! - **Saving is deterministic.** The same document always produces the same
//!   bytes: fixed zip timestamps, a fixed entry order, no clock. Identical
//!   files make diffing and syncing simpler.
//! - **Loading trusts nothing.** Files can be truncated, corrupted, made by a
//!   newer minxel, or crafted. Everything is validated before a `Document` is
//!   built, so the engine's invariants hold for loaded documents exactly as
//!   for new ones. Cheap checks (the manifest alone) run before expensive
//!   decoding, and file-controlled allocations are charged at their real size
//!   to a memory `Budget` first (see `budget`). A bad *or merely enormous*
//!   file is an error, not a crash. That matters because in WebAssembly,
//!   running out of memory aborts the engine.
//!
//! The zip container itself is read and written by minxel's own strict
//! `container` module, not a general zip library; see there for why.

mod budget;
mod chains;
mod codec;
mod container;

pub use budget::DEFAULT_LOAD_BUDGET;

use std::collections::{HashMap, HashSet};
use std::io::{Cursor, Write};
use std::mem::size_of;

use serde::{Deserialize, Serialize};

use crate::document::{
    Document, LayerOp, MAX_DIMENSION, MAX_LAYERS, MAX_NAME_BYTES, Parts, check_groups,
};
use crate::error::Error;
use crate::history::History;
use crate::layer::{Layer, LayerId, Lock, Role};
use crate::palette::{MAX_SLOTS, Palette, Rgb, Slot, TRANSPARENT};
use crate::raster::{Raster, TILE_AREA, TILE_SIZE};
use budget::Budget;
use container::{Method, ZipReader, ZipWriter};

/// The format version this code writes. Files with a higher version were made
/// by a newer minxel and are refused rather than half-read.
///
/// - 1: the first format.
/// - 2: removed palette colors can carry a replacement (`replacedBy` in the
///   manifest, an extra field in palette history entries). Version 1 files
///   still load.
/// - 3: layer locks (`lock` in the manifest's layers, a byte in history's
///   layer blobs). Earlier files load with every layer unlocked.
/// - 4: batched layers-chain entries (splitting a layer by color is one
///   step: `history.bin`'s Group entry). Nothing else changed: earlier
///   files load as they are.
/// - 5: reference layers and colorize's working layers (`reference` and
///   `role` in the manifest's layers, and a flags byte in history's layer
///   blobs: bit 0 the mark, bits 1-2 the role). Earlier files load with
///   neither.
/// - 6: layer groups (`group`, `parent` and `folded` in the manifest's
///   layers; flag bits 3-4 and a parent id in history's layer blobs; the
///   layers chain's SetParent entry, tag 5). Earlier files load with none.
/// - 7: palette entries hold one or more slot changes, a count first (a
///   palette swap is one step). Earlier files' entries are one change each.
pub const FORMAT_VERSION: u32 = 7;

/// The `mimetype` entry's contents.
pub const MIME_TYPE: &str = "application/x-minxel";

/// Largest `manifest.json` accepted, worked out from the document limits so
/// that anything the engine saves always fits: per layer, a name of up to
/// `MAX_NAME_BYTES` that JSON may escape at up to 6 bytes per byte (`\u0001`)
/// plus ~128 bytes of fields; per palette slot, ~64 bytes; plus slack for
/// the rest. About 1.6 MiB: real manifests are a few KB.
const MAX_MANIFEST_BYTES: usize =
    MAX_LAYERS * (6 * MAX_NAME_BYTES + 128) + MAX_SLOTS * 64 + 64 * 1024;

/// What parsing the manifest is charged: four times its text plus a fixed
/// amount for the structs. The parser decodes strings through a scratch
/// buffer that grows by doubling (briefly up to ~2× the longest string, old
/// and new block together during a copy) before copying the result out
/// (~1× more); 4× covers that with room to spare. That bound holds
/// because the manifest types are parsed without buffering (no internally
/// tagged enums; unknown fields are skipped, not stored) and the layer and
/// palette lists stop growing at their limits (see `bounded_list`).
fn manifest_parse_cost(manifest_len: usize) -> usize {
    4 * manifest_len + 128 * 1024
}

// ----- manifest ---------------------------------------------------------------
// `#[derive(Serialize, Deserialize)]` makes serde generate the JSON conversion.
// `rename_all = "camelCase"` writes `next_layer_id` as `nextLayerId`, the
// usual JSON style.

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    /// Always `"minxel"`.
    format: String,
    version: u32,
    width: u32,
    height: u32,
    /// Palette slots 1, 2, 3… in order. Index 0 (transparent) is implied.
    #[serde(deserialize_with = "palette_list")]
    palette: Vec<ManifestSlot>,
    /// Bottom layer first.
    #[serde(deserialize_with = "layer_list")]
    layers: Vec<ManifestLayer>,
    active_layer: u32,
    /// No longer used (2026-12-28): undo and redo name the chain they act
    /// on, so the document has no active chain to save. Still written,
    /// always as the active layer's chain, so version 3 readers from before
    /// that (which require it) can open the file. Never read: like a field
    /// this reader doesn't know, it's skipped whatever it holds (or if
    /// absent), so not even a malformed one can stop a file opening. Drop it
    /// at the next format version.
    #[serde(default, skip_deserializing)]
    active_chain: Option<ManifestChain>,
    next_layer_id: u32,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestSlot {
    /// `"#rrggbb"`
    color: String,
    listed: bool,
    /// The slot (1-based palette index, or 0 for transparent) that replaced
    /// this removed color, if any. Left out when there's none, and absent
    /// from version 1 files.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    replaced_by: Option<u8>,
}

#[derive(Serialize, Deserialize)]
struct ManifestLayer {
    id: u32,
    name: String,
    visible: bool,
    /// `"alpha"` or `"full"`; left out when unlocked, and absent from
    /// files before version 3.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    lock: Option<ManifestLock>,
    /// A reference layer (`Layer::reference`); left out when not, and
    /// absent from files before version 5.
    #[serde(default, skip_serializing_if = "is_false")]
    reference: bool,
    /// A colorize working layer's role (`Role`): `"hints"`, `"blockers"`
    /// or `"flats"`; left out for an ordinary layer, and absent from files
    /// before version 5.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    role: Option<ManifestRole>,
    /// A layer group (`Layer::is_group`); left out when not, and absent
    /// from files before version 6. Its PNG is empty.
    #[serde(default, skip_serializing_if = "is_false")]
    group: bool,
    /// The id of the group the layer is in; left out when none, and absent
    /// from files before version 6.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    parent: Option<u32>,
    /// A group shown folded in the layer list; left out when not, and
    /// absent from files before version 6.
    #[serde(default, skip_serializing_if = "is_false")]
    folded: bool,
}

/// A colorize role, in the manifest (`Role` but `None`).
#[derive(Serialize, Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum ManifestRole {
    Hints,
    Blockers,
    Flats,
}

impl ManifestRole {
    fn from_role(role: Role) -> Option<Self> {
        match role {
            Role::None => None,
            Role::Hints => Some(Self::Hints),
            Role::Blockers => Some(Self::Blockers),
            Role::Flats => Some(Self::Flats),
        }
    }

    fn to_role(role: Option<Self>) -> Role {
        match role {
            None => Role::None,
            Some(Self::Hints) => Role::Hints,
            Some(Self::Blockers) => Role::Blockers,
            Some(Self::Flats) => Role::Flats,
        }
    }
}

/// For `skip_serializing_if`: leave a `false` out.
fn is_false(value: &bool) -> bool {
    !value
}

/// A layer's lock, in the manifest: the strings `"alpha"` and `"full"`.
/// (A plain enum of names parses without buffering, unlike a tagged one.)
#[derive(Serialize, Deserialize, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum ManifestLock {
    Alpha,
    Full,
}

impl ManifestLock {
    fn from_lock(lock: Lock) -> Option<Self> {
        match lock {
            Lock::None => None,
            Lock::Alpha => Some(Self::Alpha),
            Lock::Full => Some(Self::Full),
        }
    }

    fn to_lock(lock: Option<Self>) -> Lock {
        match lock {
            None => Lock::None,
            Some(Self::Alpha) => Lock::Alpha,
            Some(Self::Full) => Lock::Full,
        }
    }
}

/// The manifest's old `activeChain` (see `Manifest::active_chain`), only
/// ever written now: `{"kind": "layer", "layer": 3}`. (Older files may also
/// say `{"kind": "palette"}` or `{"kind": "layers"}`.)
#[derive(Serialize)]
struct ManifestChain {
    kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    layer: Option<u32>,
}

impl ManifestChain {
    /// A layer's chain: the only kind written now.
    fn layer(id: LayerId) -> Self {
        Self {
            kind: "layer".into(),
            layer: Some(id.0),
        }
    }
}

/// Deserialize a JSON list, refusing it as soon as it passes `max` entries,
/// so a crafted manifest can't build an enormous list before the size check.
/// (A serde "visitor" receives the list's items one at a time.)
fn bounded_list<'de, D, T>(d: D, max: usize, what: &'static str) -> Result<Vec<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: Deserialize<'de>,
{
    struct Bounded<T> {
        max: usize,
        what: &'static str,
        item: std::marker::PhantomData<T>,
    }
    impl<'de, T: Deserialize<'de>> serde::de::Visitor<'de> for Bounded<T> {
        type Value = Vec<T>;
        fn expecting(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result {
            write!(f, "a list of at most {} {}", self.max, self.what)
        }
        fn visit_seq<A: serde::de::SeqAccess<'de>>(self, mut seq: A) -> Result<Vec<T>, A::Error> {
            let mut items = Vec::new();
            while let Some(item) = seq.next_element()? {
                if items.len() == self.max {
                    return Err(serde::de::Error::custom(format!(
                        "more than {} {}",
                        self.max, self.what
                    )));
                }
                items.push(item);
            }
            Ok(items)
        }
    }
    d.deserialize_seq(Bounded {
        max,
        what,
        item: std::marker::PhantomData,
    })
}

fn palette_list<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<ManifestSlot>, D::Error> {
    bounded_list(d, MAX_SLOTS - 1, "palette colors")
}

fn layer_list<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Vec<ManifestLayer>, D::Error> {
    bounded_list(d, MAX_LAYERS, "layers")
}

impl Document {
    /// Save the whole document, history included, as `.minxel` bytes.
    ///
    /// Fails with `EditInProgress` during a stroke: half a stroke has pixels
    /// but no history entry yet, so it can't be saved consistently. End or
    /// cancel the edit first.
    pub fn to_bytes(&self) -> Result<Vec<u8>, Error> {
        self.save_bytes(true)
    }

    /// Save without history: the same pixels, palette and layers, but no
    /// undo or redo (and so no deleted layers, which live in history). For
    /// handing a finished piece on, or a smaller file. The open document
    /// keeps its history.
    pub fn to_bytes_without_history(&self) -> Result<Vec<u8>, Error> {
        self.save_bytes(false)
    }

    fn save_bytes(&self, keep_history: bool) -> Result<Vec<u8>, Error> {
        if self.is_editing() {
            return Err(Error::EditInProgress);
        }
        save(self, keep_history).map_err(|e| Error::SaveFailed(e.to_string()))
    }

    /// The visible layers flattened into an 8-bit **indexed PNG**: the
    /// document's palette as the PNG's palette, index 0 transparent. Any
    /// image viewer shows the right colors, and pixel-art tools read the
    /// palette back.
    ///
    /// `scale` enlarges every pixel to a `scale × scale` block (nearest
    /// neighbor), for sharing small pixel art. 1 to `MAX_EXPORT_SCALE`, and
    /// the image may not exceed `MAX_EXPORT_PIXELS`.
    pub fn export_png(&self, scale: u32) -> Result<Vec<u8>, Error> {
        if self.is_editing() {
            return Err(Error::EditInProgress);
        }
        export_png(self, scale)
    }

    /// Load a document from `.minxel` bytes, validating everything. Refuses
    /// files that would need more than `DEFAULT_LOAD_BUDGET` (1 GiB) of
    /// memory to open.
    pub fn from_bytes(bytes: &[u8]) -> Result<Document, Error> {
        load(bytes, DEFAULT_LOAD_BUDGET)
    }

    /// Like `from_bytes`, with a custom memory limit in bytes, for hosts that
    /// know their own constraints (a small device might want less).
    pub fn from_bytes_with_budget(bytes: &[u8], budget: usize) -> Result<Document, Error> {
        load(bytes, budget)
    }
}

// ----- saving -----------------------------------------------------------------

/// Write the archive. Errors here would be internal (zip/PNG encoder
/// failures), not bad input, so `to_bytes` reports them as `SaveFailed`.
fn save(doc: &Document, keep_history: bool) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
    let manifest = Manifest {
        format: "minxel".into(),
        version: FORMAT_VERSION,
        width: doc.width,
        height: doc.height,
        palette: doc.palette.slots()[1..]
            .iter()
            .map(|s| ManifestSlot {
                color: format!("#{:06x}", s.color.to_hex()),
                listed: s.listed,
                replaced_by: s.replaced_by,
            })
            .collect(),
        layers: doc
            .layers
            .iter()
            .map(|l| ManifestLayer {
                id: l.id().0,
                name: l.name().to_string(),
                visible: l.visible(),
                lock: ManifestLock::from_lock(l.lock()),
                reference: l.reference(),
                role: ManifestRole::from_role(l.role()),
                group: l.is_group(),
                parent: l.parent().map(|p| p.0),
                folded: l.folded(),
            })
            .collect(),
        active_layer: doc.active_layer.0,
        active_chain: Some(ManifestChain::layer(doc.active_layer)),
        next_layer_id: doc.next_layer_id,
    };

    let mut zip = ZipWriter::new();
    zip.add("mimetype", Method::Stored, MIME_TYPE.as_bytes())?;
    zip.add(
        "manifest.json",
        Method::Deflated,
        &serde_json::to_vec_pretty(&manifest)?,
    )?;
    let (plte, trns) = png_palette(&doc.palette);
    for layer in &doc.layers {
        // PNG data is already compressed, so it's stored as-is.
        let png = encode_png(layer.raster(), &plte, &trns)?;
        zip.add(
            &format!("layers/{}.png", layer.id().0),
            Method::Stored,
            &png,
        )?;
    }
    // Streamed: the history goes straight into the compressor in small
    // chunks, never existing uncompressed in memory all at once.
    zip.add_streamed("history.bin", Method::Deflated, |out| {
        chains::encode(doc, out, keep_history)
    })?;
    Ok(zip.finish()?)
}

/// The PNG palette (PLTE: RGB for every slot) and transparency (tRNS: an
/// alpha per index; entries past its end count as opaque).
///
/// Replaced colors get their replacement's color, or full transparency if
/// replaced by it, so any PNG viewer shows a layer as minxel does. (minxel
/// itself ignores PLTE when loading: the manifest's palette is the truth.)
fn png_palette(palette: &Palette) -> (Vec<u8>, Vec<u8>) {
    let resolve = palette.resolve_table();
    let mut plte = Vec::with_capacity(palette.len() * 3);
    // Index 0 is always transparent.
    let mut trns = vec![0];
    for (i, slot) in palette.slots().iter().enumerate() {
        let shown = palette.slot(resolve[i]).unwrap_or(slot);
        plte.extend([shown.color.r, shown.color.g, shown.color.b]);
        if i > 0 && resolve[i] == TRANSPARENT {
            // tRNS must reach this index; everything before it is opaque.
            trns.resize(i, 255);
            trns.push(0);
        }
    }
    (plte, trns)
}

fn encode_png(raster: &Raster, plte: &[u8], trns: &[u8]) -> Result<Vec<u8>, png::EncodingError> {
    let mut out = Vec::new();
    let mut encoder = png::Encoder::new(&mut out, raster.width(), raster.height());
    encoder.set_color(png::ColorType::Indexed);
    encoder.set_depth(png::BitDepth::Eight);
    encoder.set_palette(plte.to_vec());
    encoder.set_trns(trns.to_vec());
    encoder.set_compression(png::Compression::Fast);
    let mut writer = encoder.write_header()?;
    writer.write_image_data(&raster.to_pixels())?;
    writer.finish()?;
    Ok(out)
}

/// What's wrong with slot `index` (listed or not) being replaced by
/// `replaced_by`, in a palette of `slots` slots counting index 0, or `None`
/// if it's fine. Shared by the manifest and palette-history readers.
///
/// Mirrors what `Document::remove_color_replacing` can produce: only a
/// removed (unlisted) color is replaced, never by itself, and only by a slot
/// that exists (or 0, transparency). Together with "replaced by a listed
/// color" at the time, that keeps replacement chains loop-free in files
/// minxel writes. (Loops can still be assembled from several valid-looking
/// entries in a crafted file; `Palette::resolve` handles those safely.)
pub(super) fn replacement_problem(
    index: u8,
    listed: bool,
    replaced_by: Option<u8>,
    slots: usize,
) -> Option<String> {
    let target = replaced_by?;
    if listed {
        Some(format!("color {index} is in the palette but also replaced"))
    } else if target == index {
        Some(format!("color {index} is replaced by itself"))
    } else if target as usize >= slots {
        Some(format!(
            "color {index} is replaced by missing slot {target}"
        ))
    } else {
        None
    }
}

// ----- PNG export -----------------------------------------------------------

/// Largest `export_png` scale.
pub const MAX_EXPORT_SCALE: u32 = 64;
/// Most pixels an exported PNG may have (width × height after scaling):
/// 64 Mpx, e.g. 8192 × 8192. Keeps the encoder's memory sane on any device.
pub const MAX_EXPORT_PIXELS: u64 = 1 << 26;

fn export_png(doc: &Document, scale: u32) -> Result<Vec<u8>, Error> {
    let (width, height) = (
        doc.width as u64 * scale as u64,
        doc.height as u64 * scale as u64,
    );
    if !(1..=MAX_EXPORT_SCALE).contains(&scale) || width * height > MAX_EXPORT_PIXELS {
        return Err(Error::InvalidExportScale { scale });
    }
    let failed = |e: png::EncodingError| Error::SaveFailed(e.to_string());

    // Flatten at 1×, by the same rule as the screen (the topmost visible
    // paint wins): one width × height buffer of indices.
    let (w, h) = (doc.width as usize, doc.height as usize);
    let mut flat = vec![TRANSPARENT; w * h];
    doc.for_each_visible_pixel(|offset, index| flat[offset] = index);

    // Write row by row, each row enlarged and repeated `scale` times, so the
    // enlarged image never exists in memory all at once.
    let (plte, trns) = png_palette(&doc.palette);
    let mut out = Vec::new();
    // In a block: the encoder borrows `out` until it's done.
    {
        let mut encoder = png::Encoder::new(&mut out, width as u32, height as u32);
        encoder.set_color(png::ColorType::Indexed);
        encoder.set_depth(png::BitDepth::Eight);
        encoder.set_palette(plte);
        encoder.set_trns(trns);
        encoder.set_compression(png::Compression::Balanced);
        let mut writer = encoder.write_header().map_err(failed)?;
        let mut stream = writer.stream_writer().map_err(failed)?;
        let scale = scale as usize;
        let mut row = Vec::with_capacity(w * scale);
        for source in flat.chunks_exact(w) {
            row.clear();
            row.extend(source.iter().flat_map(|&i| std::iter::repeat_n(i, scale)));
            for _ in 0..scale {
                stream
                    .write_all(&row)
                    .map_err(|e| Error::SaveFailed(e.to_string()))?;
            }
        }
        stream.finish().map_err(failed)?;
    }
    Ok(out)
}

// ----- loading ----------------------------------------------------------------

fn invalid(message: impl Into<String>) -> Error {
    Error::InvalidFile(message.into())
}

fn load(bytes: &[u8], limit: usize) -> Result<Document, Error> {
    let mut budget = Budget::new(limit);
    let zip = ZipReader::open(bytes, &mut budget)?;

    let mimetype = zip.read("mimetype", MIME_TYPE.len(), &mut budget)?;
    if mimetype != MIME_TYPE.as_bytes() {
        return Err(invalid("not a .minxel file (wrong mimetype)"));
    }
    release(&mut budget, mimetype);
    let manifest_bytes = zip.read("manifest.json", MAX_MANIFEST_BYTES, &mut budget)?;
    // Charged for the parsed form, and kept charged: the parsed manifest
    // lives until the document is built.
    budget.charge(manifest_parse_cost(manifest_bytes.len()), "manifest")?;
    let manifest: Manifest =
        serde_json::from_slice(&manifest_bytes).map_err(|e| invalid(format!("manifest: {e}")))?;
    release(&mut budget, manifest_bytes);

    // ---- Step 1: everything checkable from the manifest alone. Cheap, so it
    // runs before any expensive decoding (a manifest listing one layer a
    // thousand times must be refused here, not after decoding it 1000 times).
    if manifest.format != "minxel" {
        return Err(invalid("manifest: not a minxel document"));
    }
    if manifest.version > FORMAT_VERSION {
        return Err(invalid(format!(
            "made by a newer minxel (format version {}, this one reads up to {FORMAT_VERSION})",
            manifest.version
        )));
    }
    if manifest.version == 0 {
        return Err(invalid("manifest: invalid format version 0"));
    }
    let (width, height) = (manifest.width, manifest.height);
    if width == 0 || height == 0 || width > MAX_DIMENSION || height > MAX_DIMENSION {
        return Err(invalid(format!(
            "manifest: invalid canvas size {width}×{height}"
        )));
    }
    if manifest.palette.len() >= MAX_SLOTS {
        return Err(invalid("manifest: more than 255 palette colors"));
    }
    let mut palette = Palette::default();
    for (i, slot) in manifest.palette.iter().enumerate() {
        let color = parse_color(&slot.color)?;
        // Slot i of the array is palette index i + 1 (index 0 is reserved).
        let index = (i + 1) as u8;
        let slots = manifest.palette.len() + 1;
        if let Some(why) = replacement_problem(index, slot.listed, slot.replaced_by, slots) {
            return Err(invalid(format!("manifest: {why}")));
        }
        palette
            .push(Slot {
                color,
                listed: slot.listed,
                replaced_by: slot.replaced_by,
            })
            .expect("fewer than 255 colors, checked above");
    }
    if manifest.layers.is_empty() {
        return Err(invalid("manifest: a document needs at least one layer"));
    }
    if manifest.layers.len() > MAX_LAYERS {
        return Err(invalid(format!("manifest: more than {MAX_LAYERS} layers")));
    }
    if manifest
        .layers
        .iter()
        .any(|l| l.name.len() > MAX_NAME_BYTES)
    {
        return Err(invalid(format!(
            "manifest: a layer name is longer than {MAX_NAME_BYTES} bytes"
        )));
    }
    let live: Vec<u32> = manifest.layers.iter().map(|l| l.id).collect();
    validate_ids(&live, manifest.next_layer_id)?;
    if !live.contains(&manifest.active_layer) {
        return Err(invalid("manifest: active layer doesn't exist"));
    }
    // Colorize's working layers, by id (the rest have no role).
    let live_roles: HashMap<u32, Role> = manifest
        .layers
        .iter()
        .map(|l| (l.id, ManifestRole::to_role(l.role)))
        .filter(|&(_, role)| role != Role::None)
        .collect();
    if !whole_session(live_roles.values()) {
        return Err(invalid(format!("manifest: {BROKEN_SESSION}")));
    }
    // Layer groups: each entry's marks fit, and the list keeps the rules.
    for l in &manifest.layers {
        let marks = l.reference || l.role.is_some();
        if !group_marks_fit(l.group, l.folded, marks, l.parent.is_some()) {
            return Err(invalid(format!(
                "manifest: layer {}'s group marks don't fit together",
                l.id
            )));
        }
    }
    let live_shape: Vec<Entry> = manifest
        .layers
        .iter()
        .map(|l| (LayerId(l.id), l.group, l.parent.map(LayerId)))
        .collect();
    check_groups(&live_shape).map_err(|e| invalid(format!("manifest: {e}")))?;

    // ---- Step 2: history (budgeted), then its structural checks.
    let bounds = chains::Bounds {
        width,
        height,
        tiles_x: width.div_ceil(TILE_SIZE),
        tile_count: (width.div_ceil(TILE_SIZE) * height.div_ceil(TILE_SIZE)) as usize,
        palette_len: palette.len(),
        version: manifest.version,
    };
    let history = zip.read("history.bin", usize::MAX, &mut budget)?;
    let chains = chains::decode(&history, &bounds, live.len(), &mut budget)?;
    release(&mut budget, history); // the decoded chains hold everything now
    validate_deleted_ids(&chains.layers, manifest.next_layer_id)?;
    let (undo, redo) = chains.layers.stacks();
    validate_layers_chain(&live_shape, &live_roles, undo)
        .map_err(|e| invalid(format!("layers undo history: {e}")))?;
    validate_layers_chain(&live_shape, &live_roles, redo)
        .map_err(|e| invalid(format!("layers redo history: {e}")))?;

    // ---- Step 3: the live layers' pixels (budgeted).
    budget.charge(live.len() * size_of::<Layer>(), "layers")?;
    let mut layers = Vec::with_capacity(live.len());
    for (info, history) in manifest.layers.iter().zip(chains.layer_histories) {
        let name = format!("layers/{}.png", info.id);
        let png = zip.read(&name, usize::MAX, &mut budget)?;
        // Temporary: the decoder's working memory and its output buffer.
        let pixel_count = width as usize * height as usize;
        let decoder_memory = png_decoder_limit(width);
        budget.charge(decoder_memory + pixel_count, "layer pixels")?;
        let pixels = decode_png(&png, width, height, decoder_memory)
            .map_err(|e| invalid(format!("layer {}: {e}", info.id)))?;
        budget.release(decoder_memory);
        release(&mut budget, png);
        // Kept: the layer's tile table, plus each painted tile, charged just
        // before it's allocated. One pass also checks every pixel against the
        // palette. (An empty layer costs only its table.)
        budget.charge(bounds.tile_table_bytes(), "layer pixels")?;
        let raster = Raster::try_from_pixels(
            width,
            height,
            &pixels,
            palette.len(),
            || budget.charge(TILE_AREA, "layer pixels"),
            || {
                invalid(format!(
                    "layer {}: pixel uses a missing palette slot",
                    info.id
                ))
            },
        )?;
        release(&mut budget, pixels);
        let mut layer = Layer::restore(
            LayerId(info.id),
            info.name.clone(),
            info.visible,
            ManifestLock::to_lock(info.lock),
            raster,
            history,
        );
        layer.set_reference(info.reference);
        layer.set_role(ManifestRole::to_role(info.role));
        if info.group {
            // A group has no pixels, so nothing to undo either.
            let (undo, redo) = layer.history().stacks();
            let raster = layer.raster();
            let painted = (0..raster.tile_count()).any(|t| raster.tile(t).is_some());
            if painted || !undo.is_empty() || !redo.is_empty() {
                return Err(invalid(format!(
                    "layer {}: a group has pixels or history",
                    info.id
                )));
            }
            layer.make_group();
            layer.set_folded(info.folded);
        }
        layer.set_parent(info.parent.map(LayerId));
        layers.push(layer);
    }

    Ok(Document::from_parts(Parts {
        width,
        height,
        palette,
        palette_history: chains.palette,
        layers,
        layers_history: chains.layers,
        active_layer: LayerId(manifest.active_layer),
        next_layer_id: manifest.next_layer_id,
    }))
}

/// Free a buffer and give its bytes back to the budget.
fn release(budget: &mut Budget, buffer: Vec<u8>) {
    budget.release(buffer.capacity());
    drop(buffer);
}

/// What the PNG decoder may allocate internally, beyond its output buffer:
/// a few rows of working space plus fixed decompression state.
fn png_decoder_limit(width: u32) -> usize {
    4 * width as usize + (1 << 20)
}

/// `"#rrggbb"` → color.
fn parse_color(text: &str) -> Result<Rgb, Error> {
    // Check the digits ourselves first: `from_str_radix` would also accept a
    // leading "+", so "#+fffff" would sneak through as a color.
    let hex = text
        .strip_prefix('#')
        .filter(|h| h.len() == 6 && h.bytes().all(|b| b.is_ascii_hexdigit()))
        .and_then(|h| u32::from_str_radix(h, 16).ok())
        .ok_or_else(|| invalid(format!("manifest: invalid color {text:?}")))?;
    Ok(Rgb::from_hex(hex))
}

/// Decode an indexed PNG into row-major palette indices, checking its size
/// and that every pixel refers to an existing palette slot.
fn decode_png(
    bytes: &[u8],
    width: u32,
    height: u32,
    decoder_memory: usize,
) -> Result<Vec<u8>, String> {
    let pixels = width as usize * height as usize;
    // Cap the decoder's own allocations (see `png_decoder_limit`).
    let limits = png::Limits {
        bytes: decoder_memory,
    };
    let mut decoder = png::Decoder::new_with_limits(Cursor::new(bytes), limits);
    // IDENTITY: hand back the raw palette indices, not expanded RGBA colors.
    decoder.set_transformations(png::Transformations::IDENTITY);
    let mut reader = decoder.read_info().map_err(|e| e.to_string())?;
    let info = reader.info();
    if info.color_type != png::ColorType::Indexed || info.bit_depth != png::BitDepth::Eight {
        return Err("not an 8-bit indexed PNG".into());
    }
    if (info.width, info.height) != (width, height) {
        return Err(format!(
            "is {}×{}, expected {width}×{height}",
            info.width, info.height
        ));
    }
    let size = reader.output_buffer_size().ok_or("image too large")?;
    // Fallible, like the container's reads: an impossible size is an error,
    // not a crash.
    let mut buffer = Vec::new();
    buffer
        .try_reserve_exact(size)
        .map_err(|_| "image too large to open")?;
    buffer.resize(size, 0);
    let frame = reader.next_frame(&mut buffer).map_err(|e| e.to_string())?;
    buffer.truncate(frame.buffer_size());
    if buffer.len() != pixels {
        return Err("unexpected pixel data size".into());
    }
    // (Pixels are checked against the palette while building the raster.)
    Ok(buffer)
}

/// Live layer ids (from the manifest): unique, positive, and below
/// `next_layer_id`, or a future `add_layer` could hand out a duplicate.
fn validate_ids(live: &[u32], next: u32) -> Result<(), Error> {
    let mut seen = HashSet::new();
    for &id in live {
        if id == 0 {
            return Err(invalid("manifest: layer ids must be positive"));
        }
        if !seen.insert(id) {
            return Err(invalid(format!("manifest: duplicate layer id {id}")));
        }
        if id >= next {
            return Err(invalid("manifest: nextLayerId is not above every layer id"));
        }
    }
    Ok(())
}

/// Deleted layers kept in history follow the same rules: positive ids below
/// `next_layer_id`. (Uniqueness against live layers is checked by replaying
/// the chain; see `validate_layers_chain`.)
fn validate_deleted_ids(history: &History<LayerOp>, next: u32) -> Result<(), Error> {
    let (undo, redo) = history.stacks();
    // A batch's entries count as entries (batches aren't nested).
    let flat = undo.iter().chain(redo).flat_map(|op| match op {
        LayerOp::Batch(ops) => ops.as_slice(),
        single => std::slice::from_ref(single),
    });
    for op in flat {
        if let LayerOp::Insert { layer, .. } = op {
            let id = layer.id().0;
            if id == 0 || id >= next {
                return Err(invalid(format!(
                    "history: deleted layer id {id} is invalid (must be positive and below nextLayerId)"
                )));
            }
        }
    }
    Ok(())
}

/// Replay one stack of the layers chain against just the layer ids, the way
/// undo (or redo) would apply it, most recent entry first. Every position must
/// be in range at the moment it applies, inserted layers must not duplicate an
/// existing id, the list must never become empty, and it must never exceed
/// `MAX_LAYERS`. This is what makes later undo/redo of a loaded document safe
/// from out-of-range panics.
///
/// A `HashSet` beside the list makes "is this id present?" instant, and the
/// layer cap keeps each list update small. Groups' rules, checked between
/// steps, walk the whole list (about a microsecond per thousand layers), so
/// they, and the session check, are skipped after a step that only renames,
/// which can't change either: a file can hold millions of those cheaply.
fn validate_layers_chain(
    live: &[Entry],
    live_roles: &HashMap<u32, Role>,
    stack: &[LayerOp],
) -> Result<(), String> {
    let mut ids = live.to_vec();
    let mut present: HashSet<u32> = live.iter().map(|e| e.0.0).collect();
    // Colorize's working layers as the replay goes: after every step a
    // session must still be whole (`whole_session`), or undoing to there
    // would leave one that can't preview or apply. (Checked between steps
    // only: within one, starting a session inserts its layers one by one.)
    let mut roles = live_roles.clone();
    // Most recent entry first; a batch's own entries in their stored order,
    // the order applying it takes them in. (Groups aren't nested.)
    for step in stack.iter().rev() {
        let ops = match step {
            LayerOp::Batch(ops) => ops.as_slice(),
            single => std::slice::from_ref(single),
        };
        replay_layer_ops(ops, &mut ids, &mut present, &mut roles)?;
        if ops.iter().all(|op| matches!(op, LayerOp::Rename { .. })) {
            continue; // nothing either check looks at has changed
        }
        if !whole_session(roles.values()) {
            return Err(BROKEN_SESSION.into());
        }
        // Groups' rules, like the session, between steps.
        check_groups(&ids)?;
    }
    Ok(())
}

/// What a file with a broken colorize session is told.
const BROKEN_SESSION: &str = "colorize layers: need one each of hints, blockers and flats, or none";

/// Whether colorize's working layers (their roles) make a whole session:
/// one each of hints, blockers and flats, or none at all. The engine keeps
/// it so (they come and go together); a file must too.
fn whole_session<'a>(roles: impl Iterator<Item = &'a Role>) -> bool {
    let mut counts = [0usize; 4]; // by `Role::code`
    for role in roles {
        counts[role.code() as usize] += 1;
    }
    counts[1..] == [0; 3] || counts[1..] == [1; 3]
}

/// Whether a layer's marks fit together: a group (no pixels) is never a
/// reference or working layer, nor in a group; only a group is folded.
pub(super) fn group_marks_fit(group: bool, folded: bool, marks: bool, parent: bool) -> bool {
    if group { !marks && !parent } else { !folded }
}

/// A layer list entry as layer groups' rules see it: id, whether it's a
/// group, and its group (`check_groups`).
type Entry = (LayerId, bool, Option<LayerId>);

/// One step's entries of `validate_layers_chain`, replayed on the entries
/// (and the working layers' roles).
fn replay_layer_ops(
    ops: &[LayerOp],
    ids: &mut Vec<Entry>,
    present: &mut HashSet<u32>,
    roles: &mut HashMap<u32, Role>,
) -> Result<(), String> {
    for op in ops {
        match op {
            LayerOp::Insert { index, layer } => {
                let id = layer.id().0;
                if *index > ids.len() {
                    return Err("insert position out of range".into());
                }
                if !present.insert(id) {
                    return Err(format!("layer {id} would exist twice"));
                }
                if ids.len() == MAX_LAYERS {
                    return Err(format!("more than {MAX_LAYERS} layers"));
                }
                ids.insert(*index, (layer.id(), layer.is_group(), layer.parent()));
                if layer.role() != Role::None {
                    roles.insert(id, layer.role());
                }
            }
            LayerOp::Remove { index } => {
                if *index >= ids.len() || ids.len() == 1 {
                    return Err("remove position out of range".into());
                }
                let id = ids.remove(*index).0.0;
                present.remove(&id);
                roles.remove(&id);
            }
            LayerOp::Move { from, to } => {
                if *from >= ids.len() || *to >= ids.len() {
                    return Err("move position out of range".into());
                }
                let id = ids.remove(*from);
                ids.insert(*to, id);
            }
            LayerOp::Rename { index, .. } => {
                if *index >= ids.len() {
                    return Err("rename position out of range".into());
                }
            }
            LayerOp::SetParent { index, parent } => {
                let Some(entry) = ids.get_mut(*index) else {
                    return Err("group change position out of range".into());
                };
                // (Whether the group is one is checked after the step.)
                entry.2 = *parent;
            }
            // (Unreachable from a file, whose reader refuses it first; kept
            // so the replay is total.)
            LayerOp::Batch(_) => return Err("a layer batch inside a batch".into()),
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
