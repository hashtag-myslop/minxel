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

## 2. Layout (Proposed, iPad first)

The owner is left-handed: the pencil is in the left hand, so the controls
touched constantly while drawing go on the **right**, in the right thumb's
reach. (Procreate has the same option as "right-hand interface".)

- **Top left:** the wordmark, **library** (Procreate's "Gallery"), **actions**
  (save, export, import, new, settings), and the drawing's name.
- **Top right:** what you draw with: **brushes**, **eraser**, **layers**, and the
  **current color** as a big swatch that opens the **palette**.
- **Right edge, mid-height (the side bar):** **size** slider, **eyedropper**,
  **brush rotation** slider (where Procreate has opacity, which hard pixels
  don't need), **undo / redo**.
- **Panels** open just left of the side bar, so it stays reachable, and close
  when the drawing is tapped (Procreate) unless **pinned** (old minxel).
- **Palette panel:** swatches, then an **edit** toggle that opens hue /
  saturation / value sliders inside the panel. Editing a swatch recolors
  every pixel using it: minxel's core idea, shown live.

Gestures already in place stay: pinch to zoom / turn, quick pinch-out to fit,
two-finger tap undo, three-finger tap redo.

## 3. Open questions for the owner

- **Light only, or a dark theme too?** (Paintbunny had a moon toggle.)
  Proposed: light first, built on CSS variables so dark is a later swap.
- **Courier everywhere?** It's the identity, but it's thin at small sizes on
  iPad. Alternatives: Courier for the wordmark and headings only, a sturdier
  monospace for small labels.
- **Workspace backdrop:** the old minxel's big checkerboard (as mocked up), or
  plain light gray, so it can't be mistaken for the drawing's transparency?
- **Rotation control:** a vertical slider in the side bar (as mocked up), or a
  small dial?
- **Phones:** a bottom bar instead of the side bar is likely (a later UX pass,
  per architecture.md §6).
