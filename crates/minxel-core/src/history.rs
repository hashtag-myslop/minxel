//! Generic undo/redo stacks, shared by every history chain.
//!
//! ## The trick: entries that turn into their own inverse
//!
//! A typical undo system stores "before" and "after" for each action. We store
//! only one side and use [`Revert`]: applying an entry changes the state *and*
//! changes the entry into the action that would undo what just happened.
//!
//! For example, a palette entry holds "slot 3 was red". Applying it swaps red
//! back into slot 3, and the entry now holds whatever slot 3 contained a moment
//! ago ("slot 3 was blue"). That's exactly the redo entry. So:
//!
//! - **undo** = pop from the undo stack, apply, push onto the redo stack
//! - **redo** = pop from the redo stack, apply, push onto the undo stack
//! - **performing a new action** = build the forward entry, apply it, push the
//!   result (now its inverse) onto the undo stack
//!
//! One code path does all three, so they can't drift out of sync, and each entry
//! stores half the data.

/// A change that can be applied to a state of type `S`. Applying it must leave
/// `self` describing the change that would restore the previous state.
pub trait Revert<S> {
    fn revert(&mut self, state: &mut S);
}

/// One history chain: an undo stack and a redo stack of entries of type `E`.
#[derive(Debug)]
pub struct History<E> {
    undo: Vec<E>,
    redo: Vec<E>,
}

// Written by hand because `#[derive(Default)]` would require `E: Default`,
// which entries don't need to be.
impl<E> Default for History<E> {
    fn default() -> Self {
        Self {
            undo: Vec::new(),
            redo: Vec::new(),
        }
    }
}

impl<E> History<E> {
    /// Record an entry that has already been applied. Discards redo history:
    /// once you do something new, the undone future is gone.
    pub fn push(&mut self, entry: E) {
        self.undo.push(entry);
        self.redo.clear();
    }

    /// Apply a forward change to `state` and record its inverse.
    pub fn perform<S>(&mut self, mut entry: E, state: &mut S)
    where
        E: Revert<S>,
    {
        entry.revert(state);
        self.push(entry);
    }

    /// Undo the most recent entry. Returns `false` if there was nothing to undo.
    pub fn undo<S>(&mut self, state: &mut S) -> bool
    where
        E: Revert<S>,
    {
        Self::step(&mut self.undo, &mut self.redo, state)
    }

    /// Redo the most recently undone entry. Returns `false` if there was none.
    pub fn redo<S>(&mut self, state: &mut S) -> bool
    where
        E: Revert<S>,
    {
        Self::step(&mut self.redo, &mut self.undo, state)
    }

    /// Shared body of undo and redo: move one entry from `from` to `to`,
    /// applying it on the way.
    fn step<S>(from: &mut Vec<E>, to: &mut Vec<E>, state: &mut S) -> bool
    where
        E: Revert<S>,
    {
        let Some(mut entry) = from.pop() else {
            return false;
        };
        entry.revert(state);
        to.push(entry);
        true
    }

    /// Rebuild a history from its stacks (oldest entry first). Used when
    /// loading a saved document.
    pub(crate) fn from_stacks(undo: Vec<E>, redo: Vec<E>) -> Self {
        Self { undo, redo }
    }

    /// The undo and redo stacks, oldest entry first. Used when saving.
    /// The newest undo entry, to add to it (a transform's selection, once
    /// its edit is recorded: `Layer::set_newest_selection`).
    pub(crate) fn newest_mut(&mut self) -> Option<&mut E> {
        self.undo.last_mut()
    }

    pub(crate) fn stacks(&self) -> (&[E], &[E]) {
        (&self.undo, &self.redo)
    }

    /// The entry the next undo (or, with `undo` false, redo) would apply,
    /// if any: for checking a step before taking it (an alpha-locked
    /// layer's, which mustn't add or remove paint).
    pub fn next(&self, undo: bool) -> Option<&E> {
        if undo {
            self.undo.last()
        } else {
            self.redo.last()
        }
    }

    /// (number of undo entries, number of redo entries)
    pub fn lens(&self) -> (usize, usize) {
        (self.undo.len(), self.redo.len())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A toy entry for testing: "the value was N". Applying swaps it in.
    struct WasValue(i32);

    impl Revert<i32> for WasValue {
        fn revert(&mut self, state: &mut i32) {
            std::mem::swap(state, &mut self.0);
        }
    }

    #[test]
    fn undo_and_redo_restore_values() {
        let mut state = 0;
        let mut h = History::default();
        h.perform(WasValue(1), &mut state); // set to 1
        h.perform(WasValue(2), &mut state); // set to 2
        assert_eq!(state, 2);

        assert!(h.undo(&mut state));
        assert_eq!(state, 1);
        assert!(h.undo(&mut state));
        assert_eq!(state, 0);
        assert!(!h.undo(&mut state)); // nothing left
        assert_eq!(state, 0);

        assert!(h.redo(&mut state));
        assert_eq!(state, 1);
        assert!(h.redo(&mut state));
        assert_eq!(state, 2);
        assert!(!h.redo(&mut state));
    }

    #[test]
    fn new_action_discards_redo() {
        let mut state = 0;
        let mut h = History::default();
        h.perform(WasValue(1), &mut state);
        h.undo(&mut state);
        assert_eq!(h.lens(), (0, 1));
        h.perform(WasValue(5), &mut state);
        assert_eq!(h.lens(), (1, 0));
    }
}
