//! Everything that can go wrong when calling the engine.
//!
//! Rust has no exceptions. Functions that can fail return `Result<T, Error>`,
//! and the caller must handle the error case. The `?` operator is shorthand for
//! "if this is an error, return it from the current function".

use std::fmt;

use crate::document::{MAX_LAYERS, MAX_NAME_BYTES};
use crate::format::{MAX_EXPORT_PIXELS, MAX_EXPORT_SCALE};
use crate::layer::{LayerId, Lock};

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Error {
    /// Canvas width or height is zero or above `document::MAX_DIMENSION`.
    InvalidSize {
        width: u32,
        height: u32,
    },
    /// All 255 palette slots are in use. Removed colors keep their slots, so
    /// this can happen with fewer than 255 colors listed. `listed` says how
    /// many are.
    PaletteFull {
        listed: usize,
    },
    /// The palette index isn't usable here (doesn't exist, is unlisted, or is
    /// the reserved transparent index where a color was required).
    NoSuchColor(u8),
    NoSuchLayer(LayerId),
    /// A document must always have at least one layer.
    LastLayer,
    /// A layer position past the end of the layer list.
    InvalidPosition(usize),
    /// A coordinate so far off-canvas it's almost certainly a bug, rejected to
    /// avoid drawing a near-endless line.
    CoordinateOutOfRange,
    /// A stroke is in progress, and this operation has to wait until it ends.
    EditInProgress,
    /// Pixels can only be changed between `begin_edit` and `end_edit`.
    NoEditInProgress,
    /// The document already has `document::MAX_LAYERS` layers.
    TooManyLayers,
    /// Splitting the layer by color would take more memory than
    /// `document::MAX_SPLIT_TILES` tiles: a layer with many colors in every
    /// tile (a noisy or dithered one) makes a full tile per color per tile.
    SplitTooBig,
    /// A layer name longer than `document::MAX_NAME_BYTES` bytes.
    NameTooLong,
    /// Every layer id has been used. (Practically unreachable: ids are
    /// 32-bit, and only a file claiming to be near the limit gets here.)
    LayerIdsExhausted,
    /// A brush description with unusable values. The message says which.
    InvalidBrush(String),
    /// A fill asked to close gaps wider than `flood::MAX_FILL_GAP`.
    InvalidGapSize(u32),
    /// A fill seeing reference layers, or colorize, with none visible to see.
    NoReferenceLayers,
    /// Colorize asked to merge specks bigger than `colorize::MAX_SPECK`.
    InvalidSpeckSize(u32),
    /// Colorize found no palette color to give an area (an empty palette).
    NoColorsToFill,
    /// A colorize step with no session on (no working layers).
    NoColorizeSession,
    /// Starting colorize with a session already on.
    ColorizeInProgress,
    /// Deleting, splitting, duplicating or merging (either side of a merge
    /// down) one of colorize's working layers: they go together, by
    /// applying or cancelling.
    WorkingLayer,
    /// A pixel edit (drawing, erasing, a fill) with a layer group selected:
    /// a group holds layers but has no pixels of its own. Says which action.
    GroupSelected(LayerAction),
    /// An action only a layer of pixels takes, asked of a group (making it
    /// a reference layer, splitting it by color).
    IsGroup,
    /// An action only a group takes (ungrouping, folding), asked of a layer.
    NotAGroup,
    /// Putting a group in a group, or a layer in a group into a new one:
    /// groups go one level deep (owner, 2026-12-29).
    GroupInGroup,
    /// Merging down onto a group: merge into it by moving the layer in, or
    /// merge the group itself into one layer.
    LayerBelowIsGroup,
    /// Merging a group with a hidden layer in it: the merge would change
    /// what can't be seen (the hidden-layer rule).
    HiddenInGroup,
    /// Merging a group with no layers in it: nothing to merge.
    EmptyGroup,
    /// Merging down the bottom layer (of the drawing, or of its group):
    /// there's nothing below to merge into.
    NoLayerBelow,
    /// Merging down onto a hidden layer: it would change what can't be
    /// seen (the hidden-layer rule, as for `LayerHidden`).
    LayerBelowHidden,
    /// Merging down onto a locked layer (fully or alpha): the merge paints
    /// on it. Says which lock, for the message.
    LayerBelowLocked(Lock),
    /// A pen sample holding NaN or infinity. (Finite values out of range
    /// are clamped instead.)
    InvalidSample,
    /// Stroke input arrived with no stroke in progress.
    NoStrokeInProgress,
    /// The active layer is hidden, so it can't change: not by drawing, not
    /// by undo or redo. A user shouldn't be able to act by accident on what
    /// they can't see (owner, 2026-12-27); showing it allows it all again.
    /// Says which action was refused, for the message. (Hiding the layer
    /// mid-stroke is refused with `EditInProgress`.)
    LayerHidden(LayerAction),
    /// The active layer's lock refuses the action: anything that changes
    /// its pixels, for a full lock; erasing, or an undo or redo that would
    /// add or remove paint, for an alpha lock (`Lock`). Says which action
    /// and which lock, for the message. (Changing the lock of the layer
    /// being drawn on is refused with `EditInProgress`.)
    LayerLocked(LayerAction, Lock),
    /// `end_edit`, `set_pixel` or `draw_line` was called while a brush
    /// stroke is in progress. End it with `end_stroke`, which paints the
    /// rest of the stroke first; a stroke's pixels come only from its samples.
    StrokeInProgress,
    /// Asked for during a transform, whose edit only `commit_transform` or
    /// `cancel_transform` ends: `end_edit`, a pixel edit, a fill, or
    /// anything else that waits for edits to end (where a stroke gets
    /// `EditInProgress`).
    TransformInProgress,
    /// `set_transform`, `commit_transform` or `cancel_transform` with no
    /// transform in progress.
    NoTransform,
    /// A transform map that isn't finite numbers, or squashes the pixels
    /// flat (no inverse).
    InvalidTransform,
    /// A transform with nothing selected, of a layer with nothing on it.
    NothingToTransform,
    /// A file couldn't be loaded: not a `.minxel` file, damaged, made by a
    /// newer minxel, or internally inconsistent. The message says which.
    InvalidFile(String),
    /// A palette file couldn't be read (`palette_file::read_palette`): not
    /// a palette format minxel knows, damaged, or with no colors or more
    /// than a palette holds. The message says which.
    InvalidPaletteFile(String),
    /// `Document::swap_palette` was handed a palette or a mapping it can't
    /// use. The message says which.
    InvalidSwap(String),
    /// A palette swap needs `needed` new palette slots and only `free` are
    /// left (`Document::swap_palette`: removed colors keep their slots).
    SwapNeedsSlots {
        needed: usize,
        free: usize,
    },
    /// `export_png` was asked for a scale outside 1 to `MAX_EXPORT_SCALE`,
    /// or one making the image bigger than `MAX_EXPORT_PIXELS` (so which
    /// scales work depends on the canvas size).
    InvalidExportScale {
        scale: u32,
    },
    /// Saving failed inside an encoder. Shouldn't happen; reported rather
    /// than panicking.
    SaveFailed(String),
}

// `Display` is the human-readable message, shown when the error reaches JS.
impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Error::InvalidSize { width, height } => {
                write!(f, "invalid canvas size {width}×{height}")
            }
            Error::PaletteFull { listed: 255 } => write!(f, "the palette is full (255 colors)"),
            Error::PaletteFull { listed } => write!(
                f,
                "no free palette slots: {listed} colors listed, the rest held by removed colors"
            ),
            Error::SwapNeedsSlots { needed, free } => write!(
                f,
                "no room in the palette for this swap: it needs {needed} new slots, and {free} are free (removed colors keep theirs)"
            ),
            Error::NoSuchColor(i) => write!(f, "no usable palette color at index {i}"),
            Error::NoSuchLayer(id) => write!(f, "no layer with id {}", id.0),
            Error::LastLayer => write!(f, "can't delete the last layer"),
            Error::InvalidPosition(p) => write!(f, "invalid layer position {p}"),
            Error::CoordinateOutOfRange => write!(f, "coordinate out of range"),
            Error::EditInProgress => write!(f, "an edit is in progress"),
            Error::NoEditInProgress => write!(f, "no edit in progress (call begin_edit first)"),
            Error::TooManyLayers => write!(f, "too many layers (the limit is {MAX_LAYERS})"),
            Error::NameTooLong => write!(
                f,
                "layer name too long (the limit is {MAX_NAME_BYTES} bytes)"
            ),
            Error::LayerIdsExhausted => write!(f, "no more layer ids available"),
            Error::SplitTooBig => write!(
                f,
                "too many colors to split: the pieces would take too much memory"
            ),
            Error::InvalidBrush(why) => write!(f, "invalid brush: {why}"),
            Error::NoReferenceLayers => write!(
                f,
                "no visible reference layers: mark the lineart as a reference layer first"
            ),
            Error::InvalidSpeckSize(size) => write!(
                f,
                "invalid speck size {size} (at most {})",
                crate::colorize::MAX_SPECK
            ),
            Error::NoColorsToFill => write!(f, "no palette colors to fill with"),
            Error::NoColorizeSession => write!(f, "colorize isn't on (no colorize layers)"),
            Error::ColorizeInProgress => {
                write!(f, "colorize is already on: apply or cancel it first")
            }
            Error::WorkingLayer => write!(
                f,
                "a colorize layer: it goes when colorize is applied or cancelled"
            ),
            Error::GroupSelected(action) => write!(
                f,
                "can't {}, a group is selected: select a layer in it",
                action.verb()
            ),
            Error::IsGroup => write!(f, "that's a group: select a layer in it"),
            Error::NotAGroup => write!(f, "that's a layer, not a group"),
            Error::GroupInGroup => write!(f, "groups can't go inside groups"),
            Error::LayerBelowIsGroup => write!(f, "can't merge down onto a group"),
            Error::HiddenInGroup => write!(f, "can't merge the group, a layer in it is hidden"),
            Error::EmptyGroup => write!(f, "nothing to merge, the group is empty"),
            Error::NoLayerBelow => write!(f, "can't merge down, there's no layer below"),
            Error::LayerBelowHidden => write!(f, "can't merge down, the layer below is hidden"),
            Error::LayerBelowLocked(Lock::Alpha) => {
                write!(f, "can't merge down, the layer below is alpha-locked")
            }
            Error::LayerBelowLocked(_) => write!(f, "can't merge down, the layer below is locked"),
            Error::InvalidGapSize(gap) => write!(
                f,
                "invalid gap size {gap} (at most {})",
                crate::flood::MAX_FILL_GAP
            ),
            Error::InvalidSample => write!(f, "invalid pen sample (not a finite number)"),
            Error::NoStrokeInProgress => {
                write!(f, "no stroke in progress (call begin_stroke first)")
            }
            // Users see this one (the app shows engine errors as they are),
            // in the owner's form: "can't [action], selected layer is hidden".
            Error::LayerHidden(action) => {
                write!(f, "can't {}, selected layer is hidden", action.verb())
            }
            // Users see these too, in the same form.
            Error::LayerLocked(action, Lock::Alpha) => match action {
                LayerAction::Undo | LayerAction::Redo => write!(
                    f,
                    "can't {}, it would add or remove paint on an alpha-locked layer",
                    action.verb()
                ),
                _ => write!(f, "can't {}, selected layer is alpha-locked", action.verb()),
            },
            Error::LayerLocked(action, _) => {
                write!(f, "can't {}, selected layer is locked", action.verb())
            }
            Error::StrokeInProgress => {
                write!(
                    f,
                    "a brush stroke is in progress (finish it with end_stroke)"
                )
            }
            Error::TransformInProgress => {
                write!(f, "a transform is in progress: finish or cancel it first")
            }
            Error::NoTransform => {
                write!(f, "no transform in progress (call begin_transform first)")
            }
            Error::InvalidTransform => {
                write!(f, "invalid transform: squashed flat, or not a number")
            }
            Error::NothingToTransform => {
                write!(f, "nothing to transform: the selected layer is empty")
            }
            Error::InvalidFile(why) => write!(f, "can't open file: {why}"),
            Error::InvalidPaletteFile(why) => write!(f, "can't read palette: {why}"),
            Error::InvalidSwap(why) => write!(f, "can't swap palettes: {why}"),
            Error::InvalidExportScale { scale } => write!(
                f,
                "can't export at {scale}×: the scale must be 1 to {MAX_EXPORT_SCALE} and the image at most {MAX_EXPORT_PIXELS} pixels"
            ),
            Error::SaveFailed(why) => write!(f, "saving failed: {why}"),
        }
    }
}

impl std::error::Error for Error {}

/// What was refused on a hidden or locked layer (`Error::LayerHidden`,
/// `Error::LayerLocked`), named as the
/// user would: the tool or command they tried.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum LayerAction {
    /// A brush stroke in a color, or any other pixel edit.
    Draw,
    /// A brush stroke with palette index 0 (transparent).
    Erase,
    Undo,
    Redo,
    /// Merging the selected layer down onto the one below.
    MergeDown,
    /// Moving, scaling, rotating or flipping (`Document::begin_transform`).
    Transform,
}

impl LayerAction {
    /// The word for the message: "can't draw", "can't undo"…
    pub fn verb(self) -> &'static str {
        match self {
            LayerAction::Draw => "draw",
            LayerAction::Erase => "erase",
            LayerAction::Undo => "undo",
            LayerAction::Redo => "redo",
            LayerAction::MergeDown => "merge down",
            LayerAction::Transform => "transform",
        }
    }
}
