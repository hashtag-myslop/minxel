//! # minxel-core
//!
//! The platform-independent engine behind minxel. (`//!` comments document the
//! enclosing item, here the whole crate. `///` comments document the item that
//! follows them. Both appear in `cargo doc` output.)
//!
//! This crate owns everything that must behave **identically on every device**:
//! the palette, indexed-color layers, history, and (later) the brush engine and
//! the `.minxel` file format. See `docs/architecture.md` for why.
//!
//! Ground rules for code in this crate:
//! - **No platform APIs.** No DOM, no filesystem, no network, no clock. Hosts
//!   pass data in and take data out. That keeps the crate usable in a browser
//!   (via WASM), a native app or a server.
//! - **Deterministic.** The same inputs must produce the same pixels on every
//!   machine. In practice: avoid floating-point functions whose results vary
//!   by platform (e.g. `f32::sin`) in anything that decides pixels.
//!
//! ## Map of the crate
//!
//! - [`brush`]: the brush engine: pen samples → stamps → pixels.
//! - [`colorize`]: flats behind lineart, all at once (hints, blockers, areas).
//! - [`document`]: the entry point. A [`Document`] holds the palette, the layers
//!   and the history chains, and decides which chain undo acts on.
//! - [`layer`]: one layer's pixels, its history chain, and pixel edits.
//! - [`palette`]: colors by index, with slots that are never destroyed.
//! - [`palette_file`]: palette files (`.hex`, `.gpl`, `.pal`, `.png`) in
//!   and out.
//! - [`palette_swap`]: which new color each old one becomes, in a swap.
//! - [`raster`]: tiled pixel storage (64×64 tiles, empty tiles cost nothing).
//! - `history` (internal): generic undo/redo stacks shared by every chain.
//! - [`format`]: the `.minxel` file format (save/load with history).
//! - [`error`]: everything that can go wrong.

// Each `mod` line includes the file of the same name (e.g. src/raster.rs).
// `pub` makes the module visible to users of this crate.
pub mod brush;
pub mod colorize;
pub mod document;
pub mod error;
pub mod flood;
pub mod format;
pub(crate) mod gaps;
// Internal mechanics, not part of the public API (hence `pub(crate)`).
pub(crate) mod history;
pub mod layer;
pub mod palette;
pub mod palette_file;
pub mod palette_swap;
pub mod raster;
pub mod selection;
pub mod transform;

// Test-only: a counting allocator so tests can measure real memory use.
#[cfg(test)]
mod test_alloc;

// Re-exports: the types most callers need, importable straight from the crate
// root (`minxel_core::Document` rather than `minxel_core::document::Document`).
pub use colorize::{ColorizeOptions, MAX_SPECK};
pub use document::{Chain, Document};
pub use error::{Error, LayerAction};
pub use flood::{FillExtent, FillOptions, FillSource, MAX_FILL_GAP};
pub use layer::{LayerId, Lock};
pub use palette::Rgb;
pub use selection::{SelectMode, Selection};
pub use transform::{Affine, Rect};

/// The version of this crate, taken from Cargo.toml at compile time.
///
/// `env!` reads an environment variable *while compiling*, and Cargo sets
/// `CARGO_PKG_VERSION` for every crate it builds. So the string is baked into
/// the binary, with no runtime lookup.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_is_set() {
        assert!(!VERSION.is_empty());
    }
}
