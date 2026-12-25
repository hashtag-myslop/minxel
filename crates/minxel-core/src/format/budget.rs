//! A memory budget for loading files.
//!
//! A small file can describe a lot of data: compression shrinks repetitive
//! pixels enormously, and counts in the file can claim anything. Validation
//! catches *inconsistent* files, but a consistent file can still be huge, and
//! in WebAssembly running out of memory doesn't return an error: it aborts
//! the whole engine instance.
//!
//! So loading charges the allocations whose size a file controls to a
//! `Budget` **before** making them, at their real size: zip entries, decoded
//! pixels, painted tiles, tile tables, and history lists as they grow.
//! Temporary buffers are released again once freed, so the budget bounds the
//! load's *peak* memory. Going over is an ordinary `InvalidFile` error ("too
//! large to open safely"), never a crash.
//!
//! Also charged: the zip entry index (minxel reads the container itself;
//! see `container`), the parsed manifest (at 4× its text plus a fixed
//! amount; the manifest is capped at ~1.6 MiB, the most the engine can ever
//! write, and is parsed without buffering, its lists cut off at their
//! limits), and growing lists in full while they're copied to a bigger
//! block. Names in history are length-checked before they're copied.
//!
//! What remains uncounted: ~48 KB of fixed working state (the DEFLATE
//! decoder's 32 KB window plus its state) and allocator rounding. A test
//! sweeps budgets in fine steps over engine-made documents and crafted
//! files, measuring real peak memory with a counting allocator, to keep this
//! honest. Note the
//! budget limits memory, not time: a document with many large layers still
//! takes a while to decode.

use crate::error::Error;

/// The default limit on what one load may allocate: 1 GiB. Generous for real
/// documents, and below what a browser tab can usually give WebAssembly.
/// Hosts with other constraints can pick their own
/// (`Document::from_bytes_with_budget`).
pub const DEFAULT_LOAD_BUDGET: usize = 1 << 30;

pub(crate) struct Budget {
    remaining: usize,
    limit: usize,
}

impl Budget {
    pub(crate) fn new(limit: usize) -> Self {
        Self {
            remaining: limit,
            limit,
        }
    }

    /// Claim `bytes` for something about to be allocated, or fail if that
    /// would exceed the budget. `what` names it for the error message.
    pub(crate) fn charge(&mut self, bytes: usize, what: &str) -> Result<(), Error> {
        if bytes > self.remaining {
            return Err(Error::InvalidFile(format!(
                "too large to open safely ({what} would exceed the {} limit)",
                human_size(self.limit)
            )));
        }
        self.remaining -= bytes;
        Ok(())
    }

    /// Give back bytes charged for something that has now been freed.
    pub(crate) fn release(&mut self, bytes: usize) {
        self.remaining = (self.remaining + bytes).min(self.limit);
    }

    #[cfg(test)]
    pub(crate) fn remaining(&self) -> usize {
        self.remaining
    }
}

/// "512 KiB", "64 MiB": readable sizes for error messages.
fn human_size(bytes: usize) -> String {
    if bytes >= 1 << 20 {
        format!("{} MiB", bytes >> 20)
    } else {
        format!("{} KiB", bytes >> 10)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn charges_until_exhausted() {
        let mut b = Budget::new(100);
        b.charge(60, "a").unwrap();
        assert_eq!(b.remaining(), 40);
        assert!(
            b.charge(41, "b")
                .unwrap_err()
                .to_string()
                .contains("too large")
        );
        b.charge(40, "c").unwrap(); // exactly the rest is fine
        b.release(70);
        assert_eq!(b.remaining(), 70);
        b.release(1000); // never more than the limit
        assert_eq!(b.remaining(), 100);
    }
}
