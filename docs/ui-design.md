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
| minxel     | **Pin / unpin** to keep a panel open                                                                                |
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
  top bar; the palette's transparent swatch also erases.)
- **Rotation stays a slider** (no dial).
- **Fonts:** Courier is the identity (wordmark, titles, labels); a sturdier
  system monospace for small text and numbers where Courier gets spindly.
- **Light theme first**, built on CSS variables.

**To do (owner):** a **fill tool** (an empty canvas shows the checker
through; filling it makes a background).

## 3. Layout (iPad first)

The owner is left-handed: the pencil is in the left hand, so the controls
touched constantly while drawing go on the **right**, in the right thumb's
reach. (Procreate has the same option as "right-hand interface".)

- **Top left:** the wordmark, **library** (Procreate's "Gallery"), **actions**
  (save, export, import, new, settings), and the drawing's name.
- **Top right:** what you draw with: **brushes**, **layers**, and the
  **current color** as a swatch that opens the **palette**.
- **Right edge, mid-height (the side bar):** **size** slider, the **hotbar**
  (§2), **brush rotation** slider (where Procreate has opacity, which hard
  pixels don't need).
- **Panels** open just left of the side bar, so it stays reachable, and close
  when the drawing is tapped (Procreate) unless **pinned** (old minxel).
- **Palette panel:** swatches, then an **edit** toggle that opens hue /
  saturation / value sliders inside the panel. Editing a swatch recolors
  every pixel using it: minxel's core idea, shown live.

Gestures already in place stay: pinch to zoom / turn, quick pinch-out to fit,
two-finger tap undo, three-finger tap redo.

## 4. Open questions

- **Phones:** a bottom bar instead of the side bar is likely (a later UX pass,
  per architecture.md §6).
- **Hotbar editing:** how shortcuts are added, removed and reordered.
