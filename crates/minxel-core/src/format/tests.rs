//! Tests for the `.minxel` format. They live in their own file because there
//! are many; `#[cfg(test)] mod tests;` in mod.rs includes it.

use std::io::{Cursor, Read, Write};

use super::*;
use crate::layer::TileEdit;
use crate::raster::TILE_AREA;

const INK: Rgb = Rgb::new(34, 32, 52);
const RED: Rgb = Rgb::new(190, 50, 40);
const GOLD: Rgb = Rgb::new(245, 200, 110);

fn stroke(d: &mut Document, from: (i32, i32), to: (i32, i32), color: u8) {
    d.begin_edit().unwrap();
    d.draw_line(from, to, color).unwrap();
    d.end_edit().unwrap();
}

/// A document exercising every kind of state the format must carry:
/// several layers, a hidden one, a renamed and moved one, a deleted layer
/// with its own history (inside the layers chain), an undone add (an Insert
/// on the redo stack), palette adds/recolors/removals, and redo entries on a
/// layer chain.
fn messy_document() -> Document {
    let mut d = Document::new(150, 90, &[INK, RED]).unwrap(); // 3×2 tiles, partial edges
    let bottom = d.active_layer();
    stroke(&mut d, (0, 0), (149, 89), 1);
    stroke(&mut d, (0, 89), (149, 0), 2);

    let gold = d.add_color(GOLD).unwrap();
    d.set_color(2, Rgb::new(10, 200, 30)).unwrap();
    d.remove_color(1).unwrap(); // ink unlisted, but still used by pixels

    let middle = d.add_layer().unwrap();
    stroke(&mut d, (5, 5), (5, 80), gold);
    stroke(&mut d, (140, 5), (140, 80), 2);
    d.undo().unwrap(); // redo entry on the middle layer's chain

    let doomed = d.add_layer().unwrap();
    stroke(&mut d, (70, 0), (70, 89), gold);
    stroke(&mut d, (0, 45), (149, 45), 2);
    d.delete_layer(doomed).unwrap(); // whole layer + history now in the layers chain

    let ghost = d.add_layer().unwrap();
    d.undo().unwrap(); // the add, undone: an Insert on the layers redo stack
    assert!(d.layer(ghost).is_none());

    d.rename_layer(bottom, "sky".into()).unwrap();
    d.move_layer(middle, 0).unwrap();
    d.set_layer_visible(bottom, false).unwrap();
    d.select_layer(middle).unwrap();
    d
}

fn round_trip(d: &Document) -> Document {
    Document::from_bytes(&d.to_bytes().unwrap()).unwrap()
}

/// Everything observable must match.
fn assert_same(a: &Document, b: &Document) {
    assert_eq!((a.width(), a.height()), (b.width(), b.height()));
    assert_eq!(a.palette().slots(), b.palette().slots());
    let summary = |d: &Document| {
        d.layers()
            .iter()
            .map(|l| {
                (
                    l.id(),
                    l.name().to_string(),
                    l.visible(),
                    l.raster().to_pixels(),
                )
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(summary(a), summary(b));
    assert_eq!(a.active_layer(), b.active_layer());
    assert_eq!(a.active_chain(), b.active_chain());
    assert_eq!(a.composite_rgba(), b.composite_rgba());
    for chain in [Chain::Palette, Chain::Layers] {
        assert_eq!(a.history_lens(chain), b.history_lens(chain));
    }
    for layer in a.layers() {
        let chain = Chain::Layer(layer.id());
        assert_eq!(a.history_lens(chain), b.history_lens(chain));
    }
}

#[test]
fn round_trip_preserves_everything() {
    let original = messy_document();
    let loaded = round_trip(&original);
    assert_same(&original, &loaded);
    assert_eq!(loaded.next_layer_id, original.next_layer_id);
}

/// The strongest check: history must *behave* identically after loading.
/// Walk every chain all the way back with undo, then forward with redo,
/// comparing both documents after every single step.
#[test]
fn loaded_history_replays_identically() {
    let mut a = messy_document();
    let mut b = round_trip(&a);
    let mut chains = vec![Chain::Palette, Chain::Layers];
    chains.extend(a.layers().iter().map(|l| Chain::Layer(l.id())));
    for chain in chains {
        // Tests are inside the crate, so they can set the private field
        // directly instead of performing an action to switch chains. (By the
        // time the per-layer chains run, the layers chain has been walked back
        // and forth, so the same layers exist again.)
        a.active_chain = chain;
        b.active_chain = chain;
        while a.undo().unwrap() {
            assert!(b.undo().unwrap());
            assert_same(&a, &b);
        }
        assert!(!b.undo().unwrap());
        while a.redo().unwrap() {
            assert!(b.redo().unwrap());
            assert_same(&a, &b);
        }
        assert!(!b.redo().unwrap());
    }
}

#[test]
fn saving_is_deterministic_and_stable() {
    let d = messy_document();
    let first = d.to_bytes().unwrap();
    assert_eq!(first, d.to_bytes().unwrap()); // same document → same bytes
    // Load and save again: byte-for-byte the same file.
    assert_eq!(first, round_trip(&d).to_bytes().unwrap());
}

#[test]
fn cannot_save_mid_stroke() {
    let mut d = messy_document();
    d.begin_edit().unwrap();
    assert_eq!(d.to_bytes(), Err(Error::EditInProgress));
}

#[test]
fn loaded_document_can_keep_working() {
    let mut d = round_trip(&messy_document());
    // New layers must not reuse ids, including those of deleted layers.
    let ids_before: Vec<_> = d.layers().iter().map(|l| l.id().0).collect();
    let new = d.add_layer().unwrap();
    assert!(new.0 >= messy_document().next_layer_id);
    assert!(!ids_before.contains(&new.0));
    stroke(&mut d, (1, 1), (20, 20), 2);
    assert!(d.undo().unwrap());
}

#[test]
fn layer_pngs_open_in_ordinary_decoders() {
    let mut d = Document::new(8, 4, &[INK, RED]).unwrap();
    stroke(&mut d, (0, 0), (0, 0), 2);
    let bytes = d.to_bytes().unwrap();
    let png_bytes = entry(&bytes, "layers/1.png");
    // Decode the way any image viewer would: expand the palette to colors.
    let mut decoder = png::Decoder::new(Cursor::new(&png_bytes[..]));
    decoder.set_transformations(png::Transformations::EXPAND);
    let mut reader = decoder.read_info().unwrap();
    let mut buf = vec![0; reader.output_buffer_size().unwrap()];
    reader.next_frame(&mut buf).unwrap();
    assert_eq!(&buf[0..4], &[190, 50, 40, 255]); // red, opaque
    assert_eq!(buf[7], 0); // the next pixel: transparent (alpha 0)
}

// ----- rejecting bad files ----------------------------------------------------

/// Read one entry out of a .minxel archive.
fn entry(bytes: &[u8], name: &str) -> Vec<u8> {
    let mut zip = ZipArchive::new(Cursor::new(bytes)).unwrap();
    let mut out = Vec::new();
    zip.by_name(name).unwrap().read_to_end(&mut out).unwrap();
    out
}

/// Rebuild an archive, letting `change` replace (or drop, with `None`) entries.
fn repack(bytes: &[u8], change: impl Fn(&str, Vec<u8>) -> Option<Vec<u8>>) -> Vec<u8> {
    let mut input = ZipArchive::new(Cursor::new(bytes)).unwrap();
    let mut out = ZipWriter::new(Cursor::new(Vec::new()));
    for i in 0..input.len() {
        let mut file = input.by_index(i).unwrap();
        let name = file.name().unwrap().to_string();
        let mut data = Vec::new();
        file.read_to_end(&mut data).unwrap();
        if let Some(data) = change(&name, data) {
            out.start_file(name, SimpleFileOptions::default()).unwrap();
            out.write_all(&data).unwrap();
        }
    }
    out.finish().unwrap().into_inner()
}

/// Replace a manifest field via JSON.
fn with_manifest(bytes: &[u8], edit: impl Fn(&mut serde_json::Value)) -> Vec<u8> {
    repack(bytes, |name, data| {
        if name != "manifest.json" {
            return Some(data);
        }
        let mut json: serde_json::Value = serde_json::from_slice(&data).unwrap();
        edit(&mut json);
        Some(serde_json::to_vec(&json).unwrap())
    })
}

fn load_error(bytes: &[u8]) -> String {
    match Document::from_bytes(bytes) {
        Err(Error::InvalidFile(why)) => why,
        other => panic!("expected InvalidFile, got {other:?}"),
    }
}

#[test]
fn rejects_non_minxel_input() {
    assert!(load_error(b"").contains("not a .minxel file"));
    assert!(load_error(b"definitely not a zip").contains("not a .minxel file"));
    let good = messy_document().to_bytes().unwrap();
    let no_history = repack(&good, |name, data| (name != "history.bin").then_some(data));
    assert!(load_error(&no_history).contains("missing history.bin"));
}

#[test]
fn truncated_files_fail_cleanly() {
    let bytes = messy_document().to_bytes().unwrap();
    // Every prefix must be refused with an error, never a panic.
    let step = (bytes.len() / 300).max(1);
    for len in (0..bytes.len()).step_by(step) {
        assert!(Document::from_bytes(&bytes[..len]).is_err(), "prefix {len}");
    }
}

#[test]
fn corrupted_history_fails_cleanly() {
    let good = messy_document().to_bytes().unwrap();
    let history = entry(&good, "history.bin");
    // Flip bytes throughout history.bin (re-zipped, so the zip checksum is
    // valid and the history decoder itself has to cope). Any outcome is
    // fine except a panic, which would fail the test.
    let step = (history.len() / 400).max(1);
    for i in (0..history.len()).step_by(step) {
        let bad = repack(&good, |name, mut data| {
            if name == "history.bin" {
                data[i] ^= 0xa5;
            }
            Some(data)
        });
        let _ = Document::from_bytes(&bad);
    }
    // And cut short, by one byte.
    let short = repack(&good, |name, mut data| {
        if name == "history.bin" {
            data.pop();
        }
        Some(data)
    });
    assert!(Document::from_bytes(&short).is_err());
}

#[test]
fn rejects_newer_format_versions() {
    let good = messy_document().to_bytes().unwrap();
    let newer = with_manifest(&good, |m| m["version"] = (FORMAT_VERSION + 1).into());
    assert!(load_error(&newer).contains("newer minxel"));
}

#[test]
fn rejects_inconsistent_manifests() {
    let good = messy_document().to_bytes().unwrap();
    // A test case: the error text expected, and how to break the manifest.
    type Case = (&'static str, Box<dyn Fn(&mut serde_json::Value)>);
    let cases: Vec<Case> = vec![
        ("active layer", Box::new(|m| m["activeLayer"] = 999.into())),
        ("canvas size", Box::new(|m| m["width"] = 0.into())),
        (
            "color",
            Box::new(|m| m["palette"][0]["color"] = "red".into()),
        ),
        ("nextLayerId", Box::new(|m| m["nextLayerId"] = 1.into())),
        ("missing", Box::new(|m| m["layers"][0]["id"] = 77.into())), // its PNG is absent
    ];
    for (expected, edit) in cases {
        let bad = with_manifest(&good, edit);
        let why = load_error(&bad);
        assert!(why.contains(expected), "{expected:?} not in {why:?}");
    }
}

#[test]
fn rejects_impossible_layer_history() {
    // A layers-chain entry pointing past the end of the layer list would make
    // undo panic. Loading must catch it.
    let mut d = messy_document();
    d.layers_history = History::from_stacks(vec![LayerOp::Remove { index: 99 }], vec![]);
    let why = load_error(&d.to_bytes().unwrap());
    assert!(why.contains("layers undo history"), "{why}");
}

#[test]
fn rejects_pixels_outside_the_palette() {
    // A history tile using palette index 200, in a 2-color palette.
    let mut d = Document::new(64, 64, &[INK, RED]).unwrap();
    let layer = d.layers.remove(0);
    let bad_tile = Some(Box::new([200u8; TILE_AREA]));
    let history = History::from_stacks(
        vec![TileEdit {
            tiles: vec![(0, bad_tile)],
        }],
        vec![],
    );
    d.layers.push(Layer::restore(
        layer.id(),
        "x".into(),
        true,
        Raster::new(64, 64),
        history,
    ));
    let why = load_error(&d.to_bytes().unwrap());
    assert!(why.contains("missing palette slot"), "{why}");
}
