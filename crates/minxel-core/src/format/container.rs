//! The zip container that `.minxel` files use, read and written by minxel
//! itself.
//!
//! ## Why not a zip library?
//!
//! General-purpose zip readers are built to be lenient: they cope with every
//! odd archive ever made. That's the wrong trade for untrusted files. Their
//! internal memory use follows whatever the file *claims* (entry counts,
//! comment lengths, zip64 records), before the caller sees anything. Reviews
//! of the format kept finding new ways a few-KB crafted file could make the
//! library allocate hundreds of MB, which in WebAssembly crashes the engine.
//!
//! minxel files need only a tiny, fixed subset of zip, so this module reads
//! exactly that subset and refuses everything else. Every size is checked
//! against the file before it's trusted, and every allocation is charged to
//! the load's memory budget. The files are still ordinary zips: `unzip`,
//! Finder and Python's `zipfile` open them, and re-zipping a file's
//! *contents* with common tools produces an archive this reads.
//!
//! ## Zip in brief
//!
//! A zip file is a sequence of **entries** (each a small *local header*, then
//! the entry's data, compressed or not), followed by the **central
//! directory**: one record per entry with its name, sizes, checksum and where
//! its local header is. The file ends with an **end-of-central-directory**
//! record (EOCD) saying how many entries there are and where the central
//! directory starts. Readers start from the end.
//!
//! ## The subset accepted
//!
//! - one EOCD, ending exactly at the end of the file (a comment after it is
//!   allowed: its length must account for the remaining bytes exactly);
//! - a single "disk" (no split archives), and no zip64 extensions;
//! - at most `MAX_ENTRIES` entries, names at most `MAX_NAME_LEN` bytes,
//!   no two with the same name;
//! - each entry stored (method 0) or DEFLATE-compressed (method 8), not
//!   encrypted, with sizes and checksum in its central-directory record;
//! - entries laid out in order without overlapping, before the directory.
//!
//! Extra fields, entry comments and data descriptors (all things archive
//! tools add) are allowed and skipped. Nothing is allocated for them.
//!
//! All multi-byte numbers in zip are little-endian.

use std::io::{self, Read, Write};
use std::mem::size_of;

use crc32fast::Hasher;
use flate2::Compression;
use flate2::bufread::DeflateDecoder;
use flate2::write::DeflateEncoder;

use super::budget::Budget;
use crate::error::Error;

/// Most entries accepted: room for 1000 layers plus the folder and metadata
/// entries archive tools may add when re-zipping (e.g. macOS adds a `._`
/// file per entry under `__MACOSX/`).
pub(crate) const MAX_ENTRIES: usize = 4096;

/// Longest entry name accepted, in bytes. Ours are under 20.
const MAX_NAME_LEN: usize = 1024;

// Record signatures ("PK" plus two bytes) and fixed record sizes.
const LOCAL_SIGNATURE: u32 = 0x0403_4b50;
const CENTRAL_SIGNATURE: u32 = 0x0201_4b50;
const END_SIGNATURE: u32 = 0x0605_4b50;
const LOCAL_LEN: usize = 30;
const CENTRAL_LEN: usize = 46;
const END_LEN: usize = 22;

/// Compression methods.
const STORED: u16 = 0;
const DEFLATED: u16 = 8;

/// General-purpose flag bits that mean "encrypted", in one form or another.
/// (Bit 0: encrypted; bit 6: strong encryption; bit 13: masked directory.)
const ENCRYPTION_FLAGS: u16 = 1 | (1 << 6) | (1 << 13);

/// zip64 replaces too-large values with these "see the zip64 record" markers.
const ZIP64_U16: u16 = 0xffff;
const ZIP64_U32: u32 = 0xffff_ffff;

/// Version "2.0": stored and deflate, nothing fancier.
const VERSION: u16 = 20;
/// 1980-01-01 00:00, the earliest date zip can express. A fixed date keeps
/// output identical for identical documents.
const DOS_DATE: u16 = (1 << 5) | 1;
const DOS_TIME: u16 = 0;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Method {
    Stored,
    Deflated,
}

impl Method {
    fn code(self) -> u16 {
        match self {
            Method::Stored => STORED,
            Method::Deflated => DEFLATED,
        }
    }
}

// ----- writing ----------------------------------------------------------------

/// Builds a zip in memory, entry by entry. Output is deterministic: the same
/// entries in the same order always produce the same bytes.
pub(crate) struct ZipWriter {
    out: Vec<u8>,
    /// Central-directory records, collected as entries are added and appended
    /// at the end by `finish`.
    central: Vec<u8>,
    count: usize,
}

impl ZipWriter {
    pub(crate) fn new() -> Self {
        Self {
            out: Vec::new(),
            central: Vec::new(),
            count: 0,
        }
    }

    /// Add an entry with the given contents.
    pub(crate) fn add(&mut self, name: &str, method: Method, data: &[u8]) -> io::Result<()> {
        self.add_streamed(name, method, |w| w.write_all(data))
    }

    /// Add an entry whose contents `fill` writes in pieces. With `Deflated`
    /// they're compressed as they arrive, so the uncompressed contents never
    /// need to exist in memory all at once.
    ///
    /// The local header needs the size and checksum, which aren't known
    /// until the data is written. So the header goes out with zeros, the data
    /// follows, and then the real values are patched into the header.
    pub(crate) fn add_streamed(
        &mut self,
        name: &str,
        method: Method,
        fill: impl FnOnce(&mut dyn Write) -> io::Result<()>,
    ) -> io::Result<()> {
        // Check the name and offset before writing the header. If `fill` or
        // anything after it fails (in practice only an entry over 4 GiB), a
        // partial entry remains in the output: callers discard the writer on
        // any error, as `save` does.
        let header_offset = self.out.len();
        let name = name.as_bytes();
        let name_len = len_u16(name.len())?;
        let header_offset_u32 = len_u32(header_offset)?;
        put_u32(&mut self.out, LOCAL_SIGNATURE);
        put_u16(&mut self.out, VERSION); // version needed to extract
        put_u16(&mut self.out, 0); // flags
        put_u16(&mut self.out, method.code());
        put_u16(&mut self.out, DOS_TIME);
        put_u16(&mut self.out, DOS_DATE);
        put_u32(&mut self.out, 0); // CRC-32, patched below
        put_u32(&mut self.out, 0); // compressed size, patched below
        put_u32(&mut self.out, 0); // uncompressed size, patched below
        put_u16(&mut self.out, name_len);
        put_u16(&mut self.out, 0); // extra field length
        self.out.extend_from_slice(name);

        // `Tally` sees the uncompressed data on its way in, computing the
        // checksum and size, then passes it on (to the compressor, or
        // straight into the output when stored).
        let data_start = self.out.len();
        let (crc, size) = match method {
            Method::Stored => {
                let mut tally = Tally::new(&mut self.out);
                fill(&mut tally)?;
                tally.result()
            }
            Method::Deflated => {
                // Level 1: the fastest. minxel's data (history tiles) is
                // repetitive enough to compress well even so, and autosave
                // runs often.
                let encoder = DeflateEncoder::new(&mut self.out, Compression::fast());
                let mut tally = Tally::new(encoder);
                fill(&mut tally)?;
                let (crc, size) = tally.result();
                tally.inner.finish()?;
                (crc, size)
            }
        };
        let compressed = self.out.len() - data_start;

        // Patch the header: checksum and sizes start 14 bytes in.
        let mut patch = Vec::with_capacity(12);
        put_u32(&mut patch, crc);
        put_u32(&mut patch, len_u32(compressed)?);
        put_u32(&mut patch, len_u32(size)?);
        self.out[header_offset + 14..header_offset + 26].copy_from_slice(&patch);

        put_u32(&mut self.central, CENTRAL_SIGNATURE);
        put_u16(&mut self.central, VERSION); // version made by
        put_u16(&mut self.central, VERSION); // version needed to extract
        put_u16(&mut self.central, 0); // flags
        put_u16(&mut self.central, method.code());
        put_u16(&mut self.central, DOS_TIME);
        put_u16(&mut self.central, DOS_DATE);
        self.central.extend_from_slice(&patch); // CRC-32 and both sizes
        put_u16(&mut self.central, name_len);
        put_u16(&mut self.central, 0); // extra field length
        put_u16(&mut self.central, 0); // comment length
        put_u16(&mut self.central, 0); // disk number
        put_u16(&mut self.central, 0); // internal attributes
        put_u32(&mut self.central, 0); // external attributes
        put_u32(&mut self.central, header_offset_u32);
        self.central.extend_from_slice(name);
        self.count += 1;
        Ok(())
    }

    /// Append the central directory and the end record; return the zip.
    pub(crate) fn finish(mut self) -> io::Result<Vec<u8>> {
        let directory_offset = self.out.len();
        self.out.extend_from_slice(&self.central);
        let count = len_u16(self.count)?;
        put_u32(&mut self.out, END_SIGNATURE);
        put_u16(&mut self.out, 0); // this disk's number
        put_u16(&mut self.out, 0); // disk where the directory starts
        put_u16(&mut self.out, count); // entries on this disk
        put_u16(&mut self.out, count); // entries in total
        put_u32(&mut self.out, len_u32(self.central.len())?);
        put_u32(&mut self.out, len_u32(directory_offset)?);
        put_u16(&mut self.out, 0); // comment length
        Ok(self.out)
    }
}

/// Passes written bytes through to `inner`, keeping a running CRC-32 and
/// byte count of everything that went by.
struct Tally<W: Write> {
    inner: W,
    crc: Hasher,
    len: usize,
}

impl<W: Write> Tally<W> {
    fn new(inner: W) -> Self {
        Self {
            inner,
            crc: Hasher::new(),
            len: 0,
        }
    }

    fn result(&self) -> (u32, usize) {
        (self.crc.clone().finalize(), self.len)
    }
}

impl<W: Write> Write for Tally<W> {
    fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
        let n = self.inner.write(buf)?;
        // Only what `inner` actually accepted counts.
        self.crc.update(&buf[..n]);
        self.len += n;
        Ok(n)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.inner.flush()
    }
}

fn put_u16(out: &mut Vec<u8>, value: u16) {
    out.extend_from_slice(&value.to_le_bytes());
}

fn put_u32(out: &mut Vec<u8>, value: u32) {
    out.extend_from_slice(&value.to_le_bytes());
}

/// Fit a length into a zip field, refusing values that would need zip64
/// (the all-ones values are zip64's "look elsewhere" markers).
fn len_u32(n: usize) -> io::Result<u32> {
    u32::try_from(n)
        .ok()
        .filter(|&v| v != ZIP64_U32)
        .ok_or_else(|| io::Error::other("document too large to save (over 4 GiB)"))
}

fn len_u16(n: usize) -> io::Result<u16> {
    u16::try_from(n)
        .ok()
        .filter(|&v| v != ZIP64_U16)
        .ok_or_else(|| io::Error::other("too many entries or too long a name"))
}

// ----- reading ----------------------------------------------------------------

/// What the reader keeps per entry, after checking it against the file.
struct Entry {
    name: Box<[u8]>,
    method: Method,
    crc: u32,
    /// Where the entry's local header starts.
    header: usize,
    /// Size of the stored (possibly compressed) data.
    compressed: usize,
    /// Where that data is in the file. Filled in by `locate_data`, which
    /// reads the local header to find where the data begins.
    data: std::ops::Range<usize>,
    /// Size once decompressed.
    size: usize,
}

/// A validated zip, ready to have entries read out of it.
pub(crate) struct ZipReader<'a> {
    bytes: &'a [u8],
    entries: Vec<Entry>,
}

/// Errors from damaged or unsupported archives.
fn damaged(why: impl std::fmt::Display) -> Error {
    Error::InvalidFile(format!("damaged or unsupported zip: {why}"))
}

impl<'a> ZipReader<'a> {
    /// Check the archive's structure and index its entries. Allocates only
    /// the (budgeted) entry index; everything else is checked in place.
    pub(crate) fn open(bytes: &'a [u8], budget: &mut Budget) -> Result<Self, Error> {
        let end = find_end_record(bytes).ok_or_else(|| {
            Error::InvalidFile("not a .minxel file (no zip directory found)".into())
        })?;
        let mut r = Cursor::at(bytes, end + 4); // just past the signature
        let disk = r.u16()?;
        let directory_disk = r.u16()?;
        let entries_here = r.u16()?;
        let entries_total = r.u16()?;
        let directory_size = r.u32()?;
        let directory_offset = r.u32()?;
        if disk != 0 || directory_disk != 0 || entries_here != entries_total {
            return Err(damaged("split across several disks"));
        }
        if entries_total == ZIP64_U16
            || directory_size == ZIP64_U32
            || directory_offset == ZIP64_U32
        {
            return Err(damaged("zip64 archives aren't supported"));
        }
        let count = entries_total as usize;
        if count > MAX_ENTRIES {
            return Err(damaged(format!(
                "too many entries ({count}, the limit is {MAX_ENTRIES})"
            )));
        }
        // `checked_add`: on 32-bit WebAssembly, two file-supplied 32-bit
        // numbers can add up to more than the address space.
        let directory_end = (directory_offset as usize)
            .checked_add(directory_size as usize)
            .filter(|&e| e <= end)
            .ok_or_else(|| damaged("central directory out of range"))?;
        let directory = directory_offset as usize..directory_end;

        // The index is the only thing whose size the file controls here: a
        // fixed record per entry (charged now) plus names (charged as read).
        budget.charge(count * size_of::<Entry>(), "zip directory")?;
        let mut entries = Vec::with_capacity(count);
        let mut r = Cursor::at(bytes, directory.start);
        for _ in 0..count {
            entries.push(read_central_record(&mut r, &directory, budget)?);
        }
        if r.pos != directory.end {
            return Err(damaged("central directory size doesn't match its contents"));
        }

        // Each entry's local header must agree with its directory record,
        // and its data must fit before the directory.
        for entry in &mut entries {
            locate_data(bytes, entry, directory.start)?;
        }

        // Entries must not overlap (each one's data must end before the next
        // one's local header), and names must be unique. Sorting a list of
        // indices (budgeted, freed right after) checks both cheaply.
        let order_bytes = count * size_of::<usize>();
        budget.charge(order_bytes, "zip directory")?;
        let mut order: Vec<usize> = (0..count).collect();
        order.sort_unstable_by_key(|&i| entries[i].header);
        for pair in order.windows(2) {
            let (a, b) = (&entries[pair[0]], &entries[pair[1]]);
            if a.data.end > b.header {
                return Err(damaged("entries overlap"));
            }
        }
        order.sort_unstable_by(|&i, &j| entries[i].name.cmp(&entries[j].name));
        if order
            .windows(2)
            .any(|p| entries[p[0]].name == entries[p[1]].name)
        {
            return Err(damaged("two entries have the same name"));
        }
        drop(order);
        budget.release(order_bytes);

        Ok(Self { bytes, entries })
    }

    /// Read a whole entry, decompressed and checksum-verified. Its size (from
    /// the directory) must be at most `max`, and is charged to the budget
    /// before anything is allocated.
    pub(crate) fn read(
        &self,
        name: &str,
        max: usize,
        budget: &mut Budget,
    ) -> Result<Vec<u8>, Error> {
        let entry = self
            .entries
            .iter()
            .find(|e| *e.name == *name.as_bytes())
            .ok_or_else(|| Error::InvalidFile(format!("missing {name}")))?;
        if entry.size > max {
            return Err(Error::InvalidFile(format!("{name} is too large")));
        }
        budget.charge(entry.size, name)?;
        let compressed = &self.bytes[entry.data.clone()];
        // `try_reserve_exact`, not `with_capacity`: an impossible size (over
        // 2 GiB on 32-bit WebAssembly, or more than the system will give)
        // becomes an error instead of a crash.
        let mut out = Vec::new();
        out.try_reserve_exact(entry.size)
            .map_err(|_| Error::InvalidFile(format!("{name} is too large to open")))?;
        match entry.method {
            Method::Stored => {
                if compressed.len() != entry.size {
                    return Err(damaged(format!("{name}: stored size doesn't match")));
                }
                out.extend_from_slice(compressed);
            }
            Method::Deflated => {
                // Decompress exactly the promised size into the buffer, which
                // already has exactly that much room, so it never grows. Then
                // try for one more byte into a 1-byte stack buffer: any byte
                // there means the entry lied about its size. (Reading "size
                // + 1" into the Vec instead would make it double its
                // capacity just to hold that one byte.)
                let mut decoder = DeflateDecoder::new(compressed);
                (&mut decoder)
                    .take(entry.size as u64)
                    .read_to_end(&mut out)
                    .map_err(|e| damaged(format!("{name}: {e}")))?;
                let mut extra = [0u8; 1];
                let more = decoder
                    .read(&mut extra)
                    .map_err(|e| damaged(format!("{name}: {e}")))?;
                if out.len() != entry.size || more != 0 {
                    return Err(damaged(format!(
                        "{name}: size doesn't match its directory record"
                    )));
                }
            }
        }
        if crc32fast::hash(&out) != entry.crc {
            return Err(damaged(format!("{name}: checksum mismatch")));
        }
        Ok(out)
    }
}

/// Find the end record: scan backwards over the last `END_LEN + 65535`
/// bytes (the record plus the longest possible comment) for a signature
/// whose comment length makes it end exactly at the end of the file. Takes
/// the one nearest the end, as zip readers do. No allocation.
fn find_end_record(bytes: &[u8]) -> Option<usize> {
    let last = bytes.len().checked_sub(END_LEN)?;
    let first = last.saturating_sub(u16::MAX as usize);
    (first..=last).rev().find(|&i| {
        let at = |o: usize| bytes[i + o];
        let signature = u32::from_le_bytes([at(0), at(1), at(2), at(3)]);
        let comment = u16::from_le_bytes([at(20), at(21)]) as usize;
        signature == END_SIGNATURE && i + END_LEN + comment == bytes.len()
    })
}

/// Parse one central-directory record into an `Entry` (its `data` range
/// filled in later by `locate_data`).
fn read_central_record(
    r: &mut Cursor,
    directory: &std::ops::Range<usize>,
    budget: &mut Budget,
) -> Result<Entry, Error> {
    let start = r.pos;
    if start + CENTRAL_LEN > directory.end || r.u32()? != CENTRAL_SIGNATURE {
        return Err(damaged("bad central directory record"));
    }
    r.skip(4)?; // versions made by / needed
    let flags = r.u16()?;
    let method = match r.u16()? {
        STORED => Method::Stored,
        DEFLATED => Method::Deflated,
        other => return Err(damaged(format!("unsupported compression method {other}"))),
    };
    if flags & ENCRYPTION_FLAGS != 0 {
        return Err(damaged("encrypted entries aren't supported"));
    }
    r.skip(4)?; // time, date
    let crc = r.u32()?;
    let compressed = r.u32()?;
    let size = r.u32()?;
    if compressed == ZIP64_U32 || size == ZIP64_U32 {
        return Err(damaged("zip64 archives aren't supported"));
    }
    let name_len = r.u16()? as usize;
    let extra_len = r.u16()? as usize;
    let comment_len = r.u16()? as usize;
    let disk = r.u16()?;
    r.skip(6)?; // internal and external attributes
    let header_offset = r.u32()?;
    if disk != 0 || header_offset == ZIP64_U32 {
        return Err(damaged("split or zip64 entry"));
    }
    if name_len > MAX_NAME_LEN {
        return Err(damaged("entry name too long"));
    }
    let record_end = start + CENTRAL_LEN + name_len + extra_len + comment_len;
    if record_end > directory.end {
        return Err(damaged("central directory record out of range"));
    }
    budget.charge(name_len, "zip directory")?;
    let name: Box<[u8]> = r.take(name_len)?.into();
    r.pos = record_end; // skip extra field and comment, unread
    Ok(Entry {
        name,
        method,
        crc,
        header: header_offset as usize,
        compressed: compressed as usize,
        data: 0..0, // set by `locate_data`
        size: size as usize,
    })
}

/// Check an entry's local header and work out where its data really starts
/// (after the local name and extra field, whose lengths can differ from the
/// directory's). The data must end before the central directory.
fn locate_data(bytes: &[u8], entry: &mut Entry, directory_start: usize) -> Result<(), Error> {
    let header = entry.header;
    // (`header < directory_start <= bytes.len()` once this passes, so adding
    // the header and name lengths can't overflow. The adds after that use
    // `checked_add`: `compressed` comes straight from the file, and checking
    // `extra_len` too costs nothing.)
    if header >= directory_start || directory_start - header < LOCAL_LEN {
        return Err(damaged("entry out of range"));
    }
    let mut r = Cursor::at(bytes, header);
    if r.u32()? != LOCAL_SIGNATURE {
        return Err(damaged("bad local header"));
    }
    r.skip(4)?; // version, flags
    let method = r.u16()?;
    r.skip(16)?; // time, date, CRC, sizes (the directory's are authoritative)
    let name_len = r.u16()? as usize;
    let extra_len = r.u16()? as usize;
    if method != entry.method_code() {
        return Err(damaged("local header disagrees with the directory"));
    }
    if r.take(name_len)? != &*entry.name {
        return Err(damaged("local header name disagrees with the directory"));
    }
    let data_end = (header + LOCAL_LEN + name_len)
        .checked_add(extra_len)
        .and_then(|data_start| data_start.checked_add(entry.compressed))
        .filter(|&e| e <= directory_start)
        .ok_or_else(|| damaged("entry data out of range"))?;
    entry.data = data_end - entry.compressed..data_end;
    Ok(())
}

impl Entry {
    fn method_code(&self) -> u16 {
        self.method.code()
    }
}

/// Bounds-checked little-endian reading at a position in a byte slice.
struct Cursor<'a> {
    bytes: &'a [u8],
    pos: usize,
}

impl<'a> Cursor<'a> {
    fn at(bytes: &'a [u8], pos: usize) -> Self {
        Self { bytes, pos }
    }

    fn take(&mut self, n: usize) -> Result<&'a [u8], Error> {
        let end = self
            .pos
            .checked_add(n)
            .ok_or_else(|| damaged("truncated"))?;
        let slice = self
            .bytes
            .get(self.pos..end)
            .ok_or_else(|| damaged("truncated"))?;
        self.pos = end;
        Ok(slice)
    }

    fn skip(&mut self, n: usize) -> Result<(), Error> {
        self.take(n).map(|_| ())
    }

    fn u16(&mut self) -> Result<u16, Error> {
        let b = self.take(2)?;
        Ok(u16::from_le_bytes([b[0], b[1]]))
    }

    fn u32(&mut self) -> Result<u32, Error> {
        let b = self.take(4)?;
        Ok(u32::from_le_bytes([b[0], b[1], b[2], b[3]]))
    }
}

#[cfg(test)]
mod tests;
