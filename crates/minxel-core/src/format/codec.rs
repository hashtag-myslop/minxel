//! A tiny binary reader/writer for the history section of `.minxel` files.
//!
//! Integers are written as **LEB128 varints**: 7 bits per byte, with the top
//! bit meaning "more bytes follow". Small numbers (most counts and indices)
//! take one byte, while large ones still fit. Strings are a varint byte
//! length followed by UTF-8.
//!
//! The reader treats its input as untrusted. A file can be truncated,
//! corrupted or crafted, so every read checks bounds and returns an error
//! instead of panicking. A panic in WebAssembly would take down the whole
//! engine instance.

use std::io::Write;

use crate::error::Error;
use crate::raster::TILE_AREA;

/// Writes values to any `std::io::Write` destination (a file, a zip entry,
/// a `Vec<u8>`).
///
/// Output is gathered in a small buffer and passed on every `FLUSH_AT` bytes,
/// so a large history streams straight into the zip compressor instead of
/// first being built whole in memory, which roughly halves peak memory during
/// a save. Write errors are remembered and reported once by `finish`, so each
/// write call stays simple.
pub(crate) struct Writer<W: Write> {
    out: W,
    buf: Vec<u8>,
    error: Option<std::io::Error>,
}

/// Pass buffered output on once it reaches this many bytes (64 KiB).
///
/// Note: the compressor's output depends slightly on how its input is split
/// into chunks, so this value is part of "the same document always produces
/// the same bytes". Changing it changes every saved file's bytes (not their
/// contents), so don't change it casually.
const FLUSH_AT: usize = 1 << 16;

impl<W: Write> Writer<W> {
    pub(crate) fn new(out: W) -> Self {
        Self {
            out,
            buf: Vec::with_capacity(FLUSH_AT + TILE_AREA),
            error: None,
        }
    }

    /// Flush what's buffered and return the destination, or the first write
    /// error that occurred.
    pub(crate) fn finish(mut self) -> std::io::Result<W> {
        self.flush();
        match self.error.take() {
            Some(e) => Err(e),
            None => Ok(self.out),
        }
    }

    fn flush(&mut self) {
        if self.error.is_none()
            && let Err(e) = self.out.write_all(&self.buf)
        {
            self.error = Some(e);
        }
        self.buf.clear();
    }

    /// Every write ends here: append, and pass the buffer on when it's full.
    fn push(&mut self, bytes: &[u8]) {
        self.buf.extend_from_slice(bytes);
        if self.buf.len() >= FLUSH_AT {
            self.flush();
        }
    }

    pub(crate) fn u8(&mut self, value: u8) {
        self.push(&[value]);
    }

    pub(crate) fn bool(&mut self, value: bool) {
        self.u8(value as u8);
    }

    /// LEB128: emit 7 bits at a time, low bits first, setting the top bit on
    /// every byte except the last.
    pub(crate) fn varint(&mut self, mut value: u64) {
        let mut bytes = [0u8; 10];
        let mut n = 0;
        loop {
            let byte = (value & 0x7f) as u8;
            value >>= 7;
            if value == 0 {
                bytes[n] = byte;
                n += 1;
                break;
            }
            bytes[n] = byte | 0x80;
            n += 1;
        }
        self.push(&bytes[..n]);
    }

    /// Convenience for counts and indices, which are `usize` in Rust.
    pub(crate) fn len(&mut self, value: usize) {
        self.varint(value as u64);
    }

    pub(crate) fn raw(&mut self, bytes: &[u8]) {
        self.push(bytes);
    }

    pub(crate) fn str(&mut self, s: &str) {
        self.len(s.len());
        self.raw(s.as_bytes());
    }
}

/// Reads a byte buffer front to back.
pub(crate) struct Reader<'a> {
    data: &'a [u8],
    pos: usize,
}

/// Shorthand for the errors a malformed history section produces.
fn bad(what: &str) -> Error {
    Error::InvalidFile(format!("history: {what}"))
}

impl<'a> Reader<'a> {
    pub(crate) fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0 }
    }

    /// Fail unless every byte was consumed. Trailing garbage means the file
    /// isn't what it claims to be.
    pub(crate) fn finish(&self) -> Result<(), Error> {
        if self.pos == self.data.len() {
            Ok(())
        } else {
            Err(bad("unexpected trailing data"))
        }
    }

    /// Bytes not yet read.
    pub(crate) fn remaining(&self) -> usize {
        self.data.len() - self.pos
    }

    pub(crate) fn u8(&mut self) -> Result<u8, Error> {
        let byte = *self
            .data
            .get(self.pos)
            .ok_or_else(|| bad("unexpected end"))?;
        self.pos += 1;
        Ok(byte)
    }

    pub(crate) fn bool(&mut self) -> Result<bool, Error> {
        match self.u8()? {
            0 => Ok(false),
            1 => Ok(true),
            _ => Err(bad("invalid boolean")),
        }
    }

    pub(crate) fn varint(&mut self) -> Result<u64, Error> {
        let mut value: u64 = 0;
        // A u64 needs at most 10 groups of 7 bits.
        for shift in (0..64).step_by(7) {
            let byte = self.u8()?;
            let bits = (byte & 0x7f) as u64;
            // In the 10th byte, only the lowest bit still fits in 64 bits.
            if shift == 63 && bits > 1 {
                return Err(bad("number too large"));
            }
            value |= bits << shift;
            if byte & 0x80 == 0 {
                return Ok(value);
            }
        }
        Err(bad("number too long"))
    }

    /// A count or index, rejected if above `max`. Callers pass a tight bound
    /// (e.g. the number of tiles), so absurd values can't trigger huge
    /// allocations or out-of-range indexing later.
    pub(crate) fn len(&mut self, max: usize) -> Result<usize, Error> {
        let value = self.varint()?;
        if value > max as u64 {
            return Err(bad("count or index out of range"));
        }
        Ok(value as usize)
    }

    pub(crate) fn raw(&mut self, n: usize) -> Result<&'a [u8], Error> {
        let end = self
            .pos
            .checked_add(n)
            .ok_or_else(|| bad("unexpected end"))?;
        let bytes = self
            .data
            .get(self.pos..end)
            .ok_or_else(|| bad("unexpected end"))?;
        self.pos = end;
        Ok(bytes)
    }

    /// A string of at most `max` bytes. The length is checked *before*
    /// anything is copied, so a forged length can't trigger a big allocation.
    pub(crate) fn str(&mut self, max: usize) -> Result<String, Error> {
        let len = self.varint()?;
        if len > max as u64 {
            return Err(bad(&format!("text longer than {max} bytes")));
        }
        let bytes = self.raw(len as usize)?;
        String::from_utf8(bytes.to_vec()).map_err(|_| bad("invalid text"))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_values() {
        let mut w = Writer::new(Vec::new());
        for v in [0u64, 1, 127, 128, 300, u32::MAX as u64, u64::MAX] {
            w.varint(v);
        }
        w.str("layer ✏️");
        w.bool(true);
        let bytes = w.finish().unwrap();
        let mut r = Reader::new(&bytes);
        for v in [0u64, 1, 127, 128, 300, u32::MAX as u64, u64::MAX] {
            assert_eq!(r.varint().unwrap(), v);
        }
        assert_eq!(r.str(64).unwrap(), "layer ✏️");
        assert!(r.bool().unwrap());
        r.finish().unwrap();
    }

    #[test]
    fn small_numbers_take_one_byte() {
        let mut w = Writer::new(Vec::new());
        w.varint(127);
        assert_eq!(w.finish().unwrap(), vec![127]);
    }

    #[test]
    fn streams_large_output_in_chunks() {
        // More than one flush's worth must arrive intact and in order.
        let mut w = Writer::new(Vec::new());
        for i in 0..100_000u32 {
            w.varint(i as u64);
        }
        let bytes = w.finish().unwrap();
        let mut r = Reader::new(&bytes);
        for i in 0..100_000u64 {
            assert_eq!(r.varint().unwrap(), i);
        }
        r.finish().unwrap();
    }

    #[test]
    fn rejects_malformed_input() {
        assert!(Reader::new(&[]).u8().is_err()); // truncated
        assert!(Reader::new(&[0x80]).varint().is_err()); // varint cut short
        assert!(Reader::new(&[0xff; 11]).varint().is_err()); // too long
        assert!(Reader::new(&[2]).bool().is_err()); // not 0 or 1
        assert!(Reader::new(&[5]).len(4).is_err()); // above the bound
        assert!(Reader::new(&[3, b'a']).str(8).is_err()); // string past the end
        assert!(Reader::new(&[3, b'a', b'b', b'c']).str(2).is_err()); // over the limit
        assert!(Reader::new(&[1]).finish().is_err()); // trailing data
    }
}
