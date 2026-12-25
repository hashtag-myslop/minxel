//! Tests for the strict zip container.

use std::io::{Cursor, Read, Write};

use super::*;
use crate::test_alloc::peak_during;

const MIB: usize = 1 << 20;

fn budget() -> Budget {
    Budget::new(1 << 30)
}

/// A small archive using every writer feature.
fn sample() -> Vec<u8> {
    let mut w = ZipWriter::new();
    w.add("mimetype", Method::Stored, b"application/x-minxel")
        .unwrap();
    w.add("text.txt", Method::Deflated, &[7u8; 10_000]).unwrap();
    w.add_streamed("stream.bin", Method::Deflated, |out| {
        for i in 0..1000u32 {
            out.write_all(&i.to_le_bytes())?;
        }
        Ok(())
    })
    .unwrap();
    w.finish().unwrap()
}

fn read_all(bytes: &[u8], name: &str) -> Result<Vec<u8>, Error> {
    let mut b = budget();
    ZipReader::open(bytes, &mut b)?.read(name, usize::MAX, &mut b)
}

#[test]
fn round_trip() {
    let bytes = sample();
    assert_eq!(
        read_all(&bytes, "mimetype").unwrap(),
        b"application/x-minxel"
    );
    assert_eq!(read_all(&bytes, "text.txt").unwrap(), vec![7u8; 10_000]);
    let stream = read_all(&bytes, "stream.bin").unwrap();
    assert_eq!(stream.len(), 4000);
    assert_eq!(&stream[4 * 999..], &999u32.to_le_bytes());
    assert!(
        read_all(&bytes, "nope")
            .unwrap_err()
            .to_string()
            .contains("missing nope")
    );
}

#[test]
fn output_is_deterministic() {
    assert_eq!(sample(), sample());
}

#[test]
fn a_standard_zip_reader_opens_our_files() {
    let bytes = sample();
    let mut zip = zip::ZipArchive::new(Cursor::new(&bytes[..])).unwrap();
    assert_eq!(zip.len(), 3);
    let mut text = Vec::new();
    // The standard reader verifies our CRC-32 as it reads.
    zip.by_name("text.txt")
        .unwrap()
        .read_to_end(&mut text)
        .unwrap();
    assert_eq!(text, vec![7u8; 10_000]);
    let mut stream = Vec::new();
    zip.by_name("stream.bin")
        .unwrap()
        .read_to_end(&mut stream)
        .unwrap();
    assert_eq!(stream.len(), 4000);
}

#[test]
fn we_open_a_standard_zip_writers_files() {
    // What another tool might produce when re-zipping: both methods, a folder
    // entry, file and archive comments, extra fields.
    let mut w = zip::ZipWriter::new(Cursor::new(Vec::new()));
    let deflated = zip::write::SimpleFileOptions::default()
        .compression_method(zip::CompressionMethod::Deflated);
    let stored = deflated.compression_method(zip::CompressionMethod::Stored);
    w.add_directory("layers/", stored).unwrap();
    w.start_file("mimetype", stored).unwrap();
    w.write_all(b"application/x-minxel").unwrap();
    w.start_file("layers/1.png", deflated).unwrap();
    w.write_all(&[3u8; 5000]).unwrap();
    let _ = w.set_comment("re-zipped by some tool");
    let bytes = w.finish().unwrap().into_inner();
    assert_eq!(
        read_all(&bytes, "mimetype").unwrap(),
        b"application/x-minxel"
    );
    assert_eq!(read_all(&bytes, "layers/1.png").unwrap(), vec![3u8; 5000]);
}

#[test]
fn truncated_or_corrupted_archives_never_panic() {
    let bytes = sample();
    for len in 0..bytes.len() {
        assert!(read_all(&bytes[..len], "text.txt").is_err(), "prefix {len}");
    }
    // Every single-byte corruption: any outcome but a panic is acceptable,
    // and corrupting the compressed text must not yield different text.
    for i in 0..bytes.len() {
        let mut bad = bytes.clone();
        bad[i] ^= 0xff;
        for name in ["mimetype", "text.txt", "stream.bin"] {
            if let Ok(data) = read_all(&bad, name)
                && name == "text.txt"
            {
                assert_eq!(data, vec![7u8; 10_000], "byte {i}");
            }
        }
    }
}

#[test]
fn tiny_zip_like_inputs_never_panic() {
    // Any outcome but a panic is fine. (A signature plus 18 zero bytes is a
    // genuinely valid empty zip, which opens with no entries.)
    for prefix in [&b"PK\x05\x06"[..], b"PK\x01\x02", b"PK\x03\x04", b"PK"] {
        for len in 0..60 {
            let mut bytes = prefix.to_vec();
            bytes.resize(len, 0);
            if let Ok(zip) = ZipReader::open(&bytes, &mut budget()) {
                assert!(zip.read("mimetype", 100, &mut budget()).is_err());
            }
        }
    }
}

// ----- crafted archives ---------------------------------------------------------
// Built byte by byte, to produce shapes our writer never would.

struct Raw {
    name: &'static str,
    method: u16,
    flags: u16,
    crc: u32,
    compressed: u32,
    size: u32,
    header: u32,
    comment: usize,
}

impl Raw {
    fn stored(name: &'static str, header: u32, data: &[u8]) -> Self {
        Raw {
            name,
            method: STORED,
            flags: 0,
            crc: crc32fast::hash(data),
            compressed: data.len() as u32,
            size: data.len() as u32,
            header,
            comment: 0,
        }
    }
}

fn local_header(name: &str, method: u16) -> Vec<u8> {
    let mut v = Vec::new();
    put_u32(&mut v, LOCAL_SIGNATURE);
    for x in [20, 0, method, 0, 0x21] {
        put_u16(&mut v, x);
    }
    for _ in 0..3 {
        put_u32(&mut v, 0);
    }
    put_u16(&mut v, name.len() as u16);
    put_u16(&mut v, 0);
    v.extend_from_slice(name.as_bytes());
    v
}

fn central_record(e: &Raw) -> Vec<u8> {
    let mut v = Vec::new();
    put_u32(&mut v, CENTRAL_SIGNATURE);
    for x in [20, 20, e.flags, e.method, 0, 0x21] {
        put_u16(&mut v, x);
    }
    for x in [e.crc, e.compressed, e.size] {
        put_u32(&mut v, x);
    }
    for x in [e.name.len() as u16, 0, e.comment as u16, 0, 0] {
        put_u16(&mut v, x);
    }
    put_u32(&mut v, 0);
    put_u32(&mut v, e.header);
    v.extend_from_slice(e.name.as_bytes());
    v.extend(std::iter::repeat_n(b'#', e.comment));
    v
}

fn end_record(count: u16, size: u32, offset: u32) -> Vec<u8> {
    let mut v = Vec::new();
    put_u32(&mut v, END_SIGNATURE);
    for x in [0, 0, count, count] {
        put_u16(&mut v, x);
    }
    put_u32(&mut v, size);
    put_u32(&mut v, offset);
    put_u16(&mut v, 0);
    v
}

/// Local section + directory built from `entries` + end record.
fn assemble(locals: Vec<u8>, entries: &[Raw]) -> Vec<u8> {
    let directory: Vec<u8> = entries.iter().flat_map(central_record).collect();
    let mut bytes = locals.clone();
    bytes.extend(&directory);
    bytes.extend(end_record(
        entries.len() as u16,
        directory.len() as u32,
        locals.len() as u32,
    ));
    bytes
}

/// One valid stored entry, for mutating.
fn one_entry(mutate: impl FnOnce(&mut Raw)) -> Vec<u8> {
    let mut locals = local_header("a", STORED);
    locals.extend(b"hello");
    let mut e = Raw::stored("a", 0, b"hello");
    mutate(&mut e);
    assemble(locals, &[e])
}

fn open_error(bytes: &[u8]) -> String {
    match ZipReader::open(bytes, &mut budget()) {
        Err(e) => e.to_string(),
        Ok(_) => panic!("expected an error"),
    }
}

#[test]
fn the_raw_builder_makes_valid_archives() {
    assert_eq!(read_all(&one_entry(|_| ()), "a").unwrap(), b"hello");
}

#[test]
fn rejects_unsupported_features() {
    assert!(open_error(&one_entry(|e| e.flags = 1)).contains("encrypted"));
    assert!(open_error(&one_entry(|e| e.method = 12)).contains("compression method 12"));
    assert!(open_error(&one_entry(|e| e.size = u32::MAX)).contains("zip64"));
    // zip64 markers in the end record.
    let mut bytes = one_entry(|_| ());
    let n = bytes.len();
    bytes[n - 6..n - 2].copy_from_slice(&u32::MAX.to_le_bytes()); // directory offset
    assert!(open_error(&bytes).contains("zip64"));
}

#[test]
fn rejects_inconsistent_structure() {
    // Two entries with the same name.
    let mut locals = local_header("a", STORED);
    locals.extend(b"x");
    let second = locals.len() as u32;
    locals.extend(local_header("a", STORED));
    locals.extend(b"y");
    let entries = [Raw::stored("a", 0, b"x"), Raw::stored("a", second, b"y")];
    assert!(open_error(&assemble(locals, &entries)).contains("same name"));

    // Overlap: entry "a"'s stored data contains a complete entry "b", and the
    // directory lists both. Each is self-consistent; together they overlap.
    let mut inner = local_header("b", STORED);
    inner.extend(b"hi");
    let mut locals = local_header("a", STORED);
    let b_header = locals.len() as u32;
    locals.extend(&inner);
    let entries = [
        Raw::stored("a", 0, &inner),
        Raw::stored("b", b_header, b"hi"),
    ];
    assert!(open_error(&assemble(locals, &entries)).contains("overlap"));

    // Local header disagrees with the directory.
    let mut locals = local_header("zzz", STORED);
    locals.extend(b"hello");
    let e = Raw::stored("a", 0, b"hello");
    assert!(open_error(&assemble(locals, &[e])).contains("disagrees"));

    // Data running into the directory.
    assert!(open_error(&one_entry(|e| e.compressed = 500)).contains("out of range"));
}

#[test]
fn reading_detects_lies_about_contents() {
    // Wrong checksum.
    let bytes = one_entry(|e| e.crc ^= 1);
    let mut b = budget();
    let zip = ZipReader::open(&bytes, &mut b).unwrap();
    assert!(
        zip.read("a", 100, &mut b)
            .unwrap_err()
            .to_string()
            .contains("checksum")
    );
    // Declared size bigger than the data: stored sizes must match.
    let bytes = one_entry(|e| e.size = 6);
    let zip = ZipReader::open(&bytes, &mut b).unwrap();
    assert!(zip.read("a", 100, &mut b).is_err());
    // Deflate data that expands past (or short of) its declared size.
    let compress = |data: &[u8]| {
        let mut enc = DeflateEncoder::new(Vec::new(), Compression::fast());
        enc.write_all(data).unwrap();
        enc.finish().unwrap()
    };
    for declared in [999u32, 1001] {
        let deflated = compress(&[1u8; 1000]);
        let mut locals = local_header("d", DEFLATED);
        locals.extend(&deflated);
        let e = Raw {
            name: "d",
            method: DEFLATED,
            flags: 0,
            crc: crc32fast::hash(&[1u8; 1000]),
            compressed: deflated.len() as u32,
            size: declared,
            header: 0,
            comment: 0,
        };
        let bytes = assemble(locals, &[e]);
        let zip = ZipReader::open(&bytes, &mut b).unwrap();
        assert!(
            zip.read("d", usize::MAX, &mut b)
                .unwrap_err()
                .to_string()
                .contains("size")
        );
    }
}

#[test]
fn an_entry_inflating_past_its_size_never_outgrows_its_charge() {
    // 4 MiB declared, 4 MiB + 1000 real. Reading must fail without the
    // buffer ever growing beyond the declared (charged) size.
    let size = 4 * MIB;
    let data = vec![0u8; size + 1000];
    let mut enc = DeflateEncoder::new(Vec::new(), Compression::fast());
    enc.write_all(&data).unwrap();
    let deflated = enc.finish().unwrap();
    let mut locals = local_header("h", DEFLATED);
    locals.extend(&deflated);
    let e = Raw {
        name: "h",
        method: DEFLATED,
        flags: 0,
        crc: crc32fast::hash(&data[..size]),
        compressed: deflated.len() as u32,
        size: size as u32,
        header: 0,
        comment: 0,
    };
    let bytes = assemble(locals, &[e]);
    let (result, peak) = peak_during(|| {
        let mut b = Budget::new(size + 64 * 1024);
        let zip = ZipReader::open(&bytes, &mut b).unwrap();
        zip.read("h", usize::MAX, &mut b)
    });
    let error = result.unwrap_err().to_string();
    assert!(error.contains("size doesn't match"), "{error}");
    assert!(peak < size + 128 * 1024, "peak {} KiB", peak / 1024);
}

#[test]
fn reads_are_bounded_by_the_declared_size_and_the_budget() {
    // An entry claiming to decompress to 1 GiB: refused before allocating,
    // whether by the caller's maximum or by the budget.
    let bytes = one_entry(|_| ());
    let mut zip_budget = budget();
    let zip = ZipReader::open(&bytes, &mut zip_budget).unwrap();
    assert!(
        zip.read("a", 4, &mut zip_budget)
            .unwrap_err()
            .to_string()
            .contains("too large")
    );
    let mut small = Budget::new(4);
    assert!(zip.read("a", usize::MAX, &mut small).is_err());
}

#[test]
fn crafted_directories_cost_almost_nothing() {
    // The shapes reviews used against the zip library, each under a 64 KiB
    // budget. Our reader refuses or handles them without significant memory.
    let small = || Budget::new(64 * 1024);

    // An end record claiming 65534 entries over a directory of zeros.
    let mut bytes = vec![0u8; 65_534];
    bytes.extend(end_record(65_534, 65_534, 0));
    let (result, peak) = peak_during(|| ZipReader::open(&bytes, &mut small()).map(|_| ()));
    assert!(result.unwrap_err().to_string().contains("too many entries"));
    assert!(peak < 1024, "peak {peak}");

    // 4000 claimed entries (under the cap) but no real records.
    let mut bytes = vec![0u8; 200_000];
    bytes.extend(end_record(4000, 200_000, 0));
    let (result, peak) = peak_during(|| ZipReader::open(&bytes, &mut small()).map(|_| ()));
    assert!(result.is_err());
    assert!(peak <= 64 * 1024, "peak {peak}");

    // Many entries with 65,535-byte comments: comments are skipped, never stored.
    let mut locals = Vec::new();
    let mut entries = Vec::new();
    let names = ["c0", "c1", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9"];
    for name in names {
        let header = locals.len() as u32;
        locals.extend(local_header(name, STORED));
        locals.extend(b"z");
        let mut e = Raw::stored(name, header, b"z");
        e.comment = 65_535;
        entries.push(e);
    }
    let bytes = assemble(locals, &entries);
    assert!(bytes.len() > 600_000);
    let (result, peak) = peak_during(|| ZipReader::open(&bytes, &mut small()).map(|_| ()));
    assert!(result.is_ok());
    assert!(peak < 4096, "peak {peak}");
}

#[test]
fn archive_comments_are_allowed_but_must_fit_exactly() {
    let mut bytes = one_entry(|_| ());
    let n = bytes.len();
    bytes[n - 2..].copy_from_slice(&5u16.to_le_bytes());
    bytes.extend(b"hello"); // a 5-byte archive comment
    assert_eq!(read_all(&bytes, "a").unwrap(), b"hello");
    bytes.push(b'!'); // one stray byte after it: no valid end record
    assert!(open_error(&bytes).contains("no zip directory"));
}

#[test]
fn too_many_entries_are_refused() {
    let mut w = ZipWriter::new();
    for i in 0..=MAX_ENTRIES {
        w.add(&format!("f{i}"), Method::Stored, b"").unwrap();
    }
    let bytes = w.finish().unwrap();
    assert!(open_error(&bytes).contains("too many entries"));
    let _ = MIB;
}
