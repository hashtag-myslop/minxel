//! The `.minxel` file format: saving and loading whole documents, history
//! included. The full specification is in docs/file-format.md.
//!
//! A `.minxel` file is a **zip archive** containing:
//!
//! | Entry               | Contents                                                   |
//! |---------------------|------------------------------------------------------------|
//! | `mimetype`          | `application/x-minxel` (first, uncompressed, so tools can identify the file) |
//! | `manifest.json`     | size, palette, layer list, active layer/chain, format version |
//! | `layers/<id>.png`   | each live layer's pixels as an 8-bit **indexed PNG** carrying the palette |
//! | `history.bin`       | every history chain, binary (see `chains`)                 |
//!
//! Indexed PNGs mean that unzipping a working file and opening a layer in any
//! image viewer shows its real colors. The palette lives in the PNG and index
//! 0 is marked transparent.
//!
//! Two rules shape the code:
//! - **Saving is deterministic.** The same document always produces the same
//!   bytes: fixed zip timestamps and permissions, a fixed entry order, no
//!   clock. Identical files make diffing and syncing simpler.
//! - **Loading trusts nothing.** Files can be truncated, corrupted, made by a
//!   newer minxel, or crafted. Everything is validated before a `Document` is
//!   built, so the engine's invariants hold for loaded documents exactly as
//!   for new ones. Cheap checks (the manifest alone) run before expensive
//!   decoding, and file-controlled allocations are charged at their real size
//!   to a memory `Budget` first (see `budget`). A bad *or merely enormous*
//!   file is an error, not a crash. That matters because in WebAssembly,
//!   running out of memory aborts the engine.

mod budget;
mod chains;
mod codec;

pub use budget::DEFAULT_LOAD_BUDGET;

use std::collections::HashSet;
use std::io::{Cursor, Read, Write};

use serde::{Deserialize, Serialize};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, DateTime, ZipArchive, ZipWriter};

use crate::document::{Chain, Document, LayerOp, MAX_DIMENSION, MAX_LAYERS, MAX_NAME_BYTES, Parts};
use crate::error::Error;
use crate::history::History;
use crate::layer::{Layer, LayerId};
use crate::palette::{MAX_SLOTS, Palette, Rgb, Slot};
use crate::raster::{Raster, TILE_AREA, TILE_SIZE};
use budget::Budget;

/// The format version this code writes. Files with a higher version were made
/// by a newer minxel and are refused rather than half-read.
pub const FORMAT_VERSION: u32 = 1;

/// The `mimetype` entry's contents.
pub const MIME_TYPE: &str = "application/x-minxel";

/// Largest `manifest.json` accepted, worked out from the document limits so
/// that anything the engine saves always fits: per layer, a name of up to
/// `MAX_NAME_BYTES` that JSON may escape at up to 6 bytes per byte (`\u0001`)
/// plus ~128 bytes of fields; per palette slot, ~64 bytes; plus slack for
/// the rest. About 1.6 MiB: real manifests are a few KB.
const MAX_MANIFEST_BYTES: usize =
    MAX_LAYERS * (6 * MAX_NAME_BYTES + 128) + MAX_SLOTS * 64 + 64 * 1024;

/// What parsing the manifest is charged: twice its text (strings are copied
/// out of the text, and the JSON parser may use a scratch buffer as long as
/// the longest string) plus a fixed amount for the structs. That bound holds
/// because the manifest types are parsed without buffering (no internally
/// tagged enums; unknown fields are skipped, not stored) and the layer and
/// palette lists stop growing at their limits (see `bounded_list`).
fn manifest_parse_cost(manifest_len: usize) -> usize {
    2 * manifest_len + 128 * 1024
}

/// Most zip entries accepted: 4096, room for 1000 layers plus the folder and
/// metadata entries archive tools may add when re-zipping (e.g. macOS adds a
/// `._` file per entry). Checked before the zip index is built, since that
/// index costs memory (~200 bytes) per entry.
const MAX_ZIP_ENTRIES: usize = 4096;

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
    active_chain: ManifestChain,
    next_layer_id: u32,
}

#[derive(Serialize, Deserialize)]
struct ManifestSlot {
    /// `"#rrggbb"`
    color: String,
    listed: bool,
}

#[derive(Serialize, Deserialize)]
struct ManifestLayer {
    id: u32,
    name: String,
    visible: bool,
}

/// `{"kind": "layer", "layer": 3}`, `{"kind": "palette"}` or `{"kind": "layers"}`.
///
/// A plain struct rather than serde's "internally tagged" enum: to find the
/// tag, serde would buffer the *whole* object first, unknown fields included,
/// letting a crafted manifest balloon in memory. A struct skips unknown
/// fields as it reads. `to_chain` / `from_chain` convert by hand.
#[derive(Serialize, Deserialize)]
struct ManifestChain {
    kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    layer: Option<u32>,
}

impl ManifestChain {
    fn from_chain(chain: Chain) -> Self {
        let (kind, layer) = match chain {
            Chain::Layer(id) => ("layer", Some(id.0)),
            Chain::Palette => ("palette", None),
            Chain::Layers => ("layers", None),
        };
        Self {
            kind: kind.into(),
            layer,
        }
    }

    /// The chain, if well formed and (for a layer chain) naming a live layer.
    fn to_chain(&self, live: &[u32]) -> Result<Chain, Error> {
        match (self.kind.as_str(), self.layer) {
            ("layer", Some(id)) if live.contains(&id) => Ok(Chain::Layer(LayerId(id))),
            ("layer", _) => Err(invalid(
                "manifest: active history chain's layer doesn't exist",
            )),
            ("palette", _) => Ok(Chain::Palette),
            ("layers", _) => Ok(Chain::Layers),
            (other, _) => Err(invalid(format!(
                "manifest: unknown history chain kind {other:?}"
            ))),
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
        if self.is_editing() {
            return Err(Error::EditInProgress);
        }
        save(self).map_err(|e| Error::SaveFailed(e.to_string()))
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
fn save(doc: &Document) -> Result<Vec<u8>, Box<dyn std::error::Error>> {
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
            })
            .collect(),
        layers: doc
            .layers
            .iter()
            .map(|l| ManifestLayer {
                id: l.id().0,
                name: l.name().to_string(),
                visible: l.visible(),
            })
            .collect(),
        active_layer: doc.active_layer.0,
        active_chain: ManifestChain::from_chain(doc.active_chain),
        next_layer_id: doc.next_layer_id,
    };

    // Fixed timestamp (1980-01-01, zip's epoch) and permissions: no clock, so
    // the same document always produces the same bytes.
    let base = SimpleFileOptions::default()
        .last_modified_time(DateTime::DEFAULT)
        .unix_permissions(0o644);
    let stored = base.compression_method(CompressionMethod::Stored);
    // Level 1 is the fastest DEFLATE level. History is mostly repetitive tile
    // data, which compresses well even at level 1, and autosave runs often.
    let deflated = base
        .compression_method(CompressionMethod::Deflated)
        .compression_level(Some(1));

    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    zip.start_file("mimetype", stored)?;
    zip.write_all(MIME_TYPE.as_bytes())?;
    zip.start_file("manifest.json", deflated)?;
    zip.write_all(&serde_json::to_vec_pretty(&manifest)?)?;
    let (plte, trns) = png_palette(&doc.palette);
    for layer in &doc.layers {
        // PNG data is already compressed, so it's stored as-is.
        zip.start_file(format!("layers/{}.png", layer.id().0), stored)?;
        zip.write_all(&encode_png(layer.raster(), &plte, &trns)?)?;
    }
    zip.start_file("history.bin", deflated)?;
    // Streamed: the history goes straight into the compressor in small
    // chunks, never existing uncompressed in memory all at once.
    chains::encode(doc, &mut zip)?;
    Ok(zip.finish()?.into_inner())
}

/// The PNG palette (PLTE: RGB for every slot) and transparency (tRNS: only
/// index 0 is transparent; omitted entries count as opaque).
fn png_palette(palette: &Palette) -> (Vec<u8>, Vec<u8>) {
    let plte = palette
        .slots()
        .iter()
        .flat_map(|s| [s.color.r, s.color.g, s.color.b])
        .collect();
    (plte, vec![0])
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

// ----- loading ----------------------------------------------------------------

fn invalid(message: impl Into<String>) -> Error {
    Error::InvalidFile(message.into())
}

fn load(bytes: &[u8], limit: usize) -> Result<Document, Error> {
    let mut budget = Budget::new(limit);
    check_zip_entry_count(bytes)?;
    let mut zip = ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| invalid(format!("not a .minxel file ({e})")))?;

    let mimetype = read_entry(&mut zip, "mimetype", &mut budget, MIME_TYPE.len())?;
    if mimetype != MIME_TYPE.as_bytes() {
        return Err(invalid("not a .minxel file (wrong mimetype)"));
    }
    release(&mut budget, mimetype);
    let manifest_bytes = read_entry(&mut zip, "manifest.json", &mut budget, MAX_MANIFEST_BYTES)?;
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
    for slot in &manifest.palette {
        let color = parse_color(&slot.color)?;
        palette
            .push(Slot {
                color,
                listed: slot.listed,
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
    let active_chain = manifest.active_chain.to_chain(&live)?;

    // ---- Step 2: history (budgeted), then its structural checks.
    let bounds = chains::Bounds {
        width,
        height,
        tiles_x: width.div_ceil(TILE_SIZE),
        tile_count: (width.div_ceil(TILE_SIZE) * height.div_ceil(TILE_SIZE)) as usize,
        palette_len: palette.len(),
    };
    let history = read_entry(&mut zip, "history.bin", &mut budget, usize::MAX)?;
    let chains = chains::decode(&history, &bounds, live.len(), &mut budget)?;
    release(&mut budget, history); // the decoded chains hold everything now
    validate_deleted_ids(&chains.layers, manifest.next_layer_id)?;
    let (undo, redo) = chains.layers.stacks();
    validate_layers_chain(&live, undo).map_err(|e| invalid(format!("layers undo history: {e}")))?;
    validate_layers_chain(&live, redo).map_err(|e| invalid(format!("layers redo history: {e}")))?;

    // ---- Step 3: the live layers' pixels (budgeted).
    let mut layers = Vec::with_capacity(live.len());
    for (info, history) in manifest.layers.iter().zip(chains.layer_histories) {
        let name = format!("layers/{}.png", info.id);
        let png = read_entry(&mut zip, &name, &mut budget, usize::MAX)?;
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
        layers.push(Layer::restore(
            LayerId(info.id),
            info.name.clone(),
            info.visible,
            raster,
            history,
        ));
    }

    Ok(Document::from_parts(Parts {
        width,
        height,
        palette,
        palette_history: chains.palette,
        layers,
        layers_history: chains.layers,
        active_layer: LayerId(manifest.active_layer),
        active_chain,
        next_layer_id: manifest.next_layer_id,
    }))
}

/// Read a whole zip entry, charged to the budget at its declared size, and
/// refused outright if declared larger than `max`.
///
/// The declared (uncompressed) size comes from the zip's own header, so it
/// can lie. That's fine: space is reserved for exactly that size, and reading
/// stops one byte past it. An entry that turns out bigger than declared is an
/// error, never a surprise allocation.
fn read_entry(
    zip: &mut ZipArchive<Cursor<&[u8]>>,
    name: &str,
    budget: &mut Budget,
    max: usize,
) -> Result<Vec<u8>, Error> {
    let entry = zip
        .by_name(name)
        .map_err(|_| invalid(format!("missing {name}")))?;
    let declared = usize::try_from(entry.size()).unwrap_or(usize::MAX);
    if declared > max {
        return Err(invalid(format!("{name} is too large")));
    }
    budget.charge(declared, name)?;
    let mut data = Vec::with_capacity(declared);
    entry
        .take(declared as u64 + 1)
        .read_to_end(&mut data)
        .map_err(|e| invalid(format!("{name}: {e}")))?;
    if data.len() != declared {
        return Err(invalid(format!(
            "{name}: size doesn't match the zip header"
        )));
    }
    Ok(data)
}

/// Refuse zips with more entries than a minxel file could need, before the
/// zip library builds its index (which costs memory per entry).
///
/// Rather than finding the end-of-directory record and trusting its count
/// (zip files can hold several candidate records, and the library may pick a
/// different one, or use the zip64 variant), this counts the signature that
/// starts every central-directory entry, `PK\x01\x02`, across the whole
/// file. Every entry the library could index starts with one, so the count
/// is an upper bound however the file is laid out. It can only overcount, by
/// chance matches inside compressed data, which are vanishingly rare (one in
/// four billion per byte). The scan is a single fast pass.
fn check_zip_entry_count(bytes: &[u8]) -> Result<(), Error> {
    const CENTRAL_ENTRY: [u8; 4] = [0x50, 0x4b, 0x01, 0x02];
    let mut count = 0;
    for window in bytes.windows(4) {
        if window == CENTRAL_ENTRY {
            count += 1;
            if count > MAX_ZIP_ENTRIES {
                return Err(invalid(format!(
                    "too many entries in the zip (more than {MAX_ZIP_ENTRIES})"
                )));
            }
        }
    }
    Ok(())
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
    let mut buffer = vec![0u8; size];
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
    for op in undo.iter().chain(redo) {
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
/// layer cap keeps each list update small, so even a huge chain replays fast.
fn validate_layers_chain(live: &[u32], stack: &[LayerOp]) -> Result<(), String> {
    let mut ids = live.to_vec();
    let mut present: HashSet<u32> = live.iter().copied().collect();
    for op in stack.iter().rev() {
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
                ids.insert(*index, id);
            }
            LayerOp::Remove { index } => {
                if *index >= ids.len() || ids.len() == 1 {
                    return Err("remove position out of range".into());
                }
                present.remove(&ids.remove(*index));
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
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests;
