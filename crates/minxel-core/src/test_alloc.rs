//! A test-only memory allocator that counts bytes, so tests can check real
//! memory use, not just results. (Compiled only for `cargo test`; the engine
//! itself uses the normal allocator.)
//!
//! Rust lets a program replace its global allocator: every `Box`, `Vec` and
//! `String` asks it for memory. This one forwards each request to the system
//! allocator and keeps a running tally *per thread*: tests run on parallel
//! threads, and each test should only see its own allocations.
//!
//! `unsafe` appears because allocators deal in raw memory. The compiler can't
//! check that code, so the author promises it's correct. Here every unsafe
//! call simply forwards the exact arguments it was given to `System`.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;

struct Counting;

thread_local! {
    // `const` initializers mean no allocation happens when these are first
    // touched. Essential, because they're touched from inside the allocator.
    static LIVE: Cell<usize> = const { Cell::new(0) };
    static PEAK: Cell<usize> = const { Cell::new(0) };
}

fn grew(bytes: usize) {
    // `try_with` fails (harmlessly) during thread shutdown, when thread-local
    // storage is being torn down; those allocations just go uncounted.
    let _ = LIVE.try_with(|live| {
        let now = live.get() + bytes;
        live.set(now);
        let _ = PEAK.try_with(|peak| peak.set(peak.get().max(now)));
    });
}

fn shrank(bytes: usize) {
    let _ = LIVE.try_with(|live| live.set(live.get().saturating_sub(bytes)));
}

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let ptr = unsafe { System.alloc(layout) };
        if !ptr.is_null() {
            grew(layout.size());
        }
        ptr
    }

    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        let ptr = unsafe { System.alloc_zeroed(layout) };
        if !ptr.is_null() {
            grew(layout.size());
        }
        ptr
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) };
        shrank(layout.size());
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let new = unsafe { System.realloc(ptr, layout, new_size) };
        if !new.is_null() {
            // Count the worst case: old and new blocks briefly both exist
            // while the contents are copied.
            grew(new_size);
            shrank(layout.size());
        }
        new
    }
}

#[global_allocator]
static ALLOCATOR: Counting = Counting;

/// Run `f` and return its result with the most memory it had allocated at
/// any one moment (beyond what was already allocated before it started).
pub fn peak_during<R>(f: impl FnOnce() -> R) -> (R, usize) {
    let base = LIVE.with(Cell::get);
    PEAK.with(|peak| peak.set(base));
    let result = f();
    let peak = PEAK.with(Cell::get);
    (result, peak.saturating_sub(base))
}
