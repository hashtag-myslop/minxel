//! # minxel-core
//!
//! The platform-independent engine behind minxel. (`//!` comments document the
//! enclosing item, here the whole crate. `///` comments document the item that
//! follows them. Both appear in `cargo doc` output.)
//!
//! This crate will own everything that must behave **identically on every
//! device**: the palette, indexed-color layers, per-layer history, the brush
//! engine and the `.minxel` file format. See `docs/architecture.md` for why.
//!
//! Ground rules for code in this crate:
//! - **No platform APIs.** No DOM, no filesystem, no network, no clock. Hosts
//!   pass data in and take data out. That keeps the crate usable in a browser
//!   (via WASM), a native app or a server.
//! - **Deterministic.** The same inputs must produce the same pixels on every
//!   machine. In practice: avoid floating-point functions whose results vary
//!   by platform (e.g. `f32::sin`) in anything that decides pixels.
//!
//! Right now this is a placeholder that proves the build pipeline works end to
//! end (Rust, then WASM, then TypeScript, then the browser). Real modules arrive
//! in phase 1.

/// The version of this crate, taken from Cargo.toml at compile time.
///
/// `env!` reads an environment variable *while compiling*, and Cargo sets
/// `CARGO_PKG_VERSION` for every crate it builds. So the string is baked into
/// the binary, with no runtime lookup.
pub const VERSION: &str = env!("CARGO_PKG_VERSION");

// Unit tests live next to the code they test, in a `tests` module that is only
// compiled for `cargo test` (that's what `#[cfg(test)]` means).
#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn version_is_set() {
        assert!(!VERSION.is_empty());
    }
}
