//! **Golden brush output.** Fixed brushes and a fixed stroke, in
//! `golden-strokes.json`, must paint exactly the pixels whose hashes are
//! stored there (one per brush, over the layer's palette indices), forever,
//! under the same `ENGINE_VERSION`. Strokes recorded in files are replayed
//! by the engine, so any change to brush pixels would silently change
//! people's drawings.
//!
//! If this test fails, a change altered brush pixels. The failure names the
//! brushes that changed and prints the new hashes. Either undo the change,
//! or (deliberately) bump `ENGINE_VERSION` and paste in the new hashes,
//! knowing strokes recorded under the old version must still replay under
//! the old rules. (Until stroke records ship, updating the hashes is enough.)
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
    seed: u32,
    hashes: Vec<String>,
    brushes: Vec<serde_json::Value>,
    samples: Vec<[f64; 5]>,
}

/// FNV-1a, 64-bit: a tiny, stable hash, easy to write identically in TS.
fn fnv1a(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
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

    let mut hashes = Vec::new();
    for json in &golden.brushes {
        let brush = Brush::from_json(&json.to_string()).unwrap();
        let mut doc =
            Document::new(golden.width, golden.height, &[Rgb::from_hex(0x22_2034)]).unwrap();
        doc.begin_stroke(&brush, 1, golden.seed).unwrap();
        for batch in samples.chunks(golden.batch) {
            doc.add_samples(batch).unwrap();
        }
        doc.end_stroke().unwrap();
        // The layer's palette indices, row by row: the brush's output alone
        // (not colors, which compositing and the palette decide).
        let raster = doc.layer(doc.active_layer()).unwrap().raster();
        let indices: Vec<u8> = (0..golden.height)
            .flat_map(|y| (0..golden.width).map(move |x| raster.get(x, y)))
            .collect();
        hashes.push(format!("{:016x}", fnv1a(&indices)));
    }

    // Compare brush by brush, so a failure says which brushes changed.
    let changed: Vec<usize> = (0..hashes.len())
        .filter(|&i| golden.hashes.get(i) != Some(&hashes[i]))
        .collect();
    assert!(
        changed.is_empty() && hashes.len() == golden.hashes.len(),
        "brush pixels changed for brushes {changed:?}; new hashes: {hashes:#?}"
    );
}
