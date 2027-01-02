//! # minxel-wasm
//!
//! The bridge between minxel-core (Rust) and JavaScript.
//!
//! `#[wasm_bindgen]` marks items to export to JS. At build time the
//! `wasm-bindgen` CLI reads these markers and generates:
//! - `minxel_wasm_bg.wasm`, the compiled engine
//! - `minxel_wasm.js`, glue code that loads the .wasm and converts values
//!   (Rust `String` ↔ JS `string`, etc.)
//! - `minxel_wasm.d.ts`, TypeScript types for the exports
//!
//! Design rules:
//! - **Thin.** This layer translates types and nothing more. Logic belongs in
//!   minxel-core, where every host shares it.
//! - **Checked at the boundary.** JS has one number type, and wasm-bindgen
//!   silently wraps it to fit narrower Rust types: 257 becomes palette index 1,
//!   and NaN becomes 0. So numeric parameters arrive as `f64` (a JS number,
//!   with nothing cut off) and go through `int`, which rejects any number that
//!   isn't an exact integer in range. A bad number then throws in JS instead of
//!   quietly editing the wrong color or layer. One caveat: JS converts
//!   non-number arguments to numbers before they get here (`null`, `false` and
//!   `""` become 0, `true` and `"1"` become 1). TypeScript's types keep those
//!   out; untyped JS callers have to watch for them.
//! - **Plain types, few calls.** Numbers, strings and typed arrays cross
//!   cheaply. Listings come back in one call as packed arrays, and the
//!   TypeScript wrapper (packages/core) assembles them into objects.

use minxel_core::brush::{Brush, Sample};
use minxel_core::palette_file;
use minxel_core::palette_swap::{self, MapBy};
use minxel_core::{
    Affine, Chain, ColorizeOptions, Document, Error, FillExtent, FillOptions, FillSource, LayerId,
    Lock, MAX_FILL_GAP, MAX_SPECK, Rgb, SelectMode,
};
use wasm_bindgen::prelude::*;

/// Returns minxel-core's version string.
///
/// `js_name` sets the name JS sees, so it follows JS conventions (camelCase)
/// while the Rust function follows Rust's (snake_case).
#[wasm_bindgen(js_name = coreVersion)]
pub fn core_version() -> String {
    minxel_core::VERSION.to_string()
}

/// Width and height of a tile in pixels (64). Tiles are numbered row by row.
#[wasm_bindgen(js_name = tileSize)]
pub fn tile_size() -> u32 {
    minxel_core::raster::TILE_SIZE
}

/// Why `brush_json` isn't a brush the engine would accept, or `undefined`
/// if it is. The same checks `beginStroke` makes, without a document: for
/// editors and libraries to check brushes as they're made or loaded.
#[wasm_bindgen(js_name = brushProblem)]
pub fn brush_problem(brush_json: &str) -> Option<String> {
    Brush::from_json(brush_json).err().map(|e| e.to_string())
}

/// The outline the engine fills for a tip, as a polygon in tip units:
/// `[x0, y0, x1, y1, …]`, curves in segments fine enough for a tip box
/// `px_per_unit` pixels across. Inside by the nonzero rule. `points` is
/// the tip packed as `[x, y, radius, x, y, radius, …]` (numbers cross
/// cheaply; the TypeScript wrapper packs them). Throws for a tip the
/// engine wouldn't accept. For tip editors, to show the exact shape at any
/// zoom.
#[wasm_bindgen(js_name = tipOutline)]
pub fn tip_outline(points: &[f64], px_per_unit: f64) -> Result<Vec<f64>, JsError> {
    if points.len() % 3 != 0 {
        return Err(JsError::new(
            "a tip is packed as x, y, radius for each point",
        ));
    }
    // Whole triples only (the length was checked above, so none is left over).
    let (triples, _) = points.as_chunks::<3>();
    let tip: Vec<minxel_core::brush::TipPoint> = triples
        .iter()
        .map(|&[x, y, radius]| minxel_core::brush::TipPoint { x, y, radius })
        .collect();
    minxel_core::brush::tip_outline(&tip, px_per_unit).map_err(js)
}

/// The biggest palette file `readPalette` reads, in bytes (4 MiB): hosts
/// check a file's size against it before reading the file at all.
#[wasm_bindgen(js_name = maxPaletteFileBytes)]
pub fn max_palette_file_bytes() -> f64 {
    palette_file::MAX_PALETTE_FILE_BYTES as f64
}

/// The widest gap a fill closes, in pixels (32).
#[wasm_bindgen(js_name = maxFillGap)]
pub fn max_fill_gap() -> f64 {
    MAX_FILL_GAP as f64
}

/// The biggest specks colorize merges, in pixels (1024).
#[wasm_bindgen(js_name = maxSpeck)]
pub fn max_speck() -> f64 {
    MAX_SPECK as f64
}

/// The largest brush `size` the engine accepts, in document pixels (1024).
#[wasm_bindgen(js_name = maxBrushSize)]
pub fn max_brush_size() -> f64 {
    minxel_core::brush::MAX_BRUSH_SIZE
}

/// The most pixels one tip unit may cover in a brush (2048): also the
/// finest `tipOutline` draws curves for.
#[wasm_bindgen(js_name = maxTipBoxPx)]
pub fn max_tip_box_px() -> f64 {
    minxel_core::brush::MAX_TIP_BOX_PX
}

/// The widest and tallest a brush texture may be, in texels (512).
#[wasm_bindgen(js_name = maxTextureSide)]
pub fn max_texture_side() -> u32 {
    minxel_core::brush::MAX_TEXTURE_SIDE
}

/// The most pixels a texel may cover in trim and tile modes (64).
#[wasm_bindgen(js_name = maxTextureScale)]
pub fn max_texture_scale() -> u32 {
    minxel_core::brush::MAX_TEXTURE_SCALE
}

/// Engine errors become JS `Error` objects carrying the engine's message, so
/// a failed call throws in JS like any other error.
fn js(err: Error) -> JsError {
    JsError::new(&err.to_string())
}

/// A selection mode from its name (see `selectRect`).
fn select_mode(mode: &str) -> Result<SelectMode, JsError> {
    match mode {
        "replace" => Ok(SelectMode::Replace),
        "add" => Ok(SelectMode::Add),
        "subtract" => Ok(SelectMode::Subtract),
        _ => Err(JsError::new(&format!("unknown selection mode {mode:?}"))),
    }
}

/// Colors from JS, `0xRRGGBB` numbers: a new document's starting colors,
/// or a palette to write.
fn colors_from_js(colors: &[f64]) -> Result<Vec<Rgb>, JsError> {
    // `collect` can gather an iterator of Results into one Result: the
    // first error stops it, otherwise you get the whole Vec.
    colors.iter().map(|&c| rgb(c)).collect()
}

/// Convert a JS number to the integer type `T`, or fail with a message naming
/// `what` the number was supposed to be.
///
/// Generic over `T`: one function serves u8 (palette indices), u32 (layer ids
/// and sizes), i32 (coordinates) and usize (layer positions). `TryFrom<i64>` is the standard "convert, but fail if
/// it doesn't fit" trait, which each of those types implements.
fn int<T: TryFrom<i64>>(value: f64, what: &str) -> Result<T, JsError> {
    // `fract()` is the part after the decimal point. NaN and ±Infinity also
    // have a NaN fraction, so this one comparison rejects all non-integers.
    if value.fract() != 0.0 {
        return Err(invalid(what, value));
    }
    // Finite and whole, so `as i64` is exact (huge values saturate, and the
    // range check below rejects them).
    T::try_from(value as i64).map_err(|_| invalid(what, value))
}

/// Colorize's options from JS numbers: whole and in range are the engine's
/// to check (it refuses too-big ones); here, only that they're numbers it
/// can hold.
fn colorize_options(close_gaps: f64, specks: f64) -> Result<ColorizeOptions, JsError> {
    Ok(ColorizeOptions {
        close_gaps: int(close_gaps, "gap size")?,
        specks: int(specks, "speck size")?,
    })
}

/// The error for a rejected number, written the way JS would print it.
fn invalid(what: &str, value: f64) -> JsError {
    // Rust's own formatting prints infinity as "inf" and 1e300 as a
    // 301-digit integer, so spell values out the JS way instead.
    let shown = if value.is_nan() {
        "NaN".to_string()
    } else if value.is_infinite() {
        (if value > 0.0 { "Infinity" } else { "-Infinity" }).to_string()
    } else if value.fract() == 0.0 && value.abs() < 1e15 {
        format!("{}", value as i64) // whole numbers without a trailing ".0"
    } else {
        format!("{value:?}") // e.g. 1.5, 1e300
    };
    JsError::new(&format!("invalid {what}: {shown}"))
}

/// A color as a `0xRRGGBB` number.
fn rgb(value: f64) -> Result<Rgb, JsError> {
    let hex: u32 = int(value, "color")?;
    if hex > 0xFF_FFFF {
        return Err(invalid("color", value));
    }
    Ok(Rgb::from_hex(hex))
}

fn layer_id(value: f64) -> Result<LayerId, JsError> {
    int(value, "layer id").map(LayerId)
}

/// A history chain, as it crosses the boundary: a kind (`"layer"`,
/// `"palette"` or `"layers"`) and, for `"layer"`, the layer's id (ignored
/// for the others).
fn chain(kind: &str, layer: f64) -> Result<Chain, JsError> {
    match kind {
        "layer" => Ok(Chain::Layer(layer_id(layer)?)),
        "palette" => Ok(Chain::Palette),
        "layers" => Ok(Chain::Layers),
        _ => Err(JsError::new(&format!(
            "unknown history chain kind {kind:?}"
        ))),
    }
}

/// A palette read from a file (`readPalette`): its own name, if it has one
/// (a `.gpl`'s), and its colors as `0xRRGGBB` numbers.
#[wasm_bindgen]
pub struct WasmPaletteFile {
    name: Option<String>,
    colors: Vec<u32>,
}

#[wasm_bindgen]
impl WasmPaletteFile {
    /// The name the file gives itself, or `undefined`.
    #[wasm_bindgen(getter)]
    pub fn name(&self) -> Option<String> {
        self.name.clone()
    }

    /// The colors, in the file's order (1 to 255 of them).
    #[wasm_bindgen(getter)]
    pub fn colors(&self) -> Vec<u32> {
        self.colors.clone()
    }
}

/// Which of `new` each of `old` should become in a palette swap: for each
/// old color, a position in `new` plus one (as `swapPalette`'s targets).
/// `by` is `"nearest"` (by look) or `"position"` (first to first…). See
/// `minxel_core::palette_swap`.
#[wasm_bindgen(js_name = suggestPaletteMapping)]
pub fn suggest_palette_mapping(old: &[f64], new: &[f64], by: &str) -> Result<Vec<u32>, JsError> {
    let by = match by {
        "nearest" => MapBy::Nearest,
        "position" => MapBy::Position,
        _ => return Err(JsError::new(&format!("unknown mapping {by:?}"))),
    };
    let (old, new) = (colors_from_js(old)?, colors_from_js(new)?);
    Ok(palette_swap::suggest_mapping(&old, &new, by)
        .into_iter()
        .map(|j| j as u32 + 1)
        .collect())
}

/// Read a palette file's bytes: `.hex`, `.gpl`, `.pal` or a PNG, told
/// apart by their contents (see `minxel_core::palette_file`). Throws with
/// a message for anything else, or a palette of more than 255 colors.
#[wasm_bindgen(js_name = readPalette)]
pub fn read_palette(bytes: &[u8]) -> Result<WasmPaletteFile, JsError> {
    let file = palette_file::read_palette(bytes).map_err(js)?;
    Ok(WasmPaletteFile {
        name: file.name,
        colors: file.colors.iter().map(|c| c.to_hex()).collect(),
    })
}

/// A palette file's bytes: `format` is `"hex"`, `"gpl"` (named `name`)
/// or `"png"`; `colors` are `0xRRGGBB` numbers (at least one).
#[wasm_bindgen(js_name = writePalette)]
pub fn write_palette(colors: &[f64], format: &str, name: &str) -> Result<Vec<u8>, JsError> {
    let colors = colors_from_js(colors)?;
    if colors.is_empty() || colors.len() > palette_file::MAX_COLORS {
        return Err(JsError::new(&format!(
            "a palette has 1 to {} colors",
            palette_file::MAX_COLORS
        )));
    }
    match format {
        "hex" => Ok(palette_file::write_hex(&colors).into_bytes()),
        "gpl" => Ok(palette_file::write_gpl(name, &colors).into_bytes()),
        "png" => palette_file::write_png(&colors).map_err(js),
        _ => Err(JsError::new(&format!("unknown palette format {format:?}"))),
    }
}

/// A minxel document, as seen from JavaScript. Wraps `minxel_core::Document`.
///
/// Layer ids cross the boundary as plain numbers, and colors as `0xRRGGBB`
/// numbers. Positions count from 0 at the bottom of the layer stack.
#[wasm_bindgen]
pub struct WasmDocument {
    inner: Document,
}

#[wasm_bindgen]
impl WasmDocument {
    /// `new WasmDocument(width, height, colors)` in JS. `colors` is a
    /// `Float64Array` of `0xRRGGBB` values for the starting palette.
    #[wasm_bindgen(constructor)]
    pub fn new(width: f64, height: f64, colors: &[f64]) -> Result<WasmDocument, JsError> {
        let colors = colors_from_js(colors)?;
        let inner =
            Document::new(int(width, "width")?, int(height, "height")?, &colors).map_err(js)?;
        Ok(Self { inner })
    }

    /// Like the constructor, starting with a "Background" layer filled with
    /// palette index `background` (1 = the first of `colors`; 0 leaves it
    /// empty). See `Document::with_background`.
    #[wasm_bindgen(js_name = withBackground)]
    pub fn with_background(
        width: f64,
        height: f64,
        colors: &[f64],
        background: f64,
    ) -> Result<WasmDocument, JsError> {
        let colors = colors_from_js(colors)?;
        let inner = Document::with_background(
            int(width, "width")?,
            int(height, "height")?,
            &colors,
            int(background, "background")?, // a u8: 0–255 or refused
        )
        .map_err(js)?;
        Ok(Self { inner })
    }

    /// Open a document from `.minxel` bytes (a `Uint8Array`). Throws with a
    /// readable reason if the file is damaged, not a minxel file, or from a
    /// newer version.
    ///
    /// `max_bytes` limits how much memory opening may use (default 1 GiB).
    /// Past it, the file is refused with an error instead of exhausting
    /// memory, which in WebAssembly would crash the engine.
    #[wasm_bindgen(js_name = fromBytes)]
    pub fn from_bytes(bytes: &[u8], max_bytes: Option<f64>) -> Result<WasmDocument, JsError> {
        let inner = match max_bytes {
            // Limits beyond what this platform can address (4 GiB on wasm32)
            // just mean "no extra limit": clamp rather than reject them.
            Some(limit) if limit >= usize::MAX as f64 => {
                Document::from_bytes_with_budget(bytes, usize::MAX)
            }
            Some(limit) => Document::from_bytes_with_budget(bytes, int(limit, "memory limit")?),
            None => Document::from_bytes(bytes),
        }
        .map_err(js)?;
        Ok(Self { inner })
    }

    /// Save the whole document, history included, as `.minxel` bytes.
    /// Throws during a stroke (end or cancel it first).
    #[wasm_bindgen(js_name = toBytes)]
    pub fn to_bytes(&self) -> Result<Vec<u8>, JsError> {
        self.inner.to_bytes().map_err(js)
    }

    /// Save without history (same picture, no undo/redo). See
    /// `Document::to_bytes_without_history`.
    #[wasm_bindgen(js_name = toBytesWithoutHistory)]
    pub fn to_bytes_without_history(&self) -> Result<Vec<u8>, JsError> {
        self.inner.to_bytes_without_history().map_err(js)
    }

    /// `[width, height]` of `thumbnailRgba(maxSide)`. See
    /// `Document::thumbnail_size`.
    #[wasm_bindgen(js_name = thumbnailSize)]
    pub fn thumbnail_size(&self, max_side: f64) -> Result<Vec<u32>, JsError> {
        let (w, h) = self.inner.thumbnail_size(int(max_side, "thumbnail size")?);
        Ok(vec![w, h])
    }

    /// A small RGBA preview of the visible layers. See
    /// `Document::thumbnail_rgba`.
    #[wasm_bindgen(js_name = thumbnailRgba)]
    pub fn thumbnail_rgba(&self, max_side: f64) -> Result<Vec<u8>, JsError> {
        Ok(self.inner.thumbnail_rgba(int(max_side, "thumbnail size")?))
    }

    /// A small RGBA preview of one layer, shown or hidden, the same size as
    /// `thumbnailRgba` (a group's: its switched-on layers together). See
    /// `Document::layer_thumbnail_rgba`.
    #[wasm_bindgen(js_name = layerThumbnailRgba)]
    pub fn layer_thumbnail_rgba(&self, id: f64, max_side: f64) -> Result<Vec<u8>, JsError> {
        self.inner
            .layer_thumbnail_rgba(layer_id(id)?, int(max_side, "thumbnail size")?)
            .map_err(js)
    }

    /// Changes whenever the layer's pixels do. See `Raster::version`.
    #[wasm_bindgen(js_name = layerVersion)]
    pub fn layer_version(&self, id: f64) -> Result<u32, JsError> {
        self.inner.layer_version(layer_id(id)?).map_err(js)
    }

    /// Every layer's pixel version in one call, as packed pairs:
    /// `[layerId, version, layerId, version, …]`, bottom layer first.
    #[wasm_bindgen(js_name = layerVersions)]
    pub fn layer_versions(&self) -> Vec<u32> {
        self.inner
            .layers()
            .iter()
            .flat_map(|l| [l.id().0, l.raster().version()])
            .collect()
    }

    /// The visible layers as an indexed PNG, each pixel enlarged to a
    /// `scale × scale` block. See `Document::export_png`.
    #[wasm_bindgen(js_name = exportPng)]
    pub fn export_png(&self, scale: f64) -> Result<Vec<u8>, JsError> {
        self.inner.export_png(int(scale, "scale")?).map_err(js)
    }

    /// Bumped on every change worth saving. See `Document::revision`.
    pub fn revision(&self) -> u32 {
        self.inner.revision()
    }

    #[wasm_bindgen(getter)]
    pub fn width(&self) -> u32 {
        self.inner.width()
    }

    #[wasm_bindgen(getter)]
    pub fn height(&self) -> u32 {
        self.inner.height()
    }

    // ----- palette ---------------------------------------------------------

    /// The listed colors as packed pairs: `[index, 0xRRGGBB, index, 0xRRGGBB, …]`.
    /// Which colors count as listed is decided by core, not by JS.
    #[wasm_bindgen(js_name = listedColors)]
    pub fn listed_colors(&self) -> Vec<u32> {
        self.inner
            .palette()
            .listed()
            .flat_map(|(index, color)| [index as u32, color.to_hex()])
            .collect()
    }

    #[wasm_bindgen(js_name = addColor)]
    pub fn add_color(&mut self, color: f64) -> Result<u8, JsError> {
        self.inner.add_color(rgb(color)?).map_err(js)
    }

    #[wasm_bindgen(js_name = setColor)]
    pub fn set_color(&mut self, index: f64, color: f64) -> Result<(), JsError> {
        self.inner
            .set_color(int(index, "palette index")?, rgb(color)?)
            .map_err(js)
    }

    #[wasm_bindgen(js_name = removeColor)]
    pub fn remove_color(&mut self, index: f64) -> Result<(), JsError> {
        self.inner
            .remove_color(int(index, "palette index")?)
            .map_err(js)
    }

    /// Swap the palette for `colors` (`0xRRGGBB`): listed color
    /// `listed[k]` becomes `colors[targets[k] - 1]`, or transparent for 0
    /// (positions from 1, as `suggestPaletteMapping` gives them). Every
    /// listed color must be in `listed`, once. One palette undo step. See
    /// `Document::swap_palette`.
    #[wasm_bindgen(js_name = swapPalette)]
    pub fn swap_palette(
        &mut self,
        colors: &[f64],
        listed: &[f64],
        targets: &[f64],
    ) -> Result<(), JsError> {
        if listed.len() != targets.len() {
            return Err(JsError::new("swapPalette: one target per listed color"));
        }
        let colors = colors_from_js(colors)?;
        // JS's "position + 1, 0 for transparent" becomes the core's
        // `Option<position>` here, at the boundary.
        let mapping = listed
            .iter()
            .zip(targets)
            .map(|(&old, &t)| {
                let target = int::<usize>(t, "swap target")?;
                Ok((int(old, "palette index")?, target.checked_sub(1)))
            })
            .collect::<Result<Vec<(u8, Option<usize>)>, JsError>>()?;
        self.inner.swap_palette(&colors, &mapping).map_err(js)
    }

    #[wasm_bindgen(js_name = removeColorReplacing)]
    pub fn remove_color_replacing(&mut self, index: f64, replacement: f64) -> Result<(), JsError> {
        self.inner
            .remove_color_replacing(
                int(index, "palette index")?,
                int(replacement, "replacement index")?,
            )
            .map_err(js)
    }

    /// 256 bytes: entry i is the index whose color pixels painted with i
    /// show (i itself unless that color was replaced).
    #[wasm_bindgen(js_name = resolveTable)]
    pub fn resolve_table(&self) -> Vec<u8> {
        self.inner.palette().resolve_table().to_vec()
    }

    #[wasm_bindgen(js_name = colorInUse)]
    pub fn color_in_use(&self, index: f64) -> Result<bool, JsError> {
        Ok(self.inner.color_in_use(int(index, "palette index")?))
    }

    /// The color showing at a document point. Takes the pointer's fractional
    /// position and rounds down to the pixel it's in; anything that isn't a
    /// finite number is off the canvas.
    #[wasm_bindgen(js_name = colorAt)]
    pub fn color_at(&self, x: f64, y: f64) -> u8 {
        if !(x.is_finite() && y.is_finite()) {
            return 0;
        }
        // `as i32` saturates huge values, which are off the canvas anyway.
        self.inner.color_at(x.floor() as i32, y.floor() as i32)
    }

    // ----- layers ----------------------------------------------------------
    // Listings come as parallel arrays, bottom layer first: entry i of each
    // describes the same layer.

    #[wasm_bindgen(js_name = layerIds)]
    pub fn layer_ids(&self) -> Vec<u32> {
        self.inner.layers().iter().map(|l| l.id().0).collect()
    }

    #[wasm_bindgen(js_name = layerNames)]
    pub fn layer_names(&self) -> Vec<String> {
        self.inner
            .layers()
            .iter()
            .map(|l| l.name().to_string())
            .collect()
    }

    /// 1 = visible, 0 = hidden.
    #[wasm_bindgen(js_name = layerVisibility)]
    pub fn layer_visibility(&self) -> Vec<u8> {
        self.inner
            .layers()
            .iter()
            .map(|l| l.visible() as u8)
            .collect()
    }

    /// Each layer's lock: 0 none, 1 alpha, 2 full (`Lock::code`).
    #[wasm_bindgen(js_name = layerLocks)]
    pub fn layer_locks(&self) -> Vec<u8> {
        self.inner
            .layers()
            .iter()
            .map(|l| l.lock().code())
            .collect()
    }

    /// Lock a layer: `lock` 0 none, 1 alpha, 2 full (`Lock::from_code`).
    #[wasm_bindgen(js_name = setLayerLock)]
    pub fn set_layer_lock(&mut self, id: f64, lock: u8) -> Result<(), JsError> {
        let lock = Lock::from_code(lock)
            .ok_or_else(|| JsError::new(&format!("invalid layer lock {lock}")))?;
        self.inner.set_layer_lock(layer_id(id)?, lock).map_err(js)
    }

    /// 1 = a reference layer (`Layer::reference`), 0 = not.
    #[wasm_bindgen(js_name = layerReferences)]
    pub fn layer_references(&self) -> Vec<u8> {
        self.inner
            .layers()
            .iter()
            .map(|l| l.reference() as u8)
            .collect()
    }

    /// Each layer's colorize role: 0 none, 1 hints, 2 blockers, 3 flats
    /// (`Role::code`).
    #[wasm_bindgen(js_name = layerRoles)]
    pub fn layer_roles(&self) -> Vec<u8> {
        self.inner
            .layers()
            .iter()
            .map(|l| l.role().code())
            .collect()
    }

    /// 1 = a layer group (`Layer::is_group`), 0 = a layer of pixels.
    #[wasm_bindgen(js_name = layerGroups)]
    pub fn layer_groups(&self) -> Vec<u8> {
        self.inner
            .layers()
            .iter()
            .map(|l| l.is_group() as u8)
            .collect()
    }

    /// Each layer's group's id, or 0 for none (ids are positive).
    #[wasm_bindgen(js_name = layerParents)]
    pub fn layer_parents(&self) -> Vec<u32> {
        self.inner
            .layers()
            .iter()
            .map(|l| l.parent().map_or(0, |p| p.0))
            .collect()
    }

    /// 1 = a group shown folded shut, 0 = not (or not a group).
    #[wasm_bindgen(js_name = layerFolded)]
    pub fn layer_folded(&self) -> Vec<u8> {
        self.inner
            .layers()
            .iter()
            .map(|l| l.folded() as u8)
            .collect()
    }

    /// 1 = the layer shows on the canvas: it and its group are visible
    /// (`Document::is_shown`). What a renderer draws by.
    #[wasm_bindgen(js_name = layerShown)]
    pub fn layer_shown(&self) -> Vec<u8> {
        self.inner
            .layers_shown()
            .into_iter()
            .map(u8::from)
            .collect()
    }

    /// Put a layer in a new group of its own; the group's id.
    #[wasm_bindgen(js_name = groupLayer)]
    pub fn group_layer(&mut self, id: f64) -> Result<u32, JsError> {
        self.inner
            .group_layer(layer_id(id)?)
            .map(|id| id.0)
            .map_err(js)
    }

    /// Take a group away, its layers staying where they are.
    pub fn ungroup(&mut self, id: f64) -> Result<(), JsError> {
        self.inner.ungroup(layer_id(id)?).map_err(js)
    }

    #[wasm_bindgen(js_name = setGroupFolded)]
    pub fn set_group_folded(&mut self, id: f64, folded: bool) -> Result<(), JsError> {
        self.inner
            .set_group_folded(layer_id(id)?, folded)
            .map_err(js)
    }

    // ----- colorize (see the engine's `colorize` module) -------------------

    #[wasm_bindgen(js_name = colorizeOn)]
    pub fn colorize_on(&self) -> bool {
        self.inner.colorize_on()
    }

    #[wasm_bindgen(js_name = startColorize)]
    pub fn start_colorize(&mut self) -> Result<(), JsError> {
        self.inner.start_colorize().map_err(js)
    }

    /// `close_gaps`: as a fill's (0 to `MAX_FILL_GAP`); `specks`: unhinted
    /// areas smaller than this many pixels merge (0 to `MAX_SPECK`).
    #[wasm_bindgen(js_name = colorizePreview)]
    pub fn colorize_preview(&mut self, close_gaps: f64, specks: f64) -> Result<(), JsError> {
        let options = colorize_options(close_gaps, specks)?;
        self.inner.colorize_preview(options).map_err(js)
    }

    /// The new layer's id.
    #[wasm_bindgen(js_name = applyColorize)]
    pub fn apply_colorize(&mut self, close_gaps: f64, specks: f64) -> Result<u32, JsError> {
        let options = colorize_options(close_gaps, specks)?;
        self.inner
            .apply_colorize(options)
            .map(|id| id.0)
            .map_err(js)
    }

    #[wasm_bindgen(js_name = cancelColorize)]
    pub fn cancel_colorize(&mut self) -> Result<(), JsError> {
        self.inner.cancel_colorize().map_err(js)
    }

    #[wasm_bindgen(js_name = setLayerReference)]
    pub fn set_layer_reference(&mut self, id: f64, reference: bool) -> Result<(), JsError> {
        self.inner
            .set_layer_reference(layer_id(id)?, reference)
            .map_err(js)
    }

    #[wasm_bindgen(js_name = activeLayer)]
    pub fn active_layer(&self) -> u32 {
        self.inner.active_layer().0
    }

    #[wasm_bindgen(js_name = selectLayer)]
    pub fn select_layer(&mut self, id: f64) -> Result<(), JsError> {
        self.inner.select_layer(layer_id(id)?).map_err(js)
    }

    #[wasm_bindgen(js_name = setLayerVisible)]
    pub fn set_layer_visible(&mut self, id: f64, visible: bool) -> Result<(), JsError> {
        self.inner
            .set_layer_visible(layer_id(id)?, visible)
            .map_err(js)
    }

    #[wasm_bindgen(js_name = addLayer)]
    pub fn add_layer(&mut self) -> Result<u32, JsError> {
        self.inner.add_layer().map(|id| id.0).map_err(js)
    }

    #[wasm_bindgen(js_name = deleteLayer)]
    pub fn delete_layer(&mut self, id: f64) -> Result<(), JsError> {
        self.inner.delete_layer(layer_id(id)?).map_err(js)
    }

    /// Split a layer into one layer per color on it, as one undoable step
    /// (see the engine's `split_layer_by_color`). The pieces' ids, bottom
    /// first; empty if it has fewer than two colors.
    #[wasm_bindgen(js_name = splitLayerByColor)]
    pub fn split_layer_by_color(&mut self, id: f64) -> Result<Vec<u32>, JsError> {
        let pieces = self.inner.split_layer_by_color(layer_id(id)?).map_err(js)?;
        Ok(pieces.into_iter().map(|id| id.0).collect())
    }

    /// Duplicate a layer just above it, selected (see the engine's
    /// `duplicate_layer`). The copy's id.
    #[wasm_bindgen(js_name = duplicateLayer)]
    pub fn duplicate_layer(&mut self, id: f64) -> Result<u32, JsError> {
        self.inner
            .duplicate_layer(layer_id(id)?)
            .map(|id| id.0)
            .map_err(js)
    }

    /// Merge a layer down onto the one below, selected (see the engine's
    /// `merge_layer_down`). The merged layer's id.
    #[wasm_bindgen(js_name = mergeLayerDown)]
    pub fn merge_layer_down(&mut self, id: f64) -> Result<u32, JsError> {
        self.inner
            .merge_layer_down(layer_id(id)?)
            .map(|id| id.0)
            .map_err(js)
    }

    /// Move a layer (a group with its layers) so it ends up at `to`, in
    /// group `parent` (0 for none). See the engine's `move_layer`.
    #[wasm_bindgen(js_name = moveLayer)]
    pub fn move_layer(&mut self, id: f64, to: f64, parent: f64) -> Result<(), JsError> {
        let parent = match parent {
            0.0 => None,
            p => Some(layer_id(p)?),
        };
        self.inner
            .move_layer(layer_id(id)?, int(to, "layer position")?, parent)
            .map_err(js)
    }

    #[wasm_bindgen(js_name = renameLayer)]
    pub fn rename_layer(&mut self, id: f64, name: String) -> Result<(), JsError> {
        self.inner.rename_layer(layer_id(id)?, name).map_err(js)
    }

    // ----- pixel edits -----------------------------------------------------

    #[wasm_bindgen(js_name = beginEdit)]
    pub fn begin_edit(&mut self) -> Result<(), JsError> {
        self.inner.begin_edit().map_err(js)
    }

    #[wasm_bindgen(js_name = setPixel)]
    pub fn set_pixel(&mut self, x: f64, y: f64, color: f64) -> Result<(), JsError> {
        self.inner
            .set_pixel(
                int(x, "coordinate")?,
                int(y, "coordinate")?,
                int(color, "palette index")?,
            )
            .map_err(js)
    }

    #[wasm_bindgen(js_name = drawLine)]
    pub fn draw_line(
        &mut self,
        x0: f64,
        y0: f64,
        x1: f64,
        y1: f64,
        color: f64,
    ) -> Result<(), JsError> {
        let from = (int(x0, "coordinate")?, int(y0, "coordinate")?);
        let to = (int(x1, "coordinate")?, int(y1, "coordinate")?);
        self.inner
            .draw_line(from, to, int(color, "palette index")?)
            .map_err(js)
    }

    /// Bucket fill at pixel (x, y), inside an edit. `source`: what it
    /// looks at to find the region, "layer" (the active one) or "visible"
    /// (everything visible). `extent`: how far it reaches, "connected" (the
    /// region) or "everywhere" (every pixel of the tapped color). Named, as
    /// the engine's enums are, so a third choice later breaks nothing.
    /// `close_gaps`: close gaps in the lines up to this many pixels wide
    /// (0: don't; connected fills only; at most `MAX_FILL_GAP`).
    pub fn fill(
        &mut self,
        x: f64,
        y: f64,
        color: f64,
        source: &str,
        extent: &str,
        close_gaps: f64,
    ) -> Result<(), JsError> {
        let source = match source {
            "layer" => FillSource::Layer,
            "visible" => FillSource::Visible,
            "reference" => FillSource::Reference,
            other => return Err(JsError::new(&format!("unknown fill source: {other:?}"))),
        };
        let extent = match extent {
            "connected" => FillExtent::Connected,
            "everywhere" => FillExtent::Everywhere,
            other => return Err(JsError::new(&format!("unknown fill extent: {other:?}"))),
        };
        // Over `MAX_FILL_GAP` is the engine's to refuse ("invalid gap size").
        let close_gaps: u32 = int(close_gaps, "gap size")?;
        let options = FillOptions {
            source,
            extent,
            close_gaps,
        };
        let (x, y) = (int(x, "coordinate")?, int(y, "coordinate")?);
        self.inner
            .fill(x, y, int(color, "palette index")?, options)
            .map_err(js)
    }

    /// Returns whether any pixel changed.
    #[wasm_bindgen(js_name = endEdit)]
    pub fn end_edit(&mut self) -> Result<bool, JsError> {
        self.inner.end_edit().map_err(js)
    }

    /// Abandon the edit: restore its pixels and record nothing.
    #[wasm_bindgen(js_name = cancelEdit)]
    pub fn cancel_edit(&mut self) -> Result<(), JsError> {
        self.inner.cancel_edit().map_err(js)
    }

    // ----- selection -------------------------------------------------------

    /// Select a rectangle between corners (x0, y0) and (x1, y1), pixel edges
    /// in canvas pixels (rounded to whole pixels), combined with the
    /// selection by `mode`: "replace", "add" or "subtract".
    #[wasm_bindgen(js_name = selectRect)]
    pub fn select_rect(
        &mut self,
        x0: f64,
        y0: f64,
        x1: f64,
        y1: f64,
        mode: &str,
    ) -> Result<(), JsError> {
        let mode = select_mode(mode)?;
        let corner = |x: f64, y: f64| -> Result<(i64, i64), JsError> {
            if !(x.is_finite() && y.is_finite()) {
                return Err(JsError::new("selection corners must be numbers"));
            }
            // `as i64` saturates: far off the canvas is clipped anyway.
            Ok((x.round() as i64, y.round() as i64))
        };
        self.inner
            .select_rect(corner(x0, y0)?, corner(x1, y1)?, mode)
            .map_err(js)
    }

    /// Select the pixels inside a polygon, `[x0, y0, x1, y1, …]` in canvas
    /// pixels (a lasso's path; see `Selection::polygon`), combined by
    /// `mode` as for `selectRect`.
    #[wasm_bindgen(js_name = selectPolygon)]
    pub fn select_polygon(&mut self, points: &[f64], mode: &str) -> Result<(), JsError> {
        let mode = select_mode(mode)?;
        let points: Vec<(f64, f64)> = points
            .as_chunks::<2>()
            .0
            .iter()
            .map(|&[x, y]| (x, y))
            .collect();
        self.inner.select_polygon(&points, mode).map_err(js)
    }

    #[wasm_bindgen(js_name = selectAll)]
    pub fn select_all(&mut self) -> Result<(), JsError> {
        self.inner.select_all().map_err(js)
    }

    #[wasm_bindgen(js_name = selectNone)]
    pub fn select_none(&mut self) -> Result<(), JsError> {
        self.inner.select_none().map_err(js)
    }

    #[wasm_bindgen(js_name = invertSelection)]
    pub fn invert_selection(&mut self) -> Result<(), JsError> {
        self.inner.invert_selection().map_err(js)
    }

    /// The selection's bounds, `[x, y, width, height]`, or empty for none.
    #[wasm_bindgen(js_name = selectionBounds)]
    pub fn selection_bounds(&self) -> Vec<u32> {
        self.inner
            .selection()
            .and_then(|s| s.bounds())
            .map_or(Vec::new(), |(x, y, w, h)| vec![x, y, w, h])
    }

    /// The selection, one byte per canvas pixel (255 selected, 0 not),
    /// rows top to bottom; empty for none. For the renderer's mask.
    #[wasm_bindgen(js_name = selectionMask)]
    pub fn selection_mask(&self) -> Vec<u8> {
        self.inner.selection().map_or(Vec::new(), |s| s.to_bytes())
    }

    /// Bumped whenever the selection changes.
    #[wasm_bindgen(js_name = selectionVersion)]
    pub fn selection_version(&self) -> u32 {
        self.inner.selection_version()
    }

    // ----- transforms ------------------------------------------------------

    /// Start a transform of the active layer (see
    /// `Document::begin_transform`). Returns the rectangle lifted,
    /// `[x, y, width, height]`.
    #[wasm_bindgen(js_name = beginTransform)]
    pub fn begin_transform(&mut self) -> Result<Vec<u32>, JsError> {
        let r = self.inner.begin_transform().map_err(js)?;
        Ok(vec![r.x, r.y, r.width, r.height])
    }

    /// Place the lifted pixels by the map (a, b, c, d, e, f): (x, y) →
    /// (a·x + c·y + e, b·x + d·y + f), canvas pixels to canvas pixels, as a
    /// `DOMMatrix`'s.
    #[wasm_bindgen(js_name = setTransform)]
    pub fn set_transform(
        &mut self,
        a: f64,
        b: f64,
        c: f64,
        d: f64,
        e: f64,
        f: f64,
    ) -> Result<(), JsError> {
        self.inner
            .set_transform(Affine { a, b, c, d, e, f })
            .map_err(js)
    }

    /// Keep the transform, one undo step. Returns whether any pixel changed.
    #[wasm_bindgen(js_name = commitTransform)]
    pub fn commit_transform(&mut self) -> Result<bool, JsError> {
        self.inner.commit_transform().map_err(js)
    }

    #[wasm_bindgen(js_name = cancelTransform)]
    pub fn cancel_transform(&mut self) -> Result<(), JsError> {
        self.inner.cancel_transform().map_err(js)
    }

    #[wasm_bindgen(js_name = isTransforming)]
    pub fn is_transforming(&self) -> bool {
        self.inner.is_transforming()
    }

    // ----- brush strokes ---------------------------------------------------

    /// Start a brush stroke. `brush_json` is a brush description (see
    /// `minxel_core::brush::Brush`), validated here. `seed` (a whole number
    /// from 0 to 2³² − 1) picks the stroke's jitter and scatter.
    #[wasm_bindgen(js_name = beginStroke)]
    pub fn begin_stroke(&mut self, brush_json: &str, color: f64, seed: f64) -> Result<(), JsError> {
        let brush = Brush::from_json(brush_json).map_err(js)?;
        let (color, seed) = (int(color, "palette index")?, int(seed, "stroke seed")?);
        self.inner.begin_stroke(&brush, color, seed).map_err(js)
    }

    /// Feed pen samples, packed five numbers each:
    /// `[x, y, pressure, rotation, time, x, y, …]` (a `Float64Array`). One
    /// call per batch keeps crossings into WebAssembly few.
    #[wasm_bindgen(js_name = addSamples)]
    pub fn add_samples(&mut self, packed: &[f64]) -> Result<(), JsError> {
        if packed.len() % 5 != 0 {
            return Err(JsError::new("samples must come in groups of five numbers"));
        }
        // `as_chunks` splits the slice into fixed-size arrays (plus a
        // remainder, empty here: checked above), so each can be unpacked by
        // pattern.
        let (groups, _) = packed.as_chunks::<5>();
        let samples: Vec<Sample> = groups
            .iter()
            .map(|&[x, y, pressure, rotation, time]| Sample {
                x,
                y,
                pressure,
                rotation,
                time,
            })
            .collect();
        self.inner.add_samples(&samples).map_err(js)
    }

    /// Finish the stroke (one undo step). Returns whether anything changed.
    #[wasm_bindgen(js_name = endStroke)]
    pub fn end_stroke(&mut self) -> Result<bool, JsError> {
        self.inner.end_stroke().map_err(js)
    }

    /// Abandon the stroke: its pixels are restored, nothing is recorded.
    #[wasm_bindgen(js_name = cancelStroke)]
    pub fn cancel_stroke(&mut self) -> Result<(), JsError> {
        self.inner.cancel_stroke().map_err(js)
    }

    #[wasm_bindgen(js_name = isEditing)]
    pub fn is_editing(&self) -> bool {
        self.inner.is_editing()
    }

    // ----- history ---------------------------------------------------------

    // A chain is passed as `kind` and `layer` (see `chain`).

    /// `[undoCount, redoCount]` the chain can take right now (none when its
    /// next step would be refused, as on a hidden or locked layer, or for a
    /// layer that doesn't exist; at most 1 each on an alpha-locked layer:
    /// `available_steps`).
    #[wasm_bindgen(js_name = availableSteps)]
    pub fn available_steps(&self, kind: &str, layer: f64) -> Result<Vec<u32>, JsError> {
        let (undo, redo) = self.inner.available_steps(chain(kind, layer)?);
        Ok(vec![undo as u32, redo as u32])
    }

    pub fn undo(&mut self, kind: &str, layer: f64) -> Result<bool, JsError> {
        self.inner.undo(chain(kind, layer)?).map_err(js)
    }

    pub fn redo(&mut self, kind: &str, layer: f64) -> Result<bool, JsError> {
        self.inner.redo(chain(kind, layer)?).map_err(js)
    }

    // ----- change tracking (for renderers) ---------------------------------

    #[wasm_bindgen(js_name = paletteVersion)]
    pub fn palette_version(&self) -> u32 {
        self.inner.palette_version()
    }

    #[wasm_bindgen(js_name = layersVersion)]
    pub fn layers_version(&self) -> u32 {
        self.inner.layers_version()
    }

    /// Changed tiles since the last call, as packed pairs:
    /// `[layerId, tileIndex, layerId, tileIndex, …]`. Taking clears the list.
    #[wasm_bindgen(js_name = takeDirtyTiles)]
    pub fn take_dirty_tiles(&mut self) -> Vec<u32> {
        self.inner
            .take_dirty_tiles()
            .into_iter()
            .flat_map(|(id, tile)| [id.0, tile as u32])
            .collect()
    }

    /// The palette as 1024 bytes: 256 RGBA entries, one per index. Alpha is 0
    /// (transparent) for index 0, missing slots and colors replaced by
    /// transparency; replaced colors hold their replacement's color.
    /// (`Document::palette_rgba`.)
    #[wasm_bindgen(js_name = paletteRgba)]
    pub fn palette_rgba(&self) -> Vec<u8> {
        self.inner.palette_rgba().to_vec()
    }

    /// Where a tile's 4096 bytes (64×64 palette indices, row by row) live in
    /// WebAssembly memory, or 0 if the tile is empty (all transparent).
    ///
    /// This lets JS read pixels without copying them: it wraps the bytes in a
    /// `Uint8Array` over the module's memory and hands that straight to WebGL.
    /// The address is only valid until the next call into the engine, on any
    /// document. Changes can replace or free tiles, and *any* call that
    /// allocates (even a read like `layerNames`) can grow WebAssembly memory,
    /// which detaches every existing view of it. Read it, use it, discard it.
    #[wasm_bindgen(js_name = tilePtr)]
    pub fn tile_ptr(&self, layer: f64, tile: f64) -> Result<u32, JsError> {
        let id = layer_id(layer)?;
        let raster = self
            .inner
            .layer(id)
            .ok_or_else(|| js(Error::NoSuchLayer(id)))?
            .raster();
        let index: usize = int(tile, "tile index")?;
        if index >= raster.tile_count() {
            return Err(invalid("tile index", tile));
        }
        // Addresses in 32-bit WebAssembly fit in a u32. (In a native 64-bit
        // test build this would truncate, but only the WASM build calls it.)
        Ok(raster.tile(index).map_or(0, |t| t.as_ptr() as usize as u32))
    }

    // ----- output ----------------------------------------------------------

    /// All visible layers flattened to RGBA bytes (a `Uint8Array`, 4 bytes per
    /// pixel, top row first). Ready for `new ImageData(...)` in a browser.
    #[wasm_bindgen(js_name = compositeRgba)]
    pub fn composite_rgba(&self) -> Vec<u8> {
        self.inner.composite_rgba()
    }
}
