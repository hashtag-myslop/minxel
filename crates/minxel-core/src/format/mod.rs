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
//!   for new ones, and a bad file is an error, never a crash.

mod chains;
mod codec;

use std::collections::HashSet;
use std::io::{Cursor, Read, Write};

use serde::{Deserialize, Serialize};
use zip::write::SimpleFileOptions;
use zip::{CompressionMethod, DateTime, ZipArchive, ZipWriter};

use crate::document::{Chain, Document, LayerOp, MAX_DIMENSION};
use crate::error::Error;
use crate::history::History;
use crate::layer::{Layer, LayerId};
use crate::palette::{MAX_SLOTS, Palette, Rgb, Slot};
use crate::raster::{Raster, TILE_SIZE};

/// The format version this code writes. Files with a higher version were made
/// by a newer minxel and are refused rather than half-read.
pub const FORMAT_VERSION: u32 = 1;

/// The `mimetype` entry's contents.
pub const MIME_TYPE: &str = "application/x-minxel";

/// No single zip entry may decompress to more than this (1 GiB). Guards
/// against "zip bombs": tiny files that expand to exhaust memory.
const MAX_ENTRY_BYTES: u64 = 1 << 30;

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
    palette: Vec<ManifestSlot>,
    /// Bottom layer first.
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
#[derive(Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum ManifestChain {
    Layer { layer: u32 },
    Palette,
    Layers,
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

    /// Load a document from `.minxel` bytes, validating everything.
    pub fn from_bytes(bytes: &[u8]) -> Result<Document, Error> {
        load(bytes)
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
        active_chain: match doc.active_chain {
            Chain::Layer(id) => ManifestChain::Layer { layer: id.0 },
            Chain::Palette => ManifestChain::Palette,
            Chain::Layers => ManifestChain::Layers,
        },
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
    zip.write_all(&chains::encode(doc))?;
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

fn load(bytes: &[u8]) -> Result<Document, Error> {
    let mut zip = ZipArchive::new(Cursor::new(bytes))
        .map_err(|e| invalid(format!("not a .minxel file ({e})")))?;

    if read_entry(&mut zip, "mimetype")? != MIME_TYPE.as_bytes() {
        return Err(invalid("not a .minxel file (wrong mimetype)"));
    }
    let manifest: Manifest = serde_json::from_slice(&read_entry(&mut zip, "manifest.json")?)
        .map_err(|e| invalid(format!("manifest: {e}")))?;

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

    // Palette.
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
    let bounds = chains::Bounds {
        width,
        height,
        tile_count: (width.div_ceil(TILE_SIZE) * height.div_ceil(TILE_SIZE)) as usize,
        palette_len: palette.len(),
    };

    // History: decoded before the layers so each live layer can get its chain.
    let history = read_entry(&mut zip, "history.bin")?;
    let chains = chains::decode(&history, &bounds, manifest.layers.len())?;

    // Live layers: manifest entry + PNG pixels + decoded history.
    if manifest.layers.is_empty() {
        return Err(invalid("manifest: a document needs at least one layer"));
    }
    let mut layers = Vec::with_capacity(manifest.layers.len());
    for (info, history) in manifest.layers.iter().zip(chains.layer_histories) {
        let png = read_entry(&mut zip, &format!("layers/{}.png", info.id))?;
        let pixels = decode_png(&png, width, height, palette.len())
            .map_err(|e| invalid(format!("layer {}: {e}", info.id)))?;
        let raster = Raster::from_pixels(width, height, &pixels);
        layers.push(Layer::restore(
            LayerId(info.id),
            info.name.clone(),
            info.visible,
            raster,
            history,
        ));
    }

    validate_layer_ids(&layers, &chains.layers, manifest.next_layer_id)?;
    let live: Vec<u32> = layers.iter().map(|l| l.id().0).collect();
    let (undo, redo) = chains.layers.stacks();
    validate_layers_chain(&live, undo).map_err(|e| invalid(format!("layers undo history: {e}")))?;
    validate_layers_chain(&live, redo).map_err(|e| invalid(format!("layers redo history: {e}")))?;

    let active_layer = LayerId(manifest.active_layer);
    if !live.contains(&active_layer.0) {
        return Err(invalid("manifest: active layer doesn't exist"));
    }
    let active_chain = match manifest.active_chain {
        ManifestChain::Layer { layer } if live.contains(&layer) => Chain::Layer(LayerId(layer)),
        ManifestChain::Layer { .. } => {
            return Err(invalid(
                "manifest: active history chain's layer doesn't exist",
            ));
        }
        ManifestChain::Palette => Chain::Palette,
        ManifestChain::Layers => Chain::Layers,
    };

    Ok(Document {
        width,
        height,
        palette,
        palette_history: chains.palette,
        layers,
        layers_history: chains.layers,
        active_layer,
        active_chain,
        chain_before_edit: None,
        next_layer_id: manifest.next_layer_id,
        palette_version: 0,
        layers_version: 0,
        revision: 0,
    })
}

/// Read a whole zip entry, refusing anything that decompresses past the limit.
fn read_entry(zip: &mut ZipArchive<Cursor<&[u8]>>, name: &str) -> Result<Vec<u8>, Error> {
    let entry = zip
        .by_name(name)
        .map_err(|_| invalid(format!("missing {name}")))?;
    let mut data = Vec::new();
    // `take` stops reading after the limit (+1, so going over is detectable)
    // regardless of what the entry's header claims its size is.
    entry
        .take(MAX_ENTRY_BYTES + 1)
        .read_to_end(&mut data)
        .map_err(|e| invalid(format!("{name}: {e}")))?;
    if data.len() as u64 > MAX_ENTRY_BYTES {
        return Err(invalid(format!("{name} is too large")));
    }
    Ok(data)
}

/// `"#rrggbb"` → color.
fn parse_color(text: &str) -> Result<Rgb, Error> {
    let hex = text
        .strip_prefix('#')
        .filter(|h| h.len() == 6)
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
    palette_len: usize,
) -> Result<Vec<u8>, String> {
    let pixels = width as usize * height as usize;
    // Cap what the decoder may allocate at what a valid layer needs, plus room.
    let limits = png::Limits {
        bytes: pixels * 2 + (1 << 20),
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
    if buffer.iter().any(|&v| v as usize >= palette_len) {
        return Err("pixel uses a missing palette slot".into());
    }
    Ok(buffer)
}

/// Layer ids must be unique among live layers, and every id anywhere (live,
/// or deleted inside history) must be below `next_layer_id`, or a future
/// `add_layer` could hand out a duplicate.
fn validate_layer_ids(
    layers: &[Layer],
    history: &History<LayerOp>,
    next: u32,
) -> Result<(), Error> {
    let mut live = HashSet::new();
    for layer in layers {
        if !live.insert(layer.id()) {
            return Err(invalid(format!("duplicate layer id {}", layer.id().0)));
        }
    }
    let (undo, redo) = history.stacks();
    let deleted = undo.iter().chain(redo).filter_map(|op| match op {
        LayerOp::Insert { layer, .. } => Some(layer.id()),
        _ => None,
    });
    if live.iter().copied().chain(deleted).any(|id| id.0 >= next) {
        return Err(invalid("manifest: nextLayerId is not above every layer id"));
    }
    Ok(())
}

/// Replay one stack of the layers chain against just the layer ids, the way
/// undo (or redo) would apply it, most recent entry first. Every position must
/// be in range at the moment it applies, inserted layers must not duplicate an
/// existing id, and the list must never become empty. This is what makes
/// later undo/redo of a loaded document safe from out-of-range panics.
fn validate_layers_chain(live: &[u32], stack: &[LayerOp]) -> Result<(), String> {
    let mut ids = live.to_vec();
    for op in stack.iter().rev() {
        match op {
            LayerOp::Insert { index, layer } => {
                if *index > ids.len() {
                    return Err("insert position out of range".into());
                }
                if ids.contains(&layer.id().0) {
                    return Err(format!("layer {} would exist twice", layer.id().0));
                }
                ids.insert(*index, layer.id().0);
            }
            LayerOp::Remove { index } => {
                if *index >= ids.len() || ids.len() == 1 {
                    return Err("remove position out of range".into());
                }
                ids.remove(*index);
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
