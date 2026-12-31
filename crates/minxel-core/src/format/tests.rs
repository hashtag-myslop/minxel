//! Tests for the `.minxel` format. They live in their own file because there
//! are many; `#[cfg(test)] mod tests;` in mod.rs includes it.

use std::io::{Cursor, Read, Write};

// The standard zip library (a dev-dependency), for inspecting and repacking
// files in tests.
use zip::write::SimpleFileOptions;
use zip::{ZipArchive, ZipWriter};

use super::*;
use crate::document::Chain;
use crate::layer::TileEdit;
use crate::raster::TILE_AREA;
use crate::test_alloc::peak_during;

const MIB: usize = 1 << 20;

const INK: Rgb = Rgb::new(34, 32, 52);
const RED: Rgb = Rgb::new(190, 50, 40);
const GOLD: Rgb = Rgb::new(245, 200, 110);

fn stroke(d: &mut Document, from: (i32, i32), to: (i32, i32), color: u8) {
    d.begin_edit().unwrap();
    d.draw_line(from, to, color).unwrap();
    d.end_edit().unwrap();
}

/// A document exercising every kind of state the format must carry:
/// several layers, a hidden one, a renamed and moved one, locked ones (an
/// alpha lock, and a full lock on the deleted one), a deleted layer
/// with its own history (inside the layers chain), an undone add (an Insert
/// on the redo stack), palette adds/recolors/removals (one replaced by
/// another color), redo entries on a
/// layer chain, a folded layer group, and a deleted group with its layer.
fn messy_document() -> Document {
    let mut d = Document::new(150, 90, &[INK, RED]).unwrap(); // 3×2 tiles, partial edges
    let bottom = d.active_layer();
    stroke(&mut d, (0, 0), (149, 89), 1);
    stroke(&mut d, (0, 89), (149, 0), 2);

    let gold = d.add_color(GOLD).unwrap();
    d.set_color(2, Rgb::new(10, 200, 30)).unwrap();
    d.remove_color(1).unwrap(); // ink unlisted, but still used by pixels
    let spare = d.add_color(Rgb::new(0, 90, 160)).unwrap();
    stroke(&mut d, (0, 10), (149, 10), spare);
    d.remove_color_replacing(spare, gold).unwrap(); // its pixels now show gold

    let middle = d.add_layer().unwrap();
    stroke(&mut d, (5, 5), (5, 80), gold);
    stroke(&mut d, (140, 5), (140, 80), 2);
    d.undo(Chain::Layer(middle)).unwrap(); // a redo entry on its chain

    let doomed = d.add_layer().unwrap();
    stroke(&mut d, (70, 0), (70, 89), gold);
    stroke(&mut d, (0, 45), (149, 45), 2);
    d.set_layer_lock(doomed, Lock::Full).unwrap();
    d.delete_layer(doomed).unwrap(); // whole layer + history now in the layers chain

    let ghost = d.add_layer().unwrap();
    d.undo(Chain::Layers).unwrap(); // the add, undone: an Insert on the redo stack
    assert!(d.layer(ghost).is_none());

    d.rename_layer(bottom, "sky".into()).unwrap();
    d.move_layer(middle, 0, None).unwrap();
    let group = d.group_layer(middle).unwrap();
    d.set_group_folded(group, true).unwrap();
    d.select_layer(bottom).unwrap();
    let boxed = d.add_layer().unwrap();
    stroke(&mut d, (20, 20), (30, 30), 2);
    let gone = d.group_layer(boxed).unwrap();
    d.delete_layer(gone).unwrap(); // the group and its layer, in history
    d.set_layer_visible(bottom, false).unwrap();
    d.set_layer_lock(bottom, Lock::Alpha).unwrap();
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
                    l.lock(),
                    l.reference(),
                    l.role(),
                    (l.is_group(), l.parent(), l.folded()),
                    l.raster().to_pixels(),
                )
            })
            .collect::<Vec<_>>()
    };
    assert_eq!(summary(a), summary(b));
    assert_eq!(a.active_layer(), b.active_layer());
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
    // Hidden and locked layers can't be undone or redone: show and unlock
    // every layer on both (both round-trip: round_trip_preserves_everything)
    // to replay all.
    let ids: Vec<_> = a.layers().iter().map(|l| l.id()).collect();
    for id in ids {
        for d in [&mut a, &mut b] {
            d.set_layer_visible(id, true).unwrap();
            d.set_layer_lock(id, Lock::None).unwrap();
        }
    }
    let mut chains = vec![Chain::Palette, Chain::Layers];
    chains.extend(a.layers().iter().map(|l| Chain::Layer(l.id())));
    for chain in chains {
        // (By the time the per-layer chains run, the layers chain has been
        // walked back and forth, so the same layers exist again.)
        while a.undo(chain).unwrap() {
            assert!(b.undo(chain).unwrap());
            assert_same(&a, &b);
        }
        assert!(!b.undo(chain).unwrap());
        while a.redo(chain).unwrap() {
            assert!(b.redo(chain).unwrap());
            assert_same(&a, &b);
        }
        assert!(!b.redo(chain).unwrap());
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
    assert!(d.undo(Chain::Layer(new)).unwrap());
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

#[test]
fn layer_pngs_show_replaced_colors_as_minxel_does() {
    let mut d = Document::new(8, 4, &[INK, RED, GOLD]).unwrap();
    stroke(&mut d, (0, 0), (0, 0), 2);
    stroke(&mut d, (1, 0), (1, 0), 3);
    d.remove_color_replacing(2, 1).unwrap(); // red → ink
    d.remove_color_replacing(3, TRANSPARENT).unwrap(); // gold → nothing
    let png_bytes = entry(&d.to_bytes().unwrap(), "layers/1.png");
    let mut decoder = png::Decoder::new(Cursor::new(&png_bytes[..]));
    decoder.set_transformations(png::Transformations::EXPAND);
    let mut reader = decoder.read_info().unwrap();
    let mut buf = vec![0; reader.output_buffer_size().unwrap()];
    reader.next_frame(&mut buf).unwrap();
    assert_eq!(&buf[0..4], &[34, 32, 52, 255]); // shows ink
    assert_eq!(buf[7], 0); // gold's pixel: transparent
    // minxel itself still knows what the pixels really hold.
    let loaded = round_trip(&d);
    assert_eq!(loaded.layers()[0].raster().get(0, 0), 2);
    assert_eq!(loaded.color_at(0, 0), 1);
}

#[test]
fn impossible_replacements_in_history_are_refused() {
    // A palette chain of one entry: undoing an add, i.e. "slot 3 is an
    // unlisted gold". Bytes: [undo count 1][changes 1][3 r g b listed=0]
    // [replaced? 0][redo 0]…
    let mut d = Document::new(8, 4, &[INK, RED]).unwrap();
    d.add_color(GOLD).unwrap();
    let good = d.to_bytes().unwrap();
    // Turn the "not replaced" flag on, followed by the replacing slot.
    let with_target = |target: u8, listed: u8| {
        repack(&good, move |name, mut data| {
            if name == "history.bin" {
                assert_eq!(
                    (data[0], data[1], data[2], data[6], data[7]),
                    (1, 1, 3, 0, 0)
                );
                data[6] = listed;
                data[7] = 1;
                data.insert(8, target);
            }
            Some(data)
        })
    };
    assert!(
        Document::from_bytes(&with_target(1, 0)).is_ok(),
        "a valid one loads"
    );
    assert!(load_error(&with_target(3, 0)).contains("replaced by itself"));
    assert!(load_error(&with_target(1, 1)).contains("in the palette but also replaced"));
    assert!(load_error(&with_target(9, 0)).contains("missing slot 9"));
}

#[test]
fn a_palette_swap_saves_as_one_entry() {
    let mut d = Document::new(8, 4, &[INK, RED]).unwrap();
    d.begin_edit().unwrap();
    d.set_pixel(0, 0, 2).unwrap();
    d.end_edit().unwrap();
    // (RED → GOLD, INK → INK: GOLD takes RED's slot in place; INK, after
    // it, can't stay in slot 1, so takes a new one and slot 1 is replaced.)
    d.swap_palette(&[GOLD, INK], &[(1, Some(1)), (2, Some(0))])
        .unwrap();
    let loaded = round_trip(&d);
    assert_same(&d, &loaded);
    // Its one undo step survives the trip.
    let mut loaded = loaded;
    loaded.undo(Chain::Palette).unwrap();
    assert_eq!(loaded.palette().listed().count(), 2);
    assert_eq!(loaded.color_at(0, 0), 2);
    assert_eq!(loaded.palette().color(2), Some(RED));

    // An entry of no changes, or one slot twice: refused.
    let mut e = Document::new(8, 4, &[INK, RED]).unwrap();
    e.set_color(2, GOLD).unwrap();
    let good = e.to_bytes().unwrap();
    let with_count = |count: u8| {
        repack(&good, move |name, mut data| {
            if name == "history.bin" {
                assert_eq!((data[0], data[1]), (1, 1), "layout as expected");
                data[1] = count;
                if count == 2 {
                    // The same change again.
                    let change: Vec<u8> = data[2..8].to_vec();
                    data.splice(8..8, change);
                }
            }
            Some(data)
        })
    };
    assert!(load_error(&with_count(0)).contains("palette entry"));
    assert!(load_error(&with_count(2)).contains("palette entry"));
}

#[test]
fn version_1_files_still_load() {
    // Version 1 palette entries end after `listed`; version 2 adds a
    // replacement flag, and 7 a count of changes first. Make a file whose
    // palette chain is a single entry, then strip the count and the flag
    // to get the v1 layout:
    // [undo count 1][changes 1][index r g b listed][flag 0][redo count 0]...
    let mut d = Document::new(8, 4, &[INK, RED]).unwrap();
    d.set_color(2, GOLD).unwrap();
    let v2 = d.to_bytes().unwrap();
    let v1 = repack(&v2, |name, mut data| {
        if name == "history.bin" {
            assert_eq!((data[0], data[1], data[7]), (1, 1, 0), "layout as expected");
            data.remove(7);
            data.remove(1);
        }
        Some(data)
    });
    let v1 = with_manifest(&v1, |m| m["version"] = 1.into());
    let loaded = Document::from_bytes(&v1).unwrap();
    assert_same(&d, &loaded);
}

/// A file whose only history is one deleted layer, named `zz`, fully
/// locked and a reference layer; and where its lock byte sits in
/// `history.bin` (the blob: id, name length, name, visible, lock, flags,
/// group: 0 for none).
fn deleted_locked_layer() -> (Vec<u8>, usize) {
    let mut d = Document::new(8, 4, &[INK]).unwrap();
    let doomed = d.add_layer().unwrap();
    d.rename_layer(doomed, "zz".into()).unwrap();
    d.set_layer_lock(doomed, Lock::Full).unwrap();
    d.set_layer_reference(doomed, true).unwrap();
    d.delete_layer(doomed).unwrap();
    let bytes = d.to_bytes().unwrap();
    // (`repack` takes a plain `Fn`, so the closure records through a `Cell`.)
    let at = std::cell::Cell::new(None);
    repack(&bytes, |name, data| {
        if name == "history.bin" {
            let name_at = data.windows(3).position(|w| w == [2, b'z', b'z']).unwrap();
            assert_eq!(
                data[name_at + 4..name_at + 7],
                [2, 1, 0],
                "layout as expected"
            );
            at.set(Some(name_at + 4));
        }
        Some(data)
    });
    (bytes, at.get().unwrap())
}

#[test]
fn the_old_active_chain_is_written_for_older_readers_and_ignored() {
    // Undo names its chain now (2026-12-28), so there's no active chain;
    // `activeChain` is still written, as the active layer's, for version 3
    // readers from before that, which require it.
    let d = messy_document();
    let bytes = d.to_bytes().unwrap();
    let active = d.active_layer().0;
    with_manifest(&bytes, |m| {
        assert_eq!(
            m["activeChain"],
            serde_json::json!({"kind": "layer", "layer": active})
        );
    });
    // Whatever an older file says there, or nothing at all, loads the same.
    let olds = [
        serde_json::json!({"kind": "palette"}),
        serde_json::json!({"kind": "layers"}),
        serde_json::json!({"kind": "layer", "layer": 999}),
        // Not even something malformed stops it: the field isn't read.
        serde_json::json!("junk"),
        serde_json::json!({"kind": 3, "layer": -1}),
    ];
    for old in olds {
        let file = with_manifest(&bytes, |m| m["activeChain"] = old.clone());
        assert_same(&d, &Document::from_bytes(&file).unwrap());
    }
    let none = with_manifest(&bytes, |m| {
        m.as_object_mut().unwrap().remove("activeChain");
    });
    assert_same(&d, &Document::from_bytes(&none).unwrap());
}

#[test]
fn live_layers_keep_their_lock() {
    // The messy document's live lock is an alpha one (a full lock there
    // would stop other tests drawing on it): each kind, in the manifest.
    for lock in [Lock::Alpha, Lock::Full] {
        let mut d = Document::new(20, 20, &[INK]).unwrap();
        let id = d.active_layer();
        d.set_layer_lock(id, lock).unwrap();
        assert_eq!(round_trip(&d).layer(id).unwrap().lock(), lock);
    }
}

#[test]
fn deleted_layers_keep_their_lock() {
    let (bytes, _) = deleted_locked_layer();
    let mut d = Document::from_bytes(&bytes).unwrap();
    d.undo(Chain::Layers).unwrap(); // the delete
    d.undo(Chain::Layers).unwrap(); // the rename
    assert_eq!(d.layers()[1].lock(), Lock::Full);
}

#[test]
fn version_2_files_load_unlocked() {
    // Version 2 layer blobs have no lock byte (nor flags, from version 5,
    // nor a group, from version 6), and manifests no `lock`.
    let (v6, at) = deleted_locked_layer();
    let v2 = repack(&v6, |name, mut data| {
        if name == "history.bin" {
            data.drain(at..at + 3);
        }
        Some(data)
    });
    let v2 = with_manifest(&v2, |m| m["version"] = 2.into());
    let mut d = Document::from_bytes(&v2).unwrap();
    d.undo(Chain::Layers).unwrap();
    assert_eq!(d.layers()[1].lock(), Lock::None);
}

#[test]
fn reference_layers_are_saved_live_and_deleted() {
    let mut d = Document::new(20, 20, &[INK]).unwrap();
    let id = d.active_layer();
    d.set_layer_reference(id, true).unwrap();
    assert!(round_trip(&d).layer(id).unwrap().reference());
    // A deleted one keeps its mark in history.
    let (bytes, _) = deleted_locked_layer();
    let mut d = Document::from_bytes(&bytes).unwrap();
    d.undo(Chain::Layers).unwrap(); // the delete
    assert!(d.layers()[1].reference());
}

#[test]
fn version_4_files_load_with_no_reference_layers() {
    // Version 4 blobs have a lock byte but no flags byte (nor group).
    let (v6, at) = deleted_locked_layer();
    let v4 = repack(&v6, |name, mut data| {
        if name == "history.bin" {
            data.drain(at + 1..at + 3);
        }
        Some(data)
    });
    let v4 = with_manifest(&v4, |m| m["version"] = 4.into());
    let mut d = Document::from_bytes(&v4).unwrap();
    d.undo(Chain::Layers).unwrap();
    assert_eq!(d.layers()[1].lock(), Lock::Full);
    assert!(!d.layers()[1].reference());
}

#[test]
fn rejects_unknown_layer_flags() {
    let (bytes, at) = deleted_locked_layer();
    let bad = repack(&bytes, |name, mut data| {
        if name == "history.bin" {
            data[at + 1] = 1 << 5; // (bits 0-4 are the mark, role and group's)
        }
        Some(data)
    });
    assert!(load_error(&bad).contains("unknown layer flags"));
    // A group's bits are unknown before version 6.
    let (v6, at) = deleted_locked_layer();
    let v5 = repack(&v6, |name, mut data| {
        if name == "history.bin" {
            data[at + 1] = 1 << 3;
            data.remove(at + 2);
        }
        Some(data)
    });
    let v5 = with_manifest(&v5, |m| m["version"] = 5.into());
    assert!(load_error(&v5).contains("unknown layer flags"));
}

/// Two layers, the top one in a group: bottom, top, group.
fn grouped_file() -> Vec<u8> {
    let mut d = Document::new(8, 4, &[INK]).unwrap();
    let top = d.add_layer().unwrap();
    d.group_layer(top).unwrap();
    d.to_bytes().unwrap()
}

#[test]
fn groups_load_only_as_the_rules_allow() {
    let good = grouped_file();
    Document::from_bytes(&good).unwrap();
    // A layer apart from its group; a group in a group; a missing group.
    let apart = with_manifest(&good, |m| {
        let group = m["layers"][2]["id"].clone();
        m["layers"][0]["parent"] = group;
    });
    assert!(load_error(&apart).contains("a layer apart from its group"));
    let nested = with_manifest(&good, |m| {
        let group = m["layers"][2]["id"].clone();
        m["layers"][1]["group"] = true.into();
        m["layers"][1]["parent"] = group;
    });
    assert!(load_error(&nested).contains("group marks"));
    let missing = with_manifest(&good, |m| m["layers"][1]["parent"] = 99.into());
    assert!(load_error(&missing).contains("a layer apart from its group"));
    // A group marked as lineart, or a layer folded.
    let marked = with_manifest(&good, |m| m["layers"][2]["reference"] = true.into());
    assert!(load_error(&marked).contains("group marks"));
    let folded = with_manifest(&good, |m| m["layers"][0]["folded"] = true.into());
    assert!(load_error(&folded).contains("group marks"));
    // A group with pixels: the bottom layer's picture under the group's id.
    let painted = {
        let mut d = Document::new(8, 4, &[INK]).unwrap();
        d.begin_edit().unwrap();
        d.set_pixel(1, 1, 1).unwrap();
        d.end_edit().unwrap();
        let top = d.add_layer().unwrap();
        let g = d.group_layer(top).unwrap();
        let bytes = d.to_bytes().unwrap();
        let bottom = d.layers()[0].id();
        // (`repack` takes a plain `Fn`: it records through a `RefCell`.)
        let png = std::cell::RefCell::new(None);
        repack(&bytes, |name, data| {
            if name == format!("layers/{}.png", bottom.0) {
                *png.borrow_mut() = Some(data.clone());
            }
            Some(data)
        });
        let png = png.into_inner().unwrap();
        repack(&bytes, |name, data| {
            Some(if name == format!("layers/{}.png", g.0) {
                png.clone()
            } else {
                data
            })
        })
    };
    assert!(load_error(&painted).contains("a group has pixels or history"));
}

#[test]
fn a_colorize_session_is_saved_and_undoes_after_loading() {
    let mut d = Document::new(40, 30, &[INK, RED, GOLD]).unwrap();
    let lines = d.active_layer();
    stroke(&mut d, (20, 0), (20, 29), 1);
    d.set_layer_reference(lines, true).unwrap();
    d.start_colorize().unwrap();
    stroke(&mut d, (5, 5), (8, 5), 2); // a hint (on the hints layer)
    d.colorize_preview(crate::ColorizeOptions::default())
        .unwrap();
    let mut loaded = round_trip(&d);
    assert_same(&d, &loaded);
    assert!(loaded.colorize_on());
    // Applied after loading, then undone: the session's back, roles and all.
    loaded
        .apply_colorize(crate::ColorizeOptions::default())
        .unwrap();
    let mut again = round_trip(&loaded);
    assert!(!again.colorize_on());
    assert!(again.undo(Chain::Layers).unwrap());
    assert!(again.colorize_on());
    assert_eq!(again.layers().len(), 4);
}

#[test]
fn a_history_that_would_break_a_colorize_session_is_refused() {
    // A deleted layer, made a lone hints layer in history: undoing the
    // delete would bring back a session of one. (Flags byte: bit 0 the
    // reference mark, bits 1-2 the role; 1 is hints.)
    let (bytes, at) = deleted_locked_layer();
    let bad = repack(&bytes, |name, mut data| {
        if name == "history.bin" {
            data[at + 1] = 1 | 1 << 1;
        }
        Some(data)
    });
    let why = load_error(&bad);
    assert!(why.contains("undo history: colorize layers"), "{why}");
}

#[test]
fn a_broken_colorize_session_is_refused() {
    let mut d = Document::new(40, 30, &[INK]).unwrap();
    let lines = d.active_layer();
    stroke(&mut d, (20, 0), (20, 29), 1);
    d.set_layer_reference(lines, true).unwrap();
    d.start_colorize().unwrap();
    let bytes = d.to_bytes().unwrap();
    // Order is preview, lines, blockers, hints: one role missing...
    let bad = with_manifest(&bytes, |m| m["layers"][2]["role"] = serde_json::Value::Null);
    assert!(
        load_error(&bad).contains("colorize layers"),
        "{}",
        load_error(&bad)
    );
    // ...or one twice.
    let bad = with_manifest(&bytes, |m| m["layers"][2]["role"] = "hints".into());
    assert!(load_error(&bad).contains("colorize layers"));
}

#[test]
fn rejects_unknown_locks() {
    let (bytes, at) = deleted_locked_layer();
    let bad = repack(&bytes, |name, mut data| {
        if name == "history.bin" {
            data[at] = 3;
        }
        Some(data)
    });
    assert!(load_error(&bad).contains("invalid layer lock"));
    let bad = with_manifest(&bytes, |m| m["layers"][0]["lock"] = "half".into());
    assert!(load_error(&bad).contains("manifest"));
}

#[test]
fn saving_without_history_keeps_the_picture_and_drops_the_past() {
    let original = messy_document();
    let flat = Document::from_bytes(&original.to_bytes_without_history().unwrap()).unwrap();
    // Same picture, palette and layers...
    assert_eq!(flat.composite_rgba(), original.composite_rgba());
    assert_eq!(flat.palette().slots(), original.palette().slots());
    let layers = |d: &Document| {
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
    assert_eq!(layers(&flat), layers(&original));
    // ...and no history anywhere.
    for chain in [Chain::Palette, Chain::Layers] {
        assert_eq!(flat.history_lens(chain), Some((0, 0)));
    }
    for layer in flat.layers() {
        assert_eq!(flat.history_lens(Chain::Layer(layer.id())), Some((0, 0)));
    }
    // Smaller, and a working document: it can be drawn on and saved again.
    assert!(
        original.to_bytes_without_history().unwrap().len() < original.to_bytes().unwrap().len()
    );
    let mut again = flat;
    stroke(&mut again, (1, 1), (9, 1), 2);
    let drawn = Chain::Layer(again.active_layer());
    assert_eq!(again.available_steps(drawn), (1, 0));
    round_trip(&again);
}

/// Decode a PNG as an indexed image: (width, height, palette RGB, tRNS, indices).
fn decode_indexed(bytes: &[u8]) -> (u32, u32, Vec<u8>, Vec<u8>, Vec<u8>) {
    let mut reader = png::Decoder::new(Cursor::new(bytes)).read_info().unwrap();
    let mut buf = vec![0; reader.output_buffer_size().unwrap()];
    let frame = reader.next_frame(&mut buf).unwrap();
    assert_eq!(frame.color_type, png::ColorType::Indexed);
    assert_eq!(frame.bit_depth, png::BitDepth::Eight);
    let info = reader.info();
    let plte = info.palette.as_ref().unwrap().to_vec();
    let trns = info.trns.as_ref().unwrap().to_vec();
    buf.truncate(frame.buffer_size());
    (frame.width, frame.height, plte, trns, buf)
}

#[test]
fn png_export_is_the_visible_picture_as_an_indexed_image() {
    let mut d = Document::new(6, 4, &[INK, RED]).unwrap();
    let bottom = d.active_layer();
    stroke(&mut d, (0, 0), (5, 0), 1); // ink along the top row
    let top = d.add_layer().unwrap();
    stroke(&mut d, (2, 0), (3, 0), 2); // red over part of it
    let hidden = d.add_layer().unwrap();
    stroke(&mut d, (0, 3), (5, 3), 1); // ink along the bottom, hidden
    d.set_layer_visible(hidden, false).unwrap();
    let _ = (bottom, top);

    let (w, h, plte, trns, pixels) = decode_indexed(&d.export_png(1).unwrap());
    assert_eq!((w, h), (6, 4));
    assert_eq!(&plte[3..9], &[34, 32, 52, 190, 50, 40]); // slots 1 and 2: ink, red
    assert_eq!(trns, vec![0]); // index 0 transparent, the rest opaque
    assert_eq!(&pixels[0..6], &[1, 1, 2, 2, 1, 1]); // the top layer wins
    assert_eq!(&pixels[18..24], &[0; 6]); // the hidden layer doesn't show

    // Scaled: every pixel a 3×3 block.
    let (w, h, _, _, big) = decode_indexed(&d.export_png(3).unwrap());
    assert_eq!((w, h), (18, 12));
    for y in 0..12 {
        for x in 0..18 {
            assert_eq!(big[y * 18 + x], pixels[(y / 3) * 6 + x / 3], "({x}, {y})");
        }
    }
}

#[test]
fn png_export_matches_the_screen_composite_across_tiles() {
    // The messy document with every layer shown (its bottom layer, holding
    // the diagonals and an unlisted color, is hidden by default), plus a
    // stroke on the middle layer crossing both diagonals, so layers overlap.
    // The diagonals cross every tile, including the clipped right and
    // bottom edge tiles. Then one layer is hidden again, to check hidden
    // layers stay out. Each time: the PNG's pixels, looked up in its
    // palette, are exactly the RGBA composite.
    let mut d = messy_document();
    let ids: Vec<LayerId> = d.layers().iter().map(|l| l.id()).collect();
    for &id in &ids {
        d.set_layer_visible(id, true).unwrap();
    }
    stroke(&mut d, (0, 40), (149, 40), 3); // gold, on the active (middle) layer
    check_png_matches_composite(&d);
    d.set_layer_visible(ids[0], false).unwrap();
    check_png_matches_composite(&d);
}

fn check_png_matches_composite(d: &Document) {
    let (w, h, plte, _, indices) = decode_indexed(&d.export_png(1).unwrap());
    assert_eq!((w, h), (d.width(), d.height()));
    let rgba = d.composite_rgba();
    for (i, &index) in indices.iter().enumerate() {
        let expected = &rgba[i * 4..i * 4 + 4];
        if index == 0 {
            assert_eq!(expected[3], 0, "pixel {i} should be transparent");
        } else {
            let p = index as usize * 3;
            assert_eq!(&plte[p..p + 3], &expected[..3], "pixel {i}");
            assert_eq!(expected[3], 255, "pixel {i} should be opaque");
        }
    }
}

#[test]
fn png_export_refuses_absurd_sizes_and_open_edits() {
    let mut d = Document::new(4096, 4096, &[INK]).unwrap();
    assert_eq!(d.export_png(0), Err(Error::InvalidExportScale { scale: 0 }));
    assert_eq!(
        d.export_png(65),
        Err(Error::InvalidExportScale { scale: 65 })
    );
    assert_eq!(d.export_png(3), Err(Error::InvalidExportScale { scale: 3 })); // 12288² px
    assert!(d.export_png(2).is_ok()); // 8192² px: the limit
    d.begin_edit().unwrap();
    assert_eq!(d.export_png(1), Err(Error::EditInProgress));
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
        // A valid-looking id whose PNG is absent.
        (
            "missing",
            Box::new(|m| {
                m["layers"][2]["id"] = 77.into();
                m["nextLayerId"] = 100.into();
            }),
        ),
        ("positive", Box::new(|m| m["layers"][1]["id"] = 0.into())),
        (
            "duplicate layer id",
            Box::new(|m| m["layers"][1]["id"] = m["layers"][0]["id"].clone()),
        ),
        (
            "invalid color",
            Box::new(|m| m["palette"][0]["color"] = "#+fffff".into()),
        ),
        (
            "missing slot",
            Box::new(|m| m["palette"][0]["replacedBy"] = 200.into()),
        ),
        // Red (index 2) is listed: a listed color can't also be replaced.
        (
            "in the palette but also replaced",
            Box::new(|m| m["palette"][1]["replacedBy"] = 1.into()),
        ),
        // The removed blue (index 4) pointing at itself.
        (
            "replaced by itself",
            Box::new(|m| m["palette"][3]["replacedBy"] = 4.into()),
        ),
        (
            "longer than 256 bytes",
            Box::new(|m| m["layers"][0]["name"] = "x".repeat(257).into()),
        ),
    ];
    for (expected, edit) in cases {
        let bad = with_manifest(&good, edit);
        let why = load_error(&bad);
        assert!(why.contains(expected), "{expected:?} not in {why:?}");
    }
}

#[test]
fn a_split_layer_saves_as_one_step() {
    // Splitting is a batch of layers-chain entries: it must load, undo in
    // one step (the original back, with its history), and redo.
    let mut d = Document::new(150, 90, &[INK, RED]).unwrap();
    stroke(&mut d, (0, 0), (149, 89), 1);
    stroke(&mut d, (0, 89), (149, 0), 2);
    let source = d.active_layer();
    let pieces = d.split_layer_by_color(source).unwrap();
    let mut loaded = round_trip(&d);
    assert_same(&d, &loaded);
    assert!(loaded.undo(Chain::Layers).unwrap());
    assert_eq!(loaded.layers().len(), 1);
    assert_eq!(loaded.active_layer(), source);
    assert!(loaded.undo(Chain::Layer(source)).unwrap());
    // And the undone split (now on the redo stack) saves too.
    let mut again = round_trip(&loaded);
    assert!(again.redo(Chain::Layer(source)).unwrap());
    assert!(again.redo(Chain::Layers).unwrap());
    assert_eq!(again.layers().len(), 2);
    assert_eq!(again.active_layer(), pieces[1]);
}

#[test]
fn nested_or_empty_layer_batches_are_refused() {
    let mut d = Document::new(16, 16, &[INK]).unwrap();
    let nested = LayerOp::Batch(vec![LayerOp::Batch(vec![LayerOp::Move { from: 0, to: 0 }])]);
    d.layers_history = History::from_stacks(vec![nested], vec![]);
    let why = load_error(&d.to_bytes().unwrap());
    assert!(why.contains("a layer batch inside a batch"), "{why}");
    d.layers_history = History::from_stacks(vec![LayerOp::Batch(vec![])], vec![]);
    let why = load_error(&d.to_bytes().unwrap());
    assert!(why.contains("empty layer batch"), "{why}");
}

#[test]
fn a_group_whose_steps_go_out_of_range_is_refused() {
    // Each entry of a batch is checked where it applies, as single ones are.
    let mut d = Document::new(16, 16, &[INK]).unwrap();
    let group = LayerOp::Batch(vec![
        LayerOp::Move { from: 0, to: 0 },
        LayerOp::Remove { index: 0 }, // would empty the list
    ]);
    d.layers_history = History::from_stacks(vec![group], vec![]);
    let why = load_error(&d.to_bytes().unwrap());
    assert!(why.contains("layers undo history"), "{why}");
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
fn manifest_problems_are_caught_before_decoding_pixels() {
    // One 8192² layer listed many times under the same id: must be refused
    // from the manifest alone, without decoding that layer even once. With a
    // budget too small for a single layer, any decoding would fail with
    // "too large" instead of "duplicate".
    let d = Document::new(8192, 8192, &[INK]).unwrap();
    let bad = with_manifest(&d.to_bytes().unwrap(), |m| {
        let layer = m["layers"][0].clone();
        m["layers"] = serde_json::Value::Array(vec![layer; 50]);
    });
    match Document::from_bytes_with_budget(&bad, 1 << 20) {
        Err(Error::InvalidFile(why)) => assert!(why.contains("duplicate"), "{why}"),
        other => panic!("{other:?}"),
    }
}

#[test]
fn oversized_documents_are_refused_not_crashed() {
    let bytes = messy_document().to_bytes().unwrap();
    // The same file opens with the default budget...
    assert!(Document::from_bytes(&bytes).is_ok());
    // ...but not with a tiny one: a clean error, no matter how it's exceeded.
    for budget in [0, 100, 10_000, 100_000] {
        let why = match Document::from_bytes_with_budget(&bytes, budget) {
            Err(Error::InvalidFile(why)) => why,
            other => panic!("budget {budget}: {other:?}"),
        };
        assert!(why.contains("too large to open safely"), "{why}");
    }
}

#[test]
fn forged_counts_dont_reserve_memory_up_front() {
    // A history claiming millions of layers-chain entries: the count is
    // plausible for the bytes that follow, but every entry is garbage. It
    // must fail fast without reserving room for all of them up front.
    let good = messy_document().to_bytes().unwrap();
    let forged = repack(&good, |name, data| {
        if name != "history.bin" {
            return Some(data);
        }
        let mut h = vec![0, 0]; // empty palette chain
        h.extend([0x80, 0xad, 0xe2, 0x04]); // varint 10,000,000: layers undo count
        h.extend(std::iter::repeat_n(0xff, 10_000_000)); // 0xff isn't a valid tag
        Some(h)
    });
    // Measured with the counting allocator: about the 10 MB history buffer,
    // nothing like the ~320 MB that reserving 10M entries up front would take.
    let (result, peak) = peak_during(|| Document::from_bytes(&forged));
    assert!(result.is_err());
    assert!(peak < 20 * MIB, "peak {} MiB", peak / MIB);
}

#[test]
fn thin_layers_cant_exceed_the_budget() {
    // A 1×8192 canvas: every painted pixel needs its own 4 KB tile, so pixel
    // count badly underestimates memory. 100 fully painted layers ≈ 50 MiB of
    // tiles. Under an 8 MiB budget: refused, without ever using much more.
    let mut d = Document::new(1, 8192, &[INK]).unwrap();
    for i in 0..100 {
        if i > 0 {
            d.add_layer().unwrap();
        }
        stroke(&mut d, (0, 0), (0, 8191), 1);
    }
    let bytes = d.to_bytes().unwrap();
    let (result, peak) = peak_during(|| Document::from_bytes_with_budget(&bytes, 8 * MIB));
    assert!(result.is_err());
    assert!(peak < 12 * MIB, "peak {} MiB", peak / MIB);
    // And with room, the same file opens, using roughly what it says.
    let (result, peak) = peak_during(|| Document::from_bytes_with_budget(&bytes, 128 * MIB));
    assert!(result.is_ok());
    assert!(peak < 128 * MIB, "peak {} MiB", peak / MIB);
}

#[test]
fn empty_layers_on_a_big_canvas_reopen() {
    // Eight empty 2048² layers cost almost nothing in memory. Charging every
    // pixel of every layer (2 × 4 MiB × 8 = 64 MiB) instead of painted tiles
    // and transient buffers would wrongly refuse this under a 32 MiB budget.
    let mut d = Document::new(2048, 2048, &[INK]).unwrap();
    for _ in 0..7 {
        d.add_layer().unwrap();
    }
    let bytes = d.to_bytes().unwrap();
    let (result, peak) = peak_during(|| Document::from_bytes_with_budget(&bytes, 32 * MIB));
    assert_eq!(result.unwrap().layers().len(), 8);
    // Decoding one layer at a time: one 4 MiB pixel buffer at once, not eight.
    assert!(peak < 16 * MIB, "peak {} MiB", peak / MIB);
}

#[test]
fn many_tiny_history_entries_stay_within_budget() {
    // 5 million empty tile edits: a few KB of file, ~120 MB of entries.
    let good = Document::new(8, 8, &[INK]).unwrap().to_bytes().unwrap();
    let crafted = repack(&good, |name, data| {
        if name != "history.bin" {
            return Some(data);
        }
        let mut h = vec![0, 0, 0, 0, 1]; // palette & layers chains empty; 1 layer
        h.extend([0xc0, 0x96, 0xb1, 0x02]); // varint 5,000,000: undo entries
        h.extend(std::iter::repeat_n(0, 5_000_000)); // each: an edit of 0 tiles
        h.push(0); // redo: empty
        Some(h)
    });
    let (result, peak) = peak_during(|| Document::from_bytes_with_budget(&crafted, 64 * MIB));
    assert!(result.is_err());
    // List growth is charged in full (old and new block during the copy), so
    // the peak stays near the budget: never the ~300 MB this used to reach.
    assert!(peak < 72 * MIB, "peak {} MiB", peak / MIB);
}

#[test]
fn oversized_manifests_are_refused_before_parsing() {
    let good = messy_document().to_bytes().unwrap();
    let huge = repack(&good, |name, data| {
        if name != "manifest.json" {
            return Some(data);
        }
        let mut padded = data;
        padded.extend(std::iter::repeat_n(b' ', 20 * MIB)); // JSON allows trailing spaces
        Some(padded)
    });
    let (result, peak) = peak_during(|| Document::from_bytes(&huge));
    assert!(load_error_of(result).contains("manifest.json is too large"));
    assert!(peak < 4 * MIB, "peak {} MiB", peak / MIB);
}

fn load_error_of(result: Result<Document, Error>) -> String {
    match result {
        Err(Error::InvalidFile(why)) => why,
        other => panic!("expected InvalidFile, got {other:?}"),
    }
}

#[test]
fn the_largest_possible_manifest_still_reopens() {
    // 1000 layers, each with a maximum-length name of characters JSON must
    // escape (6 bytes each): the biggest manifest the engine can produce. It
    // must fit under the manifest cap, so engine-made files always reopen.
    let mut d = Document::new(8, 8, &[INK]).unwrap();
    for _ in 1..crate::document::MAX_LAYERS {
        d.add_layer().unwrap();
    }
    let ids: Vec<_> = d.layers().iter().map(|l| l.id()).collect();
    for id in ids {
        d.rename_layer(id, "\u{1}".repeat(crate::document::MAX_NAME_BYTES))
            .unwrap();
    }
    let bytes = d.to_bytes().unwrap();
    assert!(entry(&bytes, "manifest.json").len() > MIB); // genuinely big
    assert_eq!(Document::from_bytes(&bytes).unwrap().layers().len(), 1000);
}

#[test]
fn parsing_a_crafted_manifest_stays_within_budget() {
    // ~150k palette slots written as compact JSON arrays: each ~9 bytes of
    // text becomes a ~32-byte struct when parsed.
    let good = Document::new(8, 8, &[INK]).unwrap().to_bytes().unwrap();
    let crafted = with_manifest(&good, |m| {
        m["palette"] = serde_json::Value::Array(vec![serde_json::json!(["", true]); 150_000]);
    });
    for budget in [4 * MIB, 32 * MIB] {
        let (result, peak) = peak_during(|| Document::from_bytes_with_budget(&crafted, budget));
        assert!(result.is_err()); // too large to parse, or too many colors once parsed
        assert!(
            peak <= budget,
            "budget {} MiB: peak {} MiB",
            budget / MIB,
            peak / MIB
        );
    }
}

#[test]
fn zips_with_thousands_of_entries_are_refused_before_indexing() {
    let good = messy_document().to_bytes().unwrap();
    let mut input = ZipArchive::new(Cursor::new(&good[..])).unwrap();
    let mut out = ZipWriter::new(Cursor::new(Vec::new()));
    for i in 0..input.len() {
        let mut file = input.by_index(i).unwrap();
        let name = file.name().unwrap().to_string();
        let mut data = Vec::new();
        file.read_to_end(&mut data).unwrap();
        out.start_file(name, SimpleFileOptions::default()).unwrap();
        out.write_all(&data).unwrap();
    }
    for i in 0..5000 {
        out.start_file(format!("junk/{i}"), SimpleFileOptions::default())
            .unwrap();
    }
    let stuffed = out.finish().unwrap().into_inner();
    let (result, peak) = peak_during(|| Document::from_bytes(&stuffed));
    assert!(load_error_of(result).contains("too many entries"));
    assert!(peak < MIB, "peak {} KiB", peak / 1024);
}

/// The budget's documented exclusion: fixed working state no file controls,
/// mainly a DEFLATE decoder (~48 KB natively: its 32 KB window plus state).
/// This is the allowance the sweep below checks against.
const FIXED_OVERHEAD: usize = 64 * 1024;

/// Budgets to try: every 16 KiB up to 1 MiB (fine steps catch the moment
/// one stage's charge just fits and the next allocation overshoots), then
/// 25% steps up to 64 MiB.
fn budgets() -> Vec<usize> {
    let mut list: Vec<usize> = (1..=64).map(|k| k * 16 * 1024).collect();
    let mut b = MIB;
    while b < 64 * MIB {
        b += b / 4;
        list.push(b);
    }
    list
}

/// Load `bytes` under every budget in `budgets()`; return the worst amount
/// by which peak memory exceeded the budget (0 if it never did).
fn worst_overshoot(bytes: &[u8]) -> usize {
    budgets()
        .into_iter()
        .map(|budget| {
            let (_, peak) = peak_during(|| Document::from_bytes_with_budget(bytes, budget));
            peak.saturating_sub(budget)
        })
        .max()
        .unwrap_or(0)
}

/// Every kind of file the reviews used, plus big engine-made documents.
fn budget_test_inputs() -> Vec<(&'static str, Vec<u8>)> {
    let small = Document::new(8, 8, &[INK]).unwrap().to_bytes().unwrap();
    let mut inputs = vec![("messy document", messy_document().to_bytes().unwrap())];

    let mut many = Document::new(1, 1, &[INK]).unwrap();
    for _ in 1..crate::document::MAX_LAYERS {
        many.add_layer().unwrap();
    }
    inputs.push(("1000 tiny layers", many.to_bytes().unwrap()));
    let ids: Vec<_> = many.layers().iter().map(|l| l.id()).collect();
    for id in ids {
        many.rename_layer(id, "\u{1}".repeat(crate::document::MAX_NAME_BYTES))
            .unwrap();
    }
    inputs.push(("largest manifest", many.to_bytes().unwrap()));

    let mut thin = Document::new(1, 8192, &[INK]).unwrap();
    for i in 0..40 {
        if i > 0 {
            thin.add_layer().unwrap();
        }
        stroke(&mut thin, (0, 0), (0, 8191), 1);
    }
    inputs.push(("thin painted layers", thin.to_bytes().unwrap()));

    let mut deleted = Document::new(300, 200, &[INK]).unwrap();
    for _ in 0..300 {
        let id = deleted.add_layer().unwrap();
        stroke(&mut deleted, (0, 0), (299, 199), 1);
        deleted.delete_layer(id).unwrap();
    }
    inputs.push(("300 deleted layers", deleted.to_bytes().unwrap()));

    inputs.push((
        "manifest: huge unknown field",
        with_manifest(&small, |m| {
            m["unknown"] = serde_json::json!({ "x": vec![0; 500_000] });
        }),
    ));
    inputs.push((
        "manifest: palette as arrays",
        with_manifest(&small, |m| {
            m["palette"] = serde_json::Value::Array(vec![serde_json::json!(["", true]); 140_000]);
        }),
    ));
    inputs.push((
        "manifest: layers as arrays",
        with_manifest(&small, |m| {
            m["layers"] = serde_json::Value::Array(vec![serde_json::json!([1, "", true]); 120_000]);
        }),
    ));
    inputs.push((
        "manifest: long escaped key",
        with_manifest(&small, |m| {
            m[format!("{}\n", "a".repeat(1_300_000))] = 1.into();
        }),
    ));
    inputs.push(("4000 extra zip entries", stuffed_zip(4000)));
    inputs.push((
        "history: 500k tiny edits",
        repack(&small, |name, data| {
            if name != "history.bin" {
                return Some(data);
            }
            let mut h = vec![0, 0, 0, 0, 1, 0xa0, 0xc2, 0x1e]; // 500,000 undo entries
            h.extend(std::iter::repeat_n(0, 500_000));
            h.push(0);
            Some(h)
        }),
    ));
    inputs.push(("history inflating past its declared size", lying_history()));
    inputs
}

/// A document whose `history.bin` (~127 KB) decompresses to one byte more
/// than its directory record says. Reading it must not grow the buffer past
/// what was charged on the way to noticing.
fn lying_history() -> Vec<u8> {
    let mut d = Document::new(64, 64, &[INK]).unwrap();
    for i in 0..2000 {
        stroke(&mut d, (i % 64, 0), (i % 64, 63), (i % 2) as u8);
    }
    let bytes = d.to_bytes().unwrap();
    let declared = entry(&bytes, "history.bin").len() - 1;
    set_declared_size(&bytes, "history.bin", declared)
}

/// Rewrite the uncompressed size recorded for `name` in the central
/// directory (the one minxel trusts), leaving the data alone: a file that
/// lies about how big an entry is.
fn set_declared_size(bytes: &[u8], name: &str, size: usize) -> Vec<u8> {
    let mut out = bytes.to_vec();
    let n = out.len();
    let directory = u32::from_le_bytes(out[n - 6..n - 2].try_into().unwrap()) as usize;
    let mut pos = directory;
    loop {
        let name_len = u16::from_le_bytes([out[pos + 28], out[pos + 29]]) as usize;
        let extra = u16::from_le_bytes([out[pos + 30], out[pos + 31]]) as usize;
        let comment = u16::from_le_bytes([out[pos + 32], out[pos + 33]]) as usize;
        if &out[pos + 46..pos + 46 + name_len] == name.as_bytes() {
            out[pos + 24..pos + 28].copy_from_slice(&(size as u32).to_le_bytes());
            return out;
        }
        pos += 46 + name_len + extra + comment;
    }
}

#[test]
fn an_entry_lying_about_its_size_is_refused() {
    assert!(load_error_of(Document::from_bytes(&lying_history())).contains("size doesn't match"));
}

#[test]
fn nothing_ever_exceeds_the_budget() {
    // The budget's whole contract: whatever the file and whatever the
    // budget, peak memory stays within it, give or take the fixed overhead.
    for (what, bytes) in budget_test_inputs() {
        let over = worst_overshoot(&bytes);
        eprintln!("{what}: worst overshoot {over} bytes");
        assert!(over <= FIXED_OVERHEAD, "{what}: over by {over} bytes");
    }
}

#[test]
fn tiny_inputs_never_panic() {
    // Short inputs that start like zip records once crashed the entry check.
    for prefix in [&b"PK\x05\x06"[..], b"PK\x01\x02", b"PK\x03\x04", b"PK"] {
        for len in 0..40 {
            let mut bytes = prefix.to_vec();
            bytes.resize(len.max(prefix.len()), 0);
            bytes.truncate(len);
            assert!(
                Document::from_bytes(&bytes).is_err(),
                "{prefix:?} len {len}"
            );
        }
    }
}

/// A valid document plus `extra` empty zip entries.
fn stuffed_zip(extra: usize) -> Vec<u8> {
    let good = messy_document().to_bytes().unwrap();
    let mut input = ZipArchive::new(Cursor::new(&good[..])).unwrap();
    let mut out = ZipWriter::new(Cursor::new(Vec::new()));
    for i in 0..input.len() {
        let mut file = input.by_index(i).unwrap();
        let name = file.name().unwrap().to_string();
        let mut data = Vec::new();
        file.read_to_end(&mut data).unwrap();
        out.start_file(name, SimpleFileOptions::default()).unwrap();
        out.write_all(&data).unwrap();
    }
    for i in 0..extra {
        out.start_file(format!("junk/{i}"), SimpleFileOptions::default())
            .unwrap();
    }
    out.finish().unwrap().into_inner()
}

#[test]
fn the_entry_count_check_cant_be_fooled_by_decoy_records() {
    let stuffed = stuffed_zip(6000);
    // (a) A decoy end-of-directory record appended after the real one,
    // claiming 1 entry (and multi-disk, so the zip library skips it).
    let mut decoy = stuffed.clone();
    decoy.extend([0x50, 0x4b, 0x05, 0x06, 1, 0, 1, 0, 1, 0, 1, 0]);
    decoy.extend([0u8; 10]);
    // (b) Padding after the real record, pushing it out of a naive search.
    let mut padded = stuffed.clone();
    padded.extend(vec![0u8; 65_540]);
    for bytes in [stuffed, decoy, padded] {
        // Each is refused (too many entries, a split-archive record, or no
        // end record at the very end), all cheaply.
        let (result, peak) = peak_during(|| Document::from_bytes(&bytes));
        assert!(result.is_err());
        assert!(peak < MIB, "peak {} KiB", peak / 1024);
    }
}

#[test]
fn long_names_are_refused_before_being_copied() {
    // A Rename entry claiming a 10 MiB name: refused from its length alone.
    let good = messy_document().to_bytes().unwrap();
    let crafted = repack(&good, |name, data| {
        if name != "history.bin" {
            return Some(data);
        }
        let mut h = vec![0, 0]; // empty palette chain
        h.extend([1, 3, 0]); // layers undo: 1 entry, Rename at position 0
        h.extend([0x80, 0x80, 0x80, 0x05]); // varint 10 MiB: the name's length
        h.extend(std::iter::repeat_n(b'a', 10 * MIB));
        h.extend([0, 2, 0, 0, 0, 0]); // redo empty; 2 layer chains, both empty
        Some(h)
    });
    let (result, peak) = peak_during(|| Document::from_bytes(&crafted));
    assert!(load_error_of(result).contains("longer than 256 bytes"));
    // The ~10 MiB history buffer itself, but no second copy of the name.
    assert!(peak < 12 * MIB, "peak {} MiB", peak / MIB);
}

#[test]
fn rejects_more_layers_than_the_limit() {
    let good = Document::new(8, 8, &[INK]).unwrap().to_bytes().unwrap();
    let bad = with_manifest(&good, |m| {
        let layers: Vec<_> = (1..=1001)
            .map(|id| serde_json::json!({ "id": id, "name": "x", "visible": true }))
            .collect();
        m["layers"] = layers.into();
        m["nextLayerId"] = 2000.into();
    });
    assert!(load_error(&bad).contains("more than 1000 layers"));
}

#[test]
fn tile_padding_past_the_canvas_is_zeroed() {
    // 100 wide: the right-hand tile only has 36 real columns.
    let mut d = Document::new(100, 64, &[INK]).unwrap();
    let layer = d.layers.remove(0);
    let full = Some(Box::new([1u8; TILE_AREA])); // padding included
    let history = History::from_stacks(vec![TileEdit::new(vec![(1, full)])], vec![]);
    d.layers.push(Layer::restore(
        layer.id(),
        "x".into(),
        true,
        Lock::None,
        Raster::new(100, 64),
        history,
    ));
    let mut loaded = round_trip(&d);
    loaded.undo(Chain::Layer(layer.id())).unwrap(); // swap the history tile in
    let raster = loaded.layers()[0].raster();
    let tile = raster.tile(1).unwrap();
    assert_eq!(tile[35], 1); // column 99: on the canvas
    assert_eq!(tile[36], 0); // column 100: padding, zeroed
}

#[test]
fn rejects_pixels_outside_the_palette() {
    // A history tile using palette index 200, in a 2-color palette.
    let mut d = Document::new(64, 64, &[INK, RED]).unwrap();
    let layer = d.layers.remove(0);
    let bad_tile = Some(Box::new([200u8; TILE_AREA]));
    let history = History::from_stacks(vec![TileEdit::new(vec![(0, bad_tile)])], vec![]);
    d.layers.push(Layer::restore(
        layer.id(),
        "x".into(),
        true,
        Lock::None,
        Raster::new(64, 64),
        history,
    ));
    let why = load_error(&d.to_bytes().unwrap());
    assert!(why.contains("missing palette slot"), "{why}");
}
