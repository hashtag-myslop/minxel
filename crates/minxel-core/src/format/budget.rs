//! A memory budget for loading files.
//!
//! A small file can describe a lot of data: compression shrinks repetitive
//! pixels enormously, and counts in the file can claim anything. Validation
//! catches *inconsistent* files, but a consistent file can still be huge, and
//! in WebAssembly running out of memory doesn't return an error: it aborts
//! the whole engine instance.
//!
//! So loading charges every large allocation to a `Budget` **before** making
//! it. Going over the budget is an ordinary `InvalidFile` error ("too large to
//! open safely"), never a crash. The budget doesn't track every byte, only the
//! allocations whose size a file controls: zip entries, pixel buffers, tiles,
//! tile tables and history entries.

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
    }
}
