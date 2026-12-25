//! **Golden brush output.** Fixed brushes and a fixed stroke, in
//! `golden-strokes.json`, must paint exactly the pixels whose hash is stored
//! there, forever, under the same `ENGINE_VERSION`. Strokes recorded in
//! files are replayed by the engine, so any change to brush pixels would
//! silently change people's drawings.
//!
//! If this test fails, a change altered brush pixels. Either undo it, or
//! (deliberately) bump `ENGINE_VERSION` and update the fixture's hash,
//! knowing strokes recorded under the old version must still replay under
//! the old rules.
//!
//! The same fixture is checked through the WebAssembly build by
//! `packages/core/src/index.test.ts`, so CI also proves both builds agree.
//!
//! This is an integration test (in `tests/`, not `src/`): it uses only the
//! crate's public API, as a host would.

use minxel_core::brush::{Brush, ENGINE_VERSION, Sample};
use minxel_core::{Document, Rgb};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Golden {
    engine_version: u32,
    width: u32,
    height: u32,
    batch: usize,
    hash: String,
    brushes: Vec<serde_json::Value>,
    samples: Vec<[f64; 5]>,
}

/// FNV-1a, 64-bit: a tiny, stable hash, easy to write identically in TS.
fn fnv1a(mut hash: u64, bytes: &[u8]) -> u64 {
    for &b in bytes {
        hash = (hash ^ b as u64).wrapping_mul(0x0100_0000_01b3);
    }
    hash
}

#[test]
fn golden_output_is_unchanged() {
    let golden: Golden = serde_json::from_str(include_str!("golden-strokes.json")).unwrap();
    assert_eq!(
        golden.engine_version, ENGINE_VERSION,
        "the fixture belongs to another engine version"
    );
    let samples: Vec<Sample> = golden
        .samples
        .iter()
        .map(|&[x, y, pressure, rotation, time]| Sample {
            x,
            y,
            pressure,
            rotation,
            time,
        })
        .collect();
    let mut hash = 0xcbf2_9ce4_8422_2325;
    for json in &golden.brushes {
        let brush = Brush::from_json(&json.to_string()).unwrap();
        let mut doc =
            Document::new(golden.width, golden.height, &[Rgb::from_hex(0x22_2034)]).unwrap();
        doc.begin_stroke(&brush, 1).unwrap();
        for batch in samples.chunks(golden.batch) {
            doc.add_samples(batch).unwrap();
        }
        doc.end_stroke().unwrap();
        hash = fnv1a(hash, &doc.composite_rgba());
    }
    assert_eq!(format!("{hash:016x}"), golden.hash, "brush pixels changed");
}
