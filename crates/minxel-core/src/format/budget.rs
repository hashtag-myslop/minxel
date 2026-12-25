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
//! Also charged: the parsed manifest (at twice its text plus a fixed amount;
//! the manifest is capped at ~1.6 MiB, the most the engine can ever write, and
//! is parsed without buffering, with its lists cut off at their limits), and
//! growing lists in full while they're copied to a bigger block. The zip
//! library's index of entries isn't charged; instead the number of entries
//! is capped (4096, counted straight from the file's bytes) before it's built.
//! Names in history are length-checked before they're copied.
//!
//! What remains uncounted: a few KB of fixed overhead (small structs, the zip
//! index of a valid file) and allocator rounding. Tests measure real peak
//! memory with a counting allocator under budgets from 1 to 64 MiB to keep
//! this honest. Note the budget limits memory, not time: a document with many
//! large layers still takes a while to decode.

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
                "too large to open safely ({what} would exceed the {} MiB limit)",
                self.limit >> 20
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
