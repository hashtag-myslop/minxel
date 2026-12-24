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
//! - **Plain types at the boundary.** Numbers, strings and typed arrays cross
//!   cheaply. Richer shapes (e.g. "a layer" as an object) are assembled on the
//!   TypeScript side, in packages/core, which is easier to evolve.
//! - **Coarse-grained.** Each JS↔WASM call has a small cost, so prefer one call
//!   that does a lot (e.g. `drawLine`) over many tiny ones.

use minxel_core::{Chain, Document, Error, LayerId, Rgb};
use wasm_bindgen::prelude::*;

/// Returns minxel-core's version string.
///
/// `js_name` sets the name JS sees, so it follows JS conventions (camelCase)
/// while the Rust function follows Rust's (snake_case).
#[wasm_bindgen(js_name = coreVersion)]
pub fn core_version() -> String {
    minxel_core::VERSION.to_string()
}

/// Engine errors become JS `Error` objects carrying the engine's message, so
/// a failed call throws in JS like any other error.
fn js(err: Error) -> JsError {
    JsError::new(&err.to_string())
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
    /// `Uint32Array` of `0xRRGGBB` values for the starting palette.
    #[wasm_bindgen(constructor)]
    pub fn new(width: u32, height: u32, colors: &[u32]) -> Result<WasmDocument, JsError> {
        let colors: Vec<Rgb> = colors.iter().map(|&c| Rgb::from_hex(c)).collect();
        let inner = Document::new(width, height, &colors).map_err(js)?;
        Ok(Self { inner })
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

    /// Number of palette slots including the reserved index 0.
    #[wasm_bindgen(js_name = paletteLength)]
    pub fn palette_length(&self) -> u32 {
        self.inner.palette().len() as u32
    }

    /// `0xRRGGBB` at `index`, or `undefined` for 0 or a missing slot.
    #[wasm_bindgen(js_name = paletteColor)]
    pub fn palette_color(&self, index: u8) -> Option<u32> {
        self.inner.palette().color(index).map(Rgb::to_hex)
    }

    /// Whether the slot at `index` is shown in the palette.
    #[wasm_bindgen(js_name = paletteListed)]
    pub fn palette_listed(&self, index: u8) -> bool {
        self.inner.palette().slot(index).is_some_and(|s| s.listed)
    }

    #[wasm_bindgen(js_name = addColor)]
    pub fn add_color(&mut self, color: u32) -> Result<u8, JsError> {
        self.inner.add_color(Rgb::from_hex(color)).map_err(js)
    }

    #[wasm_bindgen(js_name = setColor)]
    pub fn set_color(&mut self, index: u8, color: u32) -> Result<(), JsError> {
        self.inner
            .set_color(index, Rgb::from_hex(color))
            .map_err(js)
    }

    #[wasm_bindgen(js_name = removeColor)]
    pub fn remove_color(&mut self, index: u8) -> Result<(), JsError> {
        self.inner.remove_color(index).map_err(js)
    }

    // ----- layers ----------------------------------------------------------

    /// Layer ids, bottom first.
    #[wasm_bindgen(js_name = layerIds)]
    pub fn layer_ids(&self) -> Vec<u32> {
        self.inner.layers().iter().map(|l| l.id().0).collect()
    }

    #[wasm_bindgen(js_name = layerName)]
    pub fn layer_name(&self, id: u32) -> Option<String> {
        self.inner.layer(LayerId(id)).map(|l| l.name().to_string())
    }

    #[wasm_bindgen(js_name = layerVisible)]
    pub fn layer_visible(&self, id: u32) -> Option<bool> {
        self.inner.layer(LayerId(id)).map(|l| l.visible())
    }

    #[wasm_bindgen(js_name = activeLayer)]
    pub fn active_layer(&self) -> u32 {
        self.inner.active_layer().0
    }

    #[wasm_bindgen(js_name = selectLayer)]
    pub fn select_layer(&mut self, id: u32) -> Result<(), JsError> {
        self.inner.select_layer(LayerId(id)).map_err(js)
    }

    #[wasm_bindgen(js_name = setLayerVisible)]
    pub fn set_layer_visible(&mut self, id: u32, visible: bool) -> Result<(), JsError> {
        self.inner
            .set_layer_visible(LayerId(id), visible)
            .map_err(js)
    }

    #[wasm_bindgen(js_name = addLayer)]
    pub fn add_layer(&mut self) -> Result<u32, JsError> {
        self.inner.add_layer().map(|id| id.0).map_err(js)
    }

    #[wasm_bindgen(js_name = deleteLayer)]
    pub fn delete_layer(&mut self, id: u32) -> Result<(), JsError> {
        self.inner.delete_layer(LayerId(id)).map_err(js)
    }

    #[wasm_bindgen(js_name = moveLayer)]
    pub fn move_layer(&mut self, id: u32, to: u32) -> Result<(), JsError> {
        self.inner.move_layer(LayerId(id), to as usize).map_err(js)
    }

    #[wasm_bindgen(js_name = renameLayer)]
    pub fn rename_layer(&mut self, id: u32, name: String) -> Result<(), JsError> {
        self.inner.rename_layer(LayerId(id), name).map_err(js)
    }

    // ----- pixel edits -----------------------------------------------------

    #[wasm_bindgen(js_name = beginEdit)]
    pub fn begin_edit(&mut self) -> Result<(), JsError> {
        self.inner.begin_edit().map_err(js)
    }

    #[wasm_bindgen(js_name = setPixel)]
    pub fn set_pixel(&mut self, x: i32, y: i32, color: u8) -> Result<(), JsError> {
        self.inner.set_pixel(x, y, color).map_err(js)
    }

    #[wasm_bindgen(js_name = drawLine)]
    pub fn draw_line(
        &mut self,
        x0: i32,
        y0: i32,
        x1: i32,
        y1: i32,
        color: u8,
    ) -> Result<(), JsError> {
        self.inner.draw_line((x0, y0), (x1, y1), color).map_err(js)
    }

    /// Returns whether any pixel changed.
    #[wasm_bindgen(js_name = endEdit)]
    pub fn end_edit(&mut self) -> Result<bool, JsError> {
        self.inner.end_edit().map_err(js)
    }

    #[wasm_bindgen(js_name = isEditing)]
    pub fn is_editing(&self) -> bool {
        self.inner.is_editing()
    }

    // ----- history ---------------------------------------------------------

    /// The active chain's kind: `"layer"`, `"palette"` or `"layers"`. For
    /// `"layer"`, the layer is the one `activeChainLayer` returns.
    #[wasm_bindgen(js_name = activeChainKind)]
    pub fn active_chain_kind(&self) -> String {
        match self.inner.active_chain() {
            Chain::Layer(_) => "layer",
            Chain::Palette => "palette",
            Chain::Layers => "layers",
        }
        .to_string()
    }

    /// The layer whose chain is active, or `undefined` if it's not a layer chain.
    #[wasm_bindgen(js_name = activeChainLayer)]
    pub fn active_chain_layer(&self) -> Option<u32> {
        match self.inner.active_chain() {
            Chain::Layer(id) => Some(id.0),
            _ => None,
        }
    }

    /// `[undoCount, redoCount]` for the active chain.
    #[wasm_bindgen(js_name = activeChainLengths)]
    pub fn active_chain_lengths(&self) -> Vec<u32> {
        let (undo, redo) = self
            .inner
            .history_lens(self.inner.active_chain())
            .unwrap_or((0, 0));
        vec![undo as u32, redo as u32]
    }

    pub fn undo(&mut self) -> Result<bool, JsError> {
        self.inner.undo().map_err(js)
    }

    pub fn redo(&mut self) -> Result<bool, JsError> {
        self.inner.redo().map_err(js)
    }

    // ----- output ----------------------------------------------------------

    /// All visible layers flattened to RGBA bytes (a `Uint8Array`, 4 bytes per
    /// pixel, top row first). Ready for `new ImageData(...)` in a browser.
    #[wasm_bindgen(js_name = compositeRgba)]
    pub fn composite_rgba(&self) -> Vec<u8> {
        self.inner.composite_rgba()
    }
}
