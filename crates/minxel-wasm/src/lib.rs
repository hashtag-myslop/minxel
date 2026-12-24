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
//! Design rule: keep this layer **thin**. It translates types and nothing more.
//! Logic belongs in minxel-core, where it's shared with every other host.
//! The API should also be **coarse-grained**. Each call between JS and WASM
//! has a small overhead, so we'll prefer "here are 50 pen samples" over 50
//! separate calls.

use wasm_bindgen::prelude::*;

/// Returns minxel-core's version string. Exists to prove the pipeline works:
/// the web app calls it and shows the result.
///
/// `js_name` sets the name JS sees, so it follows JS naming conventions
/// (camelCase) while the Rust function keeps Rust's (snake_case).
#[wasm_bindgen(js_name = coreVersion)]
pub fn core_version() -> String {
    minxel_core::VERSION.to_string()
}
