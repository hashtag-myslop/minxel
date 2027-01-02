# minxel UI design

Living document, like `architecture.md`: what the UI looks like, where
things go, and why. Status legend: **Decided** · **Proposed** · **Open**.

The **mockup** (`apps/web/mockup.html`, at `/mockup.html` on the dev server)
shows the proposals below on screen. It draws nothing: panels open, swatches
select, sliders slide, and editing a swatch recolors the stand-in drawing.

## 1. Where the look comes from

The visual language comes from the owner's earlier projects, minxel (2022–23)
and Paintbunny; the layout and interaction model borrow mostly from
Procreate.

What carries over (Proposed):

| From       | Cue                                                                                                                 |
| ---------- | ------------------------------------------------------------------------------------------------------------------- |
| both       | **Monospace type** (Courier), **lowercase** labels ("brushes", "layers", "edit color")                              |
| minxel     | The **"minxel."** wordmark: bold, with its period                                                                   |
| minxel     | **Light neutral grays** (#dcdcdc / #f5f5f5) and a **checkerboard** backdrop                                         |
| minxel     | **One accent pair:** slate (#464656) buttons with pale-blue (#c4d9ff) glyphs, swapped when active                   |
| both       | **Translucent panels** with a soft drop shadow (`0 0 1.4mm`)                                                        |
| minxel     | **Big plain square swatches**: the color is the button, nothing around it                                           |
| both       | **Chunky round black slider thumbs** on thin tracks; Paintbunny's **pill tracks** for color sliders                 |
| minxel     | **Pin / unpin** to keep a panel open (dropped 2026-12-26: see §3)                                                   |
| Paintbunny | **Ionicons, sharp set** (crisp, solid: suits pixel art); Paintbunny's **teal** (#00b0c4), kept for focus rings only |

The principle behind them: the UI stays gray and quiet, so **the drawing's
palette is the only saturated color on screen**.

## 2. Owner decisions (2026-12-26, after the first mockup)

**Decided:**

- **Thin.** The UI takes as little screen as it can: small buttons (34 px),
  thin bars, margins and whitespace only where readability or touch needs
  them.
- **Sharp corners** everywhere. (Slider thumbs stay round: they're grabbed.)
- **Panels:** an **opaque title bar** over a **translucent body**, as in the
  old minxel.
- **Palette:** swatches **butted together**; the selected one drawn **larger,
  in front** of the others (the old minxel's design).
- **Transparency is the workspace.** The whole background is the
  checkerboard; the **canvas is glass-like**: a faint translucent sheet with
  soft shadows, showing the checker through wherever nothing is painted. Only
  the impression of glass: no blur or other effects that cost cheap chips.
  (The renderer draws the checker today; it moves to screen space.)
- **No undo/redo buttons** by default: two- and three-finger taps do it. A
  setting shows them for devices without multi-touch (e.g. a laptop with a
  drawing tablet). **Hotkeys** come later, for every platform.
- **The hotbar:** the space between the side bar's sliders holds
  **customizable tool shortcuts**: by default the eyedropper and eraser; on
  displays tall enough, brush shortcuts too. (The eraser moves out of the
  top bar; the palette's transparent swatch also erases.) Built as
  user-arranged shortcuts: see "Hotbar editing" in §5.
- **Rotation stays a slider** (no dial).
- **Fonts:** Courier is the identity (wordmark, titles, labels); a sturdier
  system monospace for small text and numbers where Courier gets spindly.
- **Light theme first**, built on CSS variables.

Second round (2026-12-26):

- **Element sizes are right** as of the second mockup.
- **No border on the selected swatch** (palette and the top bar's current
  color); in the palette it stands out by being larger, in front, with a
  shadow.
- **Color editor, after the standalone minxel:** hue / saturation / value
  bars across the whole panel, labels above each bar. The bars are slim
  (still thick enough to read the colors on) and the handles overhang them;
  handles are filled with the color being made, with a drop shadow and **no
  border** (all slider handles get the shadow).
- **Was / now:** the editor shows the color before editing next to the one
  being made. Editing recolors the drawing live; **revert** puts it back;
  **add as new** adds the new color as another swatch _and_ reverts the
  original (so the drawing is as it was). The standalone minxel did this
  differently; this is deliberate.
- **The canvas** must separate clearly from the workspace without a border
  or padding: the drawing's edge is the canvas's edge. Treatments are being
  compared in the **canvas lab** (`apps/web/canvas-lab.html`, at
  `/canvas-lab.html`): sheets of different strength, radial gradients,
  shadows, a softened workspace, on light and dark workspaces. The owner
  will be particular about this one: it's the core element. (The old
  minxel's final look was a compromise between light and dark themes.)
  **Direction after round 1:** a **radial** sheet, **bright in the middle on
  light themes, dark in the middle on dark ones**, with a **drop shadow**
  marking the edges where it fades out, and possibly a **1 px outline**,
  with the radial, in the workspace's primary UI color. Round 2 of the lab
  iterates on these, some with a base translucency under the radial.
  **After round 2:** the combination of a **wide falloff** (the radial
  reaching the corners, over a little base translucency), **lifted**
  shadows (a wide soft ambient plus a tight key) and a **hairline edge**:
  solid but as small as possible, half a CSS px (one pixel on retina), in
  the theme's **extreme**: near-white on light themes, **near-black** on
  dark ones (not the UI color). Round 3 tunes lift, base and brightness,
  and the main mockup's canvas uses the base combination. (On dark themes
  a black shadow barely shows against a dark workspace; if the lift reads
  too weak there, a faint light halo may stand in for it.)
  **Chosen (2026-12-26, round 3's D; "for now"):**
  - a radial sheet in the theme's **center** color (white on light,
    near-black #0a0a0e on dark), `ellipse farthest-corner`, from **60%**
    opacity in the middle to **2%** at the corners, over a **5%** base;
  - a **hairline edge**: 0.5 CSS px (one pixel on retina) in the theme's
    **extreme** (#fcfcfc light, #060608 dark);
  - **lifted shadows**: `0 0 36px` at 20% black plus `0 4px 6px` at 26%.
- **Translucency, everywhere (owner, 2026-12-26):** panel bodies, and
  anything shown inside them (questions such as "replace with…" or "delete
  …?"), sit on the translucent glass; title bars and buttons stay opaque.
  One consistent pattern across the app.
- **Borders, in general:** avoid them. Separation comes from shadows,
  translucency and spacing; the one candidate is the canvas's 1 px outline.
- **Visual pass 1 (owner, 2026-12-26):**
  - **Space, not lines, between items.** Rows, tiles, menu entries and
    buttons in a panel stand apart by a small space (`--mx-gap`, 4 px)
    showing the panel's glass, with the panel's edge a gap away too. Items
    are opaque (paper white) so the glass between them reads; empty spots
    in a grid (a last row not full) show the glass as well.
  - **Title bars are raised, not underlined:** a short drop shadow
    (`--mx-raise`) under panel title bars, questions in their place, the
    studio's section headers, list toolbars and the sticky brush preview.
  - **Glass gets the canvas's hairline edge:** 0.5 px of `--mx-edge`
    (#fcfcfc, the canvas edge's color) around every translucent surface,
    drawn as an inset shadow so it paints _under_ what's on the glass:
    title bars, buttons and other opaque things cover it and sit above
    the glass, not inside a frame.
  - **No glass where nothing shows through:** the top-right bar is all
    buttons, so it's not glass; its buttons stand apart, each on its own
    shadow.
  - **The studio** is three glass columns, spaced apart, with the workspace
    peeking through (owner); the app's top bars and status line hide
    while it's open. Settings sections are opaque (their text and sliders
    carry information): each rolls out from under its header, the glass
    showing at its sides and below. Narrow screens (an upright iPad, under
    960 px) get two columns on top and the pad full width in the bottom
    third. There the side bar's sliders don't float over the pad (they
    covered its "clear" button): the pad stops short of the right edge and
    the side bar is pinned beside it, as tall as it (owner, pass 5).
  - **Sheets** (pass 4): an opaque section on glass sits `--mx-sheet-side`
    (12 px) in from the glass's sides: the studio's settings, the tip
    editor, and the palette's color sliders. Slider tracks run to the
    sheet's edges, like the color bars (handles travel inside them).
  - **The try-it tray** (the tip's brushes, tips tab) is its own small
    glass panel floating on the pad, with a raised title: a short grid in
    landscape; a single scrolling column down the pad's left when narrow.
  - **Layer thumbnails** carry the transparency checker behind the
    thumbnail only: one is often a little smaller than its box (whole-step
    shrinking keeps pixel art sharp), and a checker in that margin read as
    empty paint.
  - The palette keeps its swatches butted together (a palette reads as one
    strip of color).

**Planned (owner):**

- **A UI customization screen:** one place to arrange everything (hotbar,
  which controls show where, undo/redo buttons, …), with **saved profiles**;
  leaving it keeps everything in place.
- **Themes:** light and dark, probably more, and ideally a **theme editor**
  that derives a whole theme from a few core colors the user picks. Every
  color in the UI comes from CSS variables, so a theme is a set of values.

**To do (owner):** a **fill tool** (an empty canvas shows the checker
through; filling it makes a background).

## 3. Layout (iPad first)

The owner is left-handed: the pencil is in the left hand, so the controls
touched constantly while drawing go on the **right**, in the right thumb's
reach. (Procreate has the same option as "right-hand interface".)

- **Top left:** the wordmark, **library** (Procreate's "Gallery"), **actions**
  (save, export, import, new, settings), and the drawing's name.
- **Top right:** what you draw with: **layers**, **brushes**, and the
  **current color** as a swatch that opens the **palette** (brushes sit
  next to the color: owner, 2026-12-26).
- **Top middle (the status line):** the view's zoom and turn, when it last
  saved, and problems (a refused edit, a failed save), small, on the bars'
  row (owner, 2026-12-28; it was bottom left). It's centered in the window
  when the bars leave it room, and a long message wraps between them
  rather than run under one. Which parts show (owner, 2026-12-28): in the
  row, problems always, and the view and save info unless turned off in
  settings. On narrow screens (phones held upright, 560 px and under) and
  while a tool's options show, the row has no room for it: it moves under
  the row's right side and shows only problems, each for a moment (4 s),
  over the canvas and any panel (owner, 2026-12-29: "coming forward
  briefly"). The view and save info are always at the top of the drawing
  menu (⋯ in the title chip) too. When the row is crowded the drawing's
  name ends in "…" so the bars fit.
- **Right edge, mid-height (the side bar):** **size** slider, the **hotbar**
  (§2), **brush rotation** slider (where Procreate has opacity, which hard
  pixels don't need).
- **Panels** open just left of the side bar, so it stays reachable, and close
  when the drawing is tapped (Procreate). No pins (owner, 2026-12-26: the
  old minxel had them; the hotbar covers the shortcut needs instead).
- **Palette panel:** swatches, then an **edit** toggle that opens hue /
  saturation / value sliders inside the panel. Editing a swatch recolors
  every pixel using it: minxel's core idea, shown live.
- **Palette library** (owner, 2026-12-30), from the palette panel's
  palette button, and from a new drawing's palette: saved palettes, newest
  first, each a tile with a framed strip of its colors (white still shows)
  and its name and count. Its title bar imports a file (`.hex`, `.gpl`,
  `.pal`, `.png`), saves the palette in front of you, and deletes the
  selected one (asking first). Under the list, the selected palette's
  name to edit, **export** as `.hex`, `.gpl` or `.png`, and what can be
  done with it where the library was opened: from the palette panel,
  **swap into this drawing**; from a new drawing, **use for the new
  drawing**. It sits over the new drawing panel, and closes with it.
- **Palette swap** (owner, 2026-12-31; redrawn 2027-01-02: the first
  version's pairs were hard to read), from the library: **match** nearest
  · in order; then the map (`<mx-swap-map>`): the drawing's colors down
  the left ("now"), the new palette down the right ("becomes",
  transparent at its top), the shorter column spread toward the longer's
  height (rows at most three apart, so a lopsided swap keeps it in reach), and a curve from each old color to the one it becomes, in the
  old color, cased in slate. Several colors going to one are curves
  meeting at it. Drag from an old color to a new one (dropped anywhere on
  the right half: the nearest), or tap one then the other (which moves on
  to the next old color, so a mapping can be tapped straight through).
  Tapping a new color with none picked shows just its curves. A long map
  scrolls the panel (a drag near its edge scrolls it); **cancel · swap**
  stay at its foot. The drawing shows the swap the whole time the panel
  is open; closing it any way drops the preview. A refused swap (no room
  left in the palette) keeps the panel open.

Gestures already in place stay: pinch to zoom / turn, quick pinch-out to fit,
two-finger tap undo, three-finger tap redo.

**Each history has its own undo (owner, 2026-12-28).** The gestures, the
keyboard and the side bar's undo / redo buttons (when turned on) undo the
selected layer's drawing, and only that. The palette and layers panels have
undo and redo buttons of their own in their title bars, before the panel's
other buttons and a little apart from them: the palette's undo colors
added, edited, removed or replaced; the layers panel's, layers added,
deleted, moved, renamed, merged or grouped. The
buttons sit where the action was done, and each pair greys out when its
history has nothing it may undo or redo.

## 4. Open questions

- **Phones:** a bottom bar instead of the side bar is likely (a later UX pass,
  per architecture.md §6).

## 5. Built (2026-12-26)

The design above is now the app (`apps/web`), from `@minxel/ui` components:

- **Renderer:** the workspace checkerboard covers the screen (fixed to it),
  and the canvas look is drawn by the GPU in one pass: the radial sheet, the
  hairline edge and the two shadows, with analytic shadows instead of blur
  (`packages/render/src/canvas-style.ts`; `LIGHT_CANVAS`, `DARK_CANVAS`).
- **Components** (`packages/ui`): icon button, panel (title bar, questions),
  vertical slider, palette (butted swatches, selected in front), color
  editor (was / now, revert, add as new), layers, brushes (previews drawn
  by the real engine), menu (with choices, e.g. export scales), toggle;
  `PanelGroup` for open / close; the theme as `--mx-*` variables.
- **Live recoloring without flooding history:** while a color slider moves,
  the new color is only previewed in what the renderer draws
  (`apps/web/src/preview-source.ts`); the document records it once, when
  the drag ends: one undo step per drag.
- **Hotbar:** eyedropper (picks the topmost visible paint), eraser (toggles
  transparent and back), two brush shortcuts. (Since made editable: see
  "Hotbar editing" below.)
- **Settings** (actions → settings): pixel grid, undo / redo buttons (off by
  default; for devices without multi-touch), and the status line (on by
  default; wider screens only), kept in this browser.
- **Tool options (owner, 2026-12-28):** a tool with a few switches shows
  them while it's armed, in a bar just left of the top-right bar (close to
  the tools, in the corner), on the same row (the status line moves
  under it). Only when the row can't hold them, even with the drawing's
  name shortened (measured, not a fixed width: owner, 2026-12-29), do
  they drop under the top-right bar, still in the corner. Panels open
  below whatever the row holds. Each choice of two is one joined control in
  a shared border. A ⋯ at the bar's end opens the tool's panel, for
  settings too big for the bar. The fill tool is the
  first: **layer · visible · reference** (what it sees; the layer by
  default; "reference" is the layers marked as lineart, greyed and
  unselectable while none shows: owner, 2026-12-30; if it was already
  chosen it stays chosen, faint, and a fill explains) and
  **connected · every pixel** (how far it reaches; connected by default),
  remembered in this browser. Its panel ("fill") repeats them in fuller
  words, holds **close gaps in lines** (off by default) with an **up to**
  size slider (2–32 px in twos, dimmed while off; both dimmed for "every pixel",
  which doesn't close gaps; owner, 2026-12-29), and is where pattern and
  texture fills will go. A menu at its top starts **colorize: flats behind
  lineart** (owner, 2026-12-29: a kind of fill, so it lives with the fill
  tool, not the layer actions); starting puts the fill tool down so
  colorize's bar shows, and the item is hidden while a session is on.

  **Colorize's bar (2026-12-29)** takes the same place while a session is
  on (the fill tool's instead while that's armed): **hints · blockers**
  (which working layer you draw on), **preview** (shows the flats, kept up
  to date as you draw), **apply · cancel**, and ⋯ for its panel: its own
  **close gaps in lines** and **up to**, and **merge specks under** (0–256
  px, 16 by default).

  **Select and transform (owner, 2026-12-30)** are hotbar tools ("add to
  hotbar" offers them):
  - **select**: a press on the drawing drags out a shape. Its bar:
    **rectangle · lasso** and **new · add · subtract** (shift adds, alt
    takes away, whatever the bar says), the transform button, and ⋯:
    select all, nothing, invert. A tap in "new" selects nothing. The
    selection shows as crawling ants around it and a thin dark wash over
    the rest (owner). It belongs to the drawing, not a layer: it stays
    while layers change, lock or unlock. Keys: ⌘A, ⌘D, ⌘⇧I.
  - **transform** (the tool, or the select bar's button): lifts what's
    selected on the selected layer (the whole layer with nothing
    selected) and shows a box. Dragging anywhere moves it (in whole
    pixels), the square handles scale it (corners keep the proportions,
    shift frees them; sides are whole pixels), the knob above turns it
    (snapping to quarter turns near them, 15° steps with shift). Its bar
    takes the tool bar's place: **flip ↔**, **flip ↕**, **turn ↻**, its
    own **undo** and **redo**, **cancel · done**. While it's on, every
    undo (side bar, finger taps, ⌘Z) steps through its working steps
    (owner); done is one undo step on the layer. Enter is done, Escape
    cancels, arrows nudge a pixel (shift: ten). Anything else (another
    tool, another layer, a palette edit, ⌘A, leaving the drawing) keeps
    it first (owner). Undoing a transform brings its selection back too. A small box on screen moves when pressed
    inside; its handles are grabbed from outside.

**Second round (owner feedback, 2026-12-26):**

- **Tip preview:** while the size or rotation slider moves, one dab of the
  brush (real engine, current color) shows beside it, at the size it would
  land on the canvas at the current zoom and view rotation. Revised (owner,
  2026-12-26): it's a quick idea of the brush at the current zoom, so the
  tip shows at its true size in a fixed 120 px box. Only the extremes
  differ: a tip under 10 px on screen switches to a pixel view (magnified
  up to 32× to span half the box, with a grid); a tip bigger than the box
  fills it, and its pixel-stepped outline continues over the canvas past
  the edges (`apps/web/src/tip-preview.ts`).
- **Brush rotation is independent of canvas rotation (owner, 2026-12-26):**
  the rotation slider sets the brush's angle on screen, like a nib held
  at a steady angle while the paper turns. The pen paints with the
  slider's angle minus the view's turn.
- **Layers and brushes swapped**, so brushes sit next to the color.
- **Library:** tapping a drawing's thumbnail opens it.
- **New drawing (owner, 2026-12-30):** "new drawing" (the library's
  button, the drawing menu's item) opens a panel in the middle of the
  window, over everything (`apps/web/src/new-drawing.ts`):
  - **the size**, width and height, each labelled above its field: the
    screen's size in its own pixels by default (owner: "true device
    pixels"; 2224 × 1668 on an iPad Pro 10.5 held sideways), as the device
    is held now. ⇄ between them swaps them; **screen** puts the screen's
    back after typing another; typed sizes are kept to 1–8192, or to the
    GPU's largest texture if smaller (many phones stop at 4096: the
    renderer can't show bigger), and a field left empty gets its last size
    back;
  - **the palette**, a copy of the starting one to edit, in a tile of its
    own (owner, 2026-12-30): a slim "palette" title bar whose trash removes
    the selected color (never the last), then the palette panel's swatches
    and editor (always open, for the selected color). The title bar's
    palette button opens the palette library: start from a saved palette
    or a file, or save this one;
  - **start with a background layer in the selected color**: the drawing
    then starts with a "Background" layer at the bottom, every pixel that
    color, under the empty "Layer 1" (`Document::with_background`: the
    starting state, not undoable). Palette drawings paint in palette
    colors, so the background is one; white, the first, is selected to
    start with. Transparent selected gives an empty "Background" layer,
    already named (owner, 2026-12-30: no special case);
  - **cancel · create** (Escape cancels too). Creating remembers the choices in this browser
    for the next new drawing (and a first visit's); the pencil starts on
    the last color, or the first if the last is the background.
- **Typing a value:** the size and rotation labels are text fields; tap
  one to type an exact number. Typed sizes may exceed the slider's top, up
  to the engine's 1024.
- **Size range:** the slider's top is half the drawing's longest side (at
  least 32, at most 1024), on a logarithmic curve so small sizes keep
  their precision.
- **Full screen: tabled (owner).** Tried a button; iOS Firefox doesn't
  support it, and hosts (plugins elsewhere) will own the page anyway.
- **Removing a color the drawing uses** asks what replaces it: another
  palette color or transparent. The answer is one palette-chain undo step
  that also brings the pixels back (architecture.md, "History chains").
  Unused colors are removed without asking. Afterwards the pen moves to the
  replacement, or to the neighboring color, rather than to the eraser.

**Hotbar editing (2026-12-26):** the hotbar is `<mx-hotbar>`; its contents
are a list of shortcut ids in the interface settings (`apps/web/src/hotbar.ts`).

- **Shortcuts:** the eyedropper, the eraser, fill (2026-12-28: a mode,
  like the eyedropper, the two excluding each other; with the eraser on, a
  fill erases; choosing a brush leaves it), and any brush in the library
  (shown by its stroke preview). Default: eyedropper, eraser, pixel, round. At most 8.
  Tapping a brush shortcut also leaves the eraser.
- **Undo / redo (owner, 2026-12-28):** listed with the tools in "add to
  hotbar", but it isn't a slot: it shows the side bar's undo and redo
  pair below the rotation slider, the same pair the setting shows (both
  ways stay, and agree). While arranging, the pair gets a × like a slot's,
  which hides it, and its buttons rest as the slots do. Taking no slot, it
  can be added to a full bar: "+" stays until there's nothing left to add.
- **Arranging:** long-press a shortcut (or right-click, or settings → "edit
  hotbar", which works even when the bar is empty). Each shortcut gets a ×;
  dragging reorders (a long press then a drag does it in one gesture); "+"
  opens "add to hotbar", listing what isn't on the bar, in sections
  (owner, 2026-12-28): **tools**, then **brushes**; palette
  colors get a section of their own when they can be shortcuts. ✓, or a tap on the
  drawing, finishes. The tap that finishes draws nothing, and neither do
  fingers that join it (they pan and zoom). The ×, + and ✓ only count when
  pressed after editing began, so the opening long press can't hit them.
  They also work from the keyboard.
- **From the brushes panel:** the "+" in its title bar adds the selected
  brush.
- **Short screens:** the hotbar scrolls rather than push the sliders off
  (`--mx-hotbar-max-height`), also while editing (a dragged shortcut
  scrolls it near either end), until the phone layout.
- **Later:** more tools as they exist (fill), and the hotbar becoming part
  of the customization screen's profiles.
- **Palette colors as shortcuts (owner idea):** "pinning" a palette color
  to the hotbar.
- **Brush favorites (owner, for the brush editor):** a way to "favorite"
  brushes; favorites list at the top of the brush list (after the major
  tools like eyedropper and eraser).

**Layers panel (2026-12-26, owner requests):**

- **Thumbnails:** each row shows its layer alone (hidden or not) on the
  transparency checker, drawn by the engine at the screen's real pixels
  (`Document::layer_thumbnail_rgba`, the library thumbnails' block rule, so
  thin lines survive). Only redrawn while the panel is open, and only for
  layers whose pixels changed (`Raster::version`) or after a palette change.
- **Rows (owner, 2026-12-29, after Procreate):** a row is its
  thumbnail, its name and the eye; everything else is in a **tray**
  behind it. Tapping a row selects it.
  - **Swipe a row left** to slide it open and show the tray: **lock**,
    **reference**, **duplicate** and **rename** (colorize's working layers
    have only lock and rename). Swiping it back, tapping any row, or
    opening another row's tray puts it away. Lock and reference keep the
    tray open (a lock steps on with each tap); duplicate and rename close it.
  - **Reordering:** press and hold a row (0.3 s), then drag it; with a
    mouse, just drag. A quick swipe up or down still scrolls the list. The
    list rearranges while dragging; the drop is one move, so one undo
    step. There are no drag handles any more: the whole row is the handle.
  - **Renaming:** from the tray; the name becomes a text field in place
    (Return keeps, Escape cancels). Tapping a name no longer renames, so
    the name is part of the row to tap or hold.
  - **Keyboard:** on a row's thumbnail, arrow up / down move the layer,
    left opens the tray, right or Escape closes it, F2 renames.
- **Locking (2026-12-28; in the tray since 2026-12-29):** the tray's lock
  goes from unlocked to alpha-locked (a lock with a transparency checker
  in its body) to locked (a closed lock) and back. A locked row shows a
  small lock after its name. What each lock refuses is in
  architecture.md, "Locked layers"; a refusal shows its reason like any
  engine error.
- **Deleting:** the trash button (title bar, beside "+") asks "delete
  <name>?" in place of the title bar, where the button was: the text on
  the glass, then cancel / delete on their own row (`Panel.ask`, by way of `<mx-ask>`). Deleting can also be undone.
- **Layer actions (2026-12-29):** ⋯ (title bar, after the trash) shows
  the selected layer's actions that aren't in its row's tray, a menu put
  away again by choosing or by ⋯: **put in a new group** (for a layer in
  no group), **merge down** (onto the layer below, within its group) and
  **split by color** (one layer per color, in its place); for a group,
  **merge group into one layer** and **ungroup** (its layers stay where
  they are). Each is one undo step. It closes with the panel.
- **Groups (owner, 2026-12-29):** one level deep. A group's row has a
  chevron that folds it shut or open (saved with the drawing), a
  thumbnail of its layers together (owner, 2026-12-30: a little smaller
  than a layer's, framed as a folder with its tab on top, so it reads as
  a group at a glance; a layer switched off inside is left out), its name and the eye; its layers' rows sit indented
  below it along a faint rule, hidden while it's folded. Tapping it
  selects it for its own actions: its tray holds lock, duplicate (the
  group and its layers) and rename; the eye and lock apply to every layer
  in it; the trash deletes it with its layers. Drawing with a group
  selected is refused ("select a layer in it"); a new layer added then
  goes in at the group's top.
  - **Dragging in and out:** a layer dropped among a group's layers, or
    just under an open group's row, goes in; anywhere outside, out. The
    gap at a group's bottom (under its last layer) is ambiguous, so there
    a layer stays as it was: in if it came from the group, out if not. A
    group drags with its layers and only lands outside groups. Arrow keys
    step through the same gaps. (`packages/ui/src/layer-drop.ts`.)
- **Colorize's working layers (2026-12-29):** hints, blockers and the flats
  preview are highlighted (owner: different and temporary): the focus teal
  down the row's edge, a tint of it, and a dashed outline. A session is
  started from the fill tool's panel (it needs a reference layer).
- **Reference layers (2026-12-29):** a small bookmark before the name marks
  a reference layer (lineart that fills, and colorize, can see from other
  layers). Only shown, not tapped: making one is in the row's tray.
- Rows are 45 px tall with 60×45 thumbnails (owner: room for a bigger
  picture).
- The old move up / move down / rename buttons are gone, and so are the
  ≡ drag handles and tap-to-rename (2026-12-29).

**Brush studio (2026-12-26, owner):** a full-screen editor (it will grow
in depth), opened from the brushes panel's pencil. `apps/web/src/brush-studio.ts`.

- **Libraries:** a complete brush is a **tip** + a **texture** (or
  "solid") + its **settings**. Tips and textures are libraries of
  their own, shared by brushes and reusable: editing a tip changes every
  brush using it, and the studio says which; "copy" gives a brush its own.
  Kept in this browser (`brush-library.ts`); the starting set is the old
  presets, keeping their ids so hotbar shortcuts carry over.
- **Layout (revised after the first iPad test):** the left pane holds the
  libraries as **tabs**: brushes, tips, textures. The open tab's
  selection gets its editor in the middle, keeping brush and tip concerns
  apart (it matters more on phones):
  - a **brush**: name; which tip (tiles; "edit this tip" opens it in the
    tips tab); texture (tiles, "solid" first; "edit this texture"; how
    it's laid on, below); shape (tip rotation, width,
    height); stroke (size, spacing from 0.01, pixel perfect); jitter
    (rotation jitter 0–180°, scatter 0–5× the stamp's size; 2026-12-28);
    pressure →
    size and → spacing (owner, 2026-12-28: was "density", the other way
    up; both say spacing now), → rotation jitter and → scatter, each in
    a box of its own (owner: they ran together), each switchable: off ignores the curve but keeps
    it (owner: a future shortcut), and folds its controls away.
  - a **tip**: name and the tip editor (the pad lists the brushes using
    it, so no "used by" line). Several shapes or single-pixel polylines per
    tip (a 1 px cross or V, like the two-point line) were considered and
    pocketed (owner): textures come first.
  - each list has a **+** (a copy of the selection) and a **trash can** on
    a slim bar at its top; a delete asks on that bar, as a layer delete
    asks on the layers panel's title bar (`<mx-ask>`, which both use). A
    tip in use can't be deleted: its trash can is off and a note says
    "tips currently used by brushes cannot be deleted".
  - the right column is a **scratch pad**, drawing with the pen's brush,
    size and rotation. It fills the column to the window's edge, under the
    side bar's size and rotation sliders (as the canvas is), and under the
    column's title and the tips tab's list; its size doesn't depend on
    them, so switching tabs or tips doesn't clear it. (This is the wide
    layout; see the visual pass notes above for the tray and the narrow
    layout.) In the tips tab it lists the "brushes that use this tip",
    their samples changing live as the tip is edited (owner: see how an
    edit affects that group). Picking one makes it the pen's brush, as in
    the brushes tab, so the side bar's sliders act on what the pad draws
    with (owner); opening a tip picks one of its brushes if the selected
    one doesn't use it. A tip nobody uses is tried on its own at the size
    slider's size.
- **Brush preview:** a big stamp (always 48 px, so cage edits show) and a
  stroke at the top of the brush editor, kept in view while scrolling.
- **Brush samples** (studio and brushes panel): one stamp, then a stroke
  twice as long as before, so brushes list one per row. Hotbar shortcuts
  keep the short stroke.
- **Live:** every change goes straight into the library, checked by the
  engine first (`core.brushProblem`); a refused change shows the engine's
  reason and the controls snap back. The brushes panel, hotbar shortcuts
  (owner: they update with the brush) and the pen follow along. Choosing a
  brush in the studio makes it the pen's brush; its size sets the pen's.
- **Pixel perfect** moved from a global switch into each brush.
- **Tip editor** (`<mx-tip-editor>`): drag points, tap "+" on an edge to
  add one, select a point for its corner radius, or its × (or the "delete
  point" button) to delete it; the engine's own outline of the tip (the
  shape it paints, as a vector) shows behind the handles. **Snap to
  grid** puts dragged points on a grid, its density adjustable while snap is
  on (2 to 64 divisions across the tip, 16 to start; anchored at the tip
  box's edges, so thirds work too). **Undo / redo** (buttons, or
  ⌘Z / ⇧⌘Z in the tips tab) for as long as that tip is open: picking
  another tip or tab, or closing the studio, forgets it (owner).
- **No page zoom:** double-tap zoom of the page is off (quick Pencil taps
  zoomed in and it was hard to get out): `touch-action: manipulation` on
  every element, and the drawing surfaces (canvas, pad, tip and texture
  editors) cancel their touches' default, as iPad's WebKit doesn't always
  honour touch-action there. If the page zooms anyway, it snaps back once
  the fingers lift (and when a text field iPad zoomed in on is left).
  Pinch stays possible, so a zoom can always be undone by hand (owner,
  2026-12-27: with pinch off too, a stray zoom couldn't be undone).
- **Textures (2026-12-27, owner):** bitmaps a brush paints through
  (engine side: `docs/brush-engine.md` §6). In the brush editor, under the
  texture tiles, a three-way choice of how it's laid on, with a line saying
  what each does: **distort** (stretched over the tip's box, turning and
  squashing with it), **trim** (texels at a fixed size, centred on each
  stamp, turning with the brush) and **tile** (fixed to the canvas), and a
  whole-number **texel size** for trim and tile. **Rotate 90°** turns the
  texture a quarter clockwise for this brush, in any mode (owner: on
  purpose as well as the editor's), and tile mode has **x / y offsets** in
  whole texels, as far as the texture's own width / height either way,
  with a tick at each texel when there are few enough to tell apart. The **textures tab** works
  as the tips tab: tiles, "+" (a copy; a blank 128×128 if none are left),
  a trash can that's off while brushes use the texture, the pad's list of
  "brushes that use this texture" (one unused is tried on the pen's
  brush). Its editor is the **texture editor** (`<mx-texture-editor>`),
  roughly the painter in miniature (owner): pencil and eraser with a pen
  size, gapless lines, undo / redo (buttons, ⌘Z) while that texture is
  open, rotate 90° (owner: also covers other tile orientations), invert,
  clear, width and height (1 to 512, resized from the top-left), zoom
  (fits to start, − / +; a texel grid when zoomed in). Six starter
  textures (checker, dots, lines, hatch, crosshatch, grain) and two
  brushes using them (screentone, grain) come with the library, and once
  to a library from before textures (owner: "deleting the ones you don't
  use is faster than creating the ones you will"). Image import comes
  later, specified then.
- **Organizing the libraries (2026-12-27, owner):** each tab's list
  (brushes, tips, textures) can be put in order by dragging, and sorted
  into **groups**, one level deep (owner: "groups of groups is too much
  for this"). `<mx-tiles arrange>`; the order and groups are the library's
  (`apps/web/src/arrangement.ts`).
  - **Dragging:** a long press (touch and pen; with a mouse, a press and a
    drag) picks a tile up, the same press as the hotbar's. It follows the
    pointer and a slate bar shows where it will land. A quick swipe still
    scrolls the list. Dropping on a group's header puts it in the group,
    except on the header's top third, which means "just before this
    group" (the only way between two groups next to each other); below
    everything means "at the end, ungrouped". A group is moved by its
    header, folded while it moves. Near the column's top or bottom the
    list scrolls along. Alt + arrow keys move the focused tile or group
    one place.
  - **Groups:** the list bar's folder button makes an empty group at the
    top, its name ready to type. A header folds or unfolds its group (▸ /
    ▾) and shows how many it holds. While arranging, tapping the name
    renames it, as a layer's does (owner), and the ▸ / ▾ and the count
    still fold it, so a long name never hides the way to fold. Only an
    **empty** group shows a delete button (owner: one on every group was
    confusing); a full one is emptied by dragging first, so nothing needs
    asking. A folded group holding the selected item lights its header
    instead. Copies ("+") go beside their original, in its group.
  - **Everywhere the library shows:** the brushes panel and the brush
    editor's tip and texture choices show the same groups and can fold
    them (one fold state per group, saved), but only the studio's tabs
    rearrange. The texture choice puts the ungrouped textures beside
    "solid", before the groups (owner), rather than in a row of their own
    after them. Lists that are flat (the hotbar's "add" list, the pad's
    "brushes that use this tip") follow the same order.
  - **Unused tips and textures:** the tips and textures bars say how many
    no brush uses ("3 unused", or "all in use"). Tapping it picks them out
    for a clean-up: those in use fade, the unused get an "unused" tag, and
    a folded group counts its unused ones on its header. It's view state,
    off again when the studio closes.
  - **Later:** favorites could be a group pinned to the top. (Layer
    groups, 2026-12-29, took their own interface: rows drag by holding,
    and the gap a layer lands in decides its group, see the layers panel.)
- **Folding the brush editor's sections (2026-12-27, owner: "the brush
  editor has gotten busy"):** tapping a section's header (tip, texture,
  shape, stroke, pressure) folds it, ▸ / ▾ as for groups; the header's own
  buttons ("edit this tip") still do their job. Which sections are folded
  is kept with the interface settings, between visits.
- **Touch in the editors (owner notes, 2026-12-27):** both editors take
  fingers as the canvas does. Shared code: `@minxel/ui` touch-gesture.ts
  (the canvas keeps its own, which also rotates and snaps, but shares its
  tap limits).
  - **Tap with two fingers to undo, three to redo.**
  - **Pinch to zoom; moving the fingers pans.** What's under the fingers
    stays under them, measured from where the pinch began, so it catches up
    after a stretch where the view couldn't follow, e.g. while a texture
    still fits its box.
  - **A second finger takes back what the first began** (a drag, a stroke,
    a press on + or ×), unrecorded.
  - **While the Pencil draws or drags, touches are a resting hand** and do
    nothing.
  - **The tip editor** zooms up to 16×, also with Ctrl / ⌘ + wheel or its
    − / + buttons; the wheel pans while zoomed in. Handles keep their
    on-screen size, so close points come apart (long, narrow shapes), and
    the fine snap gets finer with the zoom. Its + and × now act when the
    finger lifts, not when it lands, so the first finger of a pinch or tap
    adds or deletes nothing.
  - **The texture editor** zooms smoothly while the fingers are down and
    settles on a whole-number zoom (crisp texels) when they lift. Its box
    keeps the fitted texture's size (at least 160 px tall, so two fingers
    fit), so zooming in doesn't push the rest of the editor down (owner).
    The texture is placed in the box (a transform), not scrolled, so it can
    go past its own edges: a corner can come as far as the box's middle, to
    be zoomed in on (owner: scrolling snapped corners back to the box's
    edge). The wheel moves it when it's bigger than the box; otherwise the
    page scrolls. The whole box takes touches, margins too:
    fingers landing beside a small texture still pinch it, not the page.
    Strokes still start only on the texture.
- **The tip editor's shape is a vector (owner, 2026-12-27):** the engine's
  own outline of the tip (`tipOutline`: the polygon it fills, rounded
  corners included), drawn as SVG, so it's smooth and exact at any zoom.
  It used to be a picture of the tip painted 80 px across, enlarged
  pixelated: its jagged steps were that picture's pixels, not how any brush
  paints (each paints hard pixels at its own size), and narrow diagonal
  parts broke up.
- **Later:** favorites, undo inside the studio, sharing brushes; moving
  items into and out of groups from the keyboard (Alt + arrows only
  reorder within a group today; Alt + ← / → already mean earlier / later).

- **Not yet:** the customization screen and profiles, themes beyond light,
  a phone layout, hotkeys beyond undo.
  The mockups (`/mockup.html`, `/canvas-lab.html`) stay as design references.
