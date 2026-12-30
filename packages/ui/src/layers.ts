/**
 * `<mx-layers>`: the layer list, top of the stack first. Each row shows a
 * thumbnail of the layer, its name (after a bookmark if it's a reference
 * layer: lineart fills can see), a small lock if it's locked, and a
 * visibility toggle. Its other actions sit in a **tray** behind the row,
 * revealed by swiping the row left (owner, 2026-12-29, after Procreate).
 *
 * - **Selecting:** tap a row. (With a tray open, a tap on a row, anywhere
 *   but its eye, just puts the tray away.)
 * - **The tray:** swipe a row left to slide it open; swipe it back right,
 *   tap a row, or open another row's tray to put it away. It holds:
 *   - the **lock**, showing the layer's lock: tap to go from unlocked to
 *     alpha-locked (only paint already there can change color) to locked
 *     (no changes) and back. The tray stays open, so taps can step on;
 *   - **reference** (lineart fills can see), on or off; stays open too;
 *   - **duplicate**: a copy just above (closes the tray);
 *   - **rename**: the name becomes a text field. Return or tapping away
 *     keeps the new name, Escape puts the old one back.
 *   Colorize's working layers have only the lock and rename (the engine
 *   refuses copying them, and as temporary layers they aren't offered as
 *   references), and groups have no reference mark.
 * - **Groups** (owner, 2026-12-29): a group's row has a chevron that
 *   folds it shut (hiding its layers' rows)
 *   or open; its layers' rows sit indented below it. A group is selected,
 *   hidden, locked and moved like a layer; its visibility and lock apply
 *   to every layer in it. One level deep. Its thumbnail (owner,
 *   2026-12-30) is its layers flattened, a little smaller than a layer's
 *   and framed as a folder, tab on top, so it reads as a group at a glance.
 * - **Reordering:** press and hold a row (about a third of a second), then
 *   drag it up or down. A quick vertical swipe scrolls the list instead,
 *   and a sideways one opens the tray. With a mouse, just drag. The list
 *   rearranges while the row moves, and only the drop is reported, so a
 *   drag is one move (and one undo step), however far it goes. Dragging a
 *   group carries its layers; dropping a layer among a group's layers puts
 *   it in the group, and elsewhere takes it out (the rules, and the
 *   ambiguous gap at a group's bottom, are in layer-drop.ts).
 * - **Keyboard:** each row's thumbnail is a button (Enter selects, or with
 *   a tray open puts it away, like a tap). On it, arrow up / down move the
 *   layer (into and out of groups, by the same gaps as dragging), arrow
 *   left opens the tray (its buttons then follow the eye in the tab
 *   order), arrow right or Escape closes it (from the tray's buttons too,
 *   focus going back to the thumbnail), and F2 renames.
 * - **Screen readers:** a swipe is the reader's own gesture, so each row
 *   also has an "actions" button, unseen and out of the tab order but
 *   in the reader's list, that opens and closes the tray.
 *
 * Properties: `layers` (`LayerRow[]`, **top first**, a group's layers just
 * below it), `active` (the selected layer's id).
 *
 * Events: `layer-select` `{ id }`, `layer-visibility` `{ id, visible }`,
 * `layer-lock` `{ id, lock }` (the lock it asks for: the next in turn),
 * `layer-reference` `{ id, reference }`, `layer-duplicate` `{ id }`,
 * `layer-rename` `{ id, name }`, `layer-fold` `{ id, folded }` (a group),
 * `layer-move` `{ id, to, parent }` (`to` counts rows from the top, like
 * `layers`, after the move: for a group, its own row's place; `parent` the
 * group it ends up in, or null).
 * (Adding and deleting layers are the panel's title-bar buttons, owned by
 * the host.)
 */
import { css, html, LitElement, nothing } from "lit";
import { repeat } from "lit/directives/repeat.js";
import { unsafeSVG } from "lit/directives/unsafe-svg.js";
import "./icon-button";
import { ICONS, type IconName } from "./icons";
import { carried, type Drop, dropAt, moves, shownRows } from "./layer-drop";
import { base, emit, scrollParent } from "./shared";

/** A layer's lock: none, alpha (only recolor its paint) or full (no changes). */
export type LayerLockState = "none" | "alpha" | "full";

/** Each lock, what it shows, and what tapping it asks for next. */
const LOCKS = {
  // `name`: the state alone (the row's lock badge); `label`: the tray
  // button's, which says what a tap does too.
  none: {
    icon: "unlocked",
    name: "unlocked",
    label: "unlocked (tap to alpha-lock)",
    next: "alpha",
  },
  alpha: {
    icon: "alphaLock",
    name: "alpha-locked",
    label: "alpha-locked (tap to lock)",
    next: "full",
  },
  full: { icon: "locked", name: "locked", label: "locked (tap to unlock)", next: "none" },
} as const satisfies Record<
  LayerLockState,
  { icon: IconName; name: string; label: string; next: LayerLockState }
>;

export interface LayerRow {
  readonly id: number;
  readonly name: string;
  readonly visible: boolean;
  /** Left out: unlocked. */
  readonly lock?: LayerLockState;
  /** A reference layer (shown by a bookmark before the name). */
  readonly reference?: boolean;
  /**
   * A colorize working layer's role (left out, or "none": an ordinary
   * layer). Working layers are highlighted: different, and temporary.
   */
  readonly role?: "none" | "hints" | "blockers" | "flats";
  /**
   * A small picture of the layer (the host draws it and may redraw it in
   * place; the same canvas is shown, not a copy). Null: none yet. A
   * group's is its layers together, drawn to fit inside the folder frame
   * (50 × 33 CSS px, smaller than a layer's 60 × 45 box).
   */
  readonly thumbnail?: HTMLCanvasElement | null;
  /** A layer group: its layers are the rows just below it naming it `parent`. */
  readonly group?: boolean;
  /** The group this layer is in (left out or null: none). */
  readonly parent?: number | null;
  /** A group folded shut: its layers' rows are hidden. */
  readonly folded?: boolean;
}

/** How long a finger or pen must rest on a row before it picks it up, in ms. */
const HOLD_MS = 300;
/**
 * How far (CSS px) a pointer may move and still be a tap or a hold; past
 * it, the direction decides: sideways swipes the tray, up or down scrolls
 * (or, with a mouse, drags).
 */
const SLOP = 8;
/** Each tray button's width, in CSS px: the tray is as wide as its buttons. */
const TRAY_BUTTON = 44;

/**
 * A pointer that went down on a row, until it's clear what it's doing:
 * `pending` (a tap, or a hold not yet long enough), `swipe` (sliding the
 * tray), `drag` (moving the row; see `#drag`) or `scroll` (the browser's,
 * which will cancel the pointer).
 */
interface Press {
  id: number;
  pointerId: number;
  x: number;
  y: number;
  mode: "pending" | "swipe" | "drag" | "scroll";
  /** The hold timer, while pending (touch and pen only). */
  timer: number;
  /** Where the row's face was when the press began (0, or the tray open). */
  base: number;
}

export class Layers extends LitElement {
  static override properties = {
    layers: { attribute: false },
    active: { type: Number },
    preview: { state: true },
    opened: { state: true },
    slide: { state: true },
    renaming: { state: true },
  };

  declare layers: readonly LayerRow[];
  declare active: number;
  /**
   * While a row is dragged: where it would land now (`dropAt`), shown as
   * the list's order and the row's indent; null otherwise, when `layers`
   * is shown as it is.
   */
  declare preview: Drop | null;
  /** The row whose tray is open, if any. */
  declare opened: number | null;
  /** A swipe in progress: its row, and how far its face has slid (≤ 0). */
  declare slide: { id: number; x: number } | null;
  /** The row whose name is a text field, if any. */
  declare renaming: number | null;

  #press: Press | null = null;
  /** The drag in progress: which layer, which pointer, and the grab offset. */
  #drag: { id: number; pointerId: number; offset: number } | null = null;
  /** Set when a press turned into a swipe or drag, so its click isn't a tap. */
  #swallowClick = false;

  constructor() {
    super();
    this.layers = [];
    this.active = -1;
    this.preview = null;
    this.opened = null;
    this.slide = null;
    this.renaming = null;
  }

  static override styles = [
    base,
    css`
      :host {
        display: block;
        --mx-tap: 34px;
      }
      /* Rows stand apart by a space showing the panel's glass. */
      .list {
        display: flex;
        flex-direction: column;
        gap: var(--mx-gap);
        padding: var(--mx-gap);
      }
      /* A row is its tray (behind, at the right) and its face (on top),
         which slides left to show the tray. */
      .row {
        position: relative;
        overflow: hidden;
        min-height: 45px;
        /* No long-press callout or text selection on a held row (iOS). */
        -webkit-touch-callout: none;
      }
      .tray {
        position: absolute;
        inset: 0 0 0 auto;
        display: flex;
        align-items: center;
        justify-content: flex-end;
        background: var(--mx-slate);
      }
      .tray mx-icon-button {
        --mx-tap: ${TRAY_BUTTON}px;
        /* The row clips (it hides the tray): keep focus rings inside. */
        --mx-focus-offset: -3px;
      }
      /* The screen readers' way to the tray (see the header): in the
         accessibility tree, but not seen. */
      .unseen {
        position: absolute;
        width: 1px;
        height: 1px;
        overflow: hidden;
        clip-path: inset(50%);
      }
      .face {
        position: relative;
        z-index: 1; /* over the tray, which comes after it */
        display: flex;
        align-items: center;
        gap: 6px;
        min-height: 45px;
        padding: 0 4px;
        background: var(--mx-paper);
        cursor: pointer;
        /* Up and down pan the list (the browser's scroll); sideways moves
           come here, for the swipe. */
        touch-action: pan-y pinch-zoom; /* pinch stays, as everywhere (shared.ts) */
      }
      /* Gliding open or shut after a swipe, or on a tap; never while a
         finger is moving it. */
      .face.settling {
        transition: transform 0.15s ease-out;
      }
      .row.active .face {
        background: var(--mx-sky);
      }
      /* Colorize's working layers (owner, 2026-12-29: a color highlight, as
         they're different and temporary): the focus teal down the edge,
         and a tint of it, dashed off from the rows around. */
      .row.working .face {
        box-shadow: inset 4px 0 0 var(--mx-focus);
        background: color-mix(in srgb, var(--mx-focus) 14%, var(--mx-paper));
        outline: 1px dashed var(--mx-focus);
        outline-offset: -1px;
      }
      .row.working.active .face {
        background: color-mix(in srgb, var(--mx-focus) 22%, var(--mx-sky));
      }
      /* A group's layers: indented under it, along a slate rule. */
      .row.child .face {
        padding-left: 20px;
      }
      .row.child .face::before {
        content: "";
        position: absolute;
        left: 8px;
        top: 0;
        bottom: 0;
        width: 2px;
        background: var(--mx-slate);
        opacity: 0.35;
      }
      /* A group's chevron, before its folder, narrower than other buttons. */
      .fold {
        --mx-tap: 28px;
        flex: none;
      }
      /* A group's thumbnail: its layers' picture, framed as a folder (an
         outline hugging the picture, and a tab on its top left like the
         folder icon's) in the same 60 × 45 box as a layer's. The host
         draws it to fit 50 × 33 so the frame (2px a side) and the tab
         (6px) fit too. The margin above the frame makes room for the tab. */
      .thumb .folder {
        position: relative;
        display: grid;
        margin-top: 6px;
        border: 2px solid var(--mx-slate);
        border-radius: 0 2px 2px 2px;
      }
      .thumb .folder::before {
        content: "";
        position: absolute;
        bottom: 100%;
        left: -2px; /* over the frame's left edge, flush with it */
        width: max(14px, 45%);
        height: 6px;
        background: var(--mx-slate);
        /* Square on the left, a slanted right edge: a folder's tab. */
        clip-path: polygon(0 0, 70% 0, 100% 100%, 0 100%);
        border-radius: 2px 0 0 0;
      }
      /* The row being dragged: lifted above the others. */
      .row.dragging {
        z-index: 1;
        box-shadow: var(--mx-shadow);
        cursor: grabbing;
      }
      /* The thumbnail: the layer, whole and unblurred, centred in a fixed
         box whatever the canvas's shape. Thumbnails shrink by whole steps
         (thumbnail-fit.ts in the app), so one is often a little smaller
         than the box: the transparency checker goes behind the thumbnail
         only, not the box, or that leftover margin would look like empty
         paint (owner: a solid layer must look solid to its edges). */
      .thumb {
        flex: none;
        width: 60px;
        height: 45px;
        display: grid;
        place-items: center;
        overflow: hidden; /* the host sizes thumbnails to fit; never scaled here */
        /* As tall as the row, which clips: keep the focus ring inside. */
        --mx-focus-offset: -3px;
      }
      .thumb canvas {
        display: block;
        image-rendering: pixelated;
        background: repeating-conic-gradient(#dcdcdc 0 25%, #ffffff 0 50%) 0 0 / 8px 8px;
      }
      /* The name: plain text, part of the row (tap selects, a hold drags),
         or a text field while renaming. */
      .name {
        flex: 1;
        min-width: 0;
        padding: 8px 4px;
        font-size: 15px;
        color: var(--mx-text-strong);
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      input.name {
        border: none;
        font: inherit;
        font-size: 15px;
        background: var(--mx-paper);
        outline: 2px solid var(--mx-focus);
        outline-offset: -2px;
        -webkit-user-select: text;
        user-select: text;
      }
      /* Marks on the row, only shown (their switches are in the tray): a
         reference layer's bookmark before the name, a lock after it. */
      .mark {
        flex: none;
        width: 16px;
        height: 16px;
        color: var(--mx-slate);
      }
      .mark.reference {
        margin-left: 6px;
      }
      .mark svg {
        display: block;
        width: 100%;
        height: 100%;
      }
      /* Unlocked, in the tray: shown faintly, as the usual state. */
      .tray .lock.none {
        opacity: 0.6;
      }
    `,
  ];

  // ----- the tray -----------------------------------------------------------------

  /**
   * The tray's buttons for `layer`: lock, reference, duplicate, rename.
   * Colorize's working layers have only lock and rename, groups no
   * reference (see `#trayWidth`).
   */
  #trayButtons(layer: LayerRow) {
    const lock = LOCKS[layer.lock ?? "none"];
    const working = (layer.role ?? "none") !== "none";
    // Not quiet: the icon button's own slate with a sky icon is the tray's
    // look, and a toggle that's on shows pressed (sky, slate icon).
    const button = (icon: IconName, label: string, act: () => void, cls = "", on?: boolean) => html`
      <mx-icon-button
        class=${cls}
        icon=${icon}
        label=${label}
        ?toggle=${on !== undefined}
        ?active=${on ?? false}
        @click=${(e: Event) => {
          e.stopPropagation(); // not a tap on the row
          act();
        }}
      ></mx-icon-button>
    `;
    return [
      button(
        lock.icon,
        lock.label,
        () => emit(this, "layer-lock", { id: layer.id, lock: lock.next }),
        `lock ${layer.lock ?? "none"}`,
      ),
      working || layer.group
        ? nothing
        : button(
            "reference",
            // One label, on or off: the button's pressed state says which
            // (a label that flipped too would announce the state twice).
            "reference layer (lineart)",
            () => emit(this, "layer-reference", { id: layer.id, reference: !layer.reference }),
            "",
            Boolean(layer.reference),
          ),
      working
        ? nothing
        : button("duplicate", "duplicate", () => {
            this.#closeTray();
            emit(this, "layer-duplicate", { id: layer.id });
          }),
      button("edit", "rename", () => this.#startRename(layer.id)),
    ];
  }

  /** How wide `layer`'s tray is (CSS px): how far its face slides open. */
  #trayWidth(layer: LayerRow) {
    const buttons = (layer.role ?? "none") !== "none" ? 2 : layer.group ? 3 : 4;
    return buttons * TRAY_BUTTON;
  }

  /**
   * Put the open tray away. If keyboard focus was on one of its buttons,
   * it goes back to that row's thumbnail: the tray turns inert as it
   * closes, and a focused element turning inert drops focus to the page.
   */
  #closeTray() {
    const focused = this.shadowRoot?.activeElement;
    const row = focused?.closest(".tray")?.closest<HTMLElement>(".row");
    this.opened = null;
    if (row) {
      void this.updateComplete.then(() => row.querySelector<HTMLElement>(".thumb")?.focus());
    }
  }

  /** Keys on a tray's buttons: arrow right or Escape put it away. */
  #trayKey(e: KeyboardEvent) {
    if (e.key === "ArrowRight" || e.key === "Escape") {
      e.preventDefault();
      this.#closeTray();
    }
  }

  /** Where `layer`'s face sits now (CSS px, ≤ 0). */
  #faceX(layer: LayerRow) {
    if (this.slide?.id === layer.id) return this.slide.x;
    return this.opened === layer.id ? -this.#trayWidth(layer) : 0;
  }

  // ----- renaming -----------------------------------------------------------------

  #startRename(id: number) {
    this.opened = null;
    this.renaming = id;
    // Focus the field once it's drawn, its text selected to type over.
    void this.updateComplete.then(() => {
      const input = this.renderRoot.querySelector<HTMLInputElement>("input.name");
      input?.focus();
      input?.select();
    });
  }

  #renameKey(e: KeyboardEvent, row: LayerRow) {
    // Keys pressed while an input method (IME) is composing text belong to
    // it: Enter there picks a word. (WebKit can report the committing Enter
    // as keyCode 229 with isComposing false.)
    if (e.isComposing || e.keyCode === 229) return;
    const input = e.currentTarget as HTMLInputElement;
    if (e.key === "Escape") input.value = row.name; // = no change
    if (e.key === "Enter" || e.key === "Escape") input.blur();
  }

  #renameDone(e: FocusEvent, row: LayerRow) {
    const name = (e.currentTarget as HTMLInputElement).value.trim();
    this.renaming = null;
    // An empty name would leave nothing to see: keep the old one.
    if (name !== "" && name !== row.name) emit(this, "layer-rename", { id: row.id, name });
  }

  // ----- pressing: tap, swipe, hold to drag ----------------------------------------
  // The handlers sit on the list, which never moves, rather than on rows:
  // while dragging, rows are rearranged under the pointer, and Lit moves
  // their elements around, which could cost one its pointer capture.

  #down(e: PointerEvent) {
    if (!e.isPrimary || e.button !== 0) return;
    // A mouse press still pending here is stale: it was let go outside the
    // list, which (holding no capture yet) never heard. Forget it.
    if (this.#press?.mode === "pending") this.#endPress();
    if (this.#press || this.#drag) return;
    const target = e.target as Element;
    // The tray's buttons and the name being typed in are theirs. (The eye
    // isn't: a swipe often starts on it, at the row's right end. A tap on
    // it still reaches it, and `#faceButton` ignores the click a swipe ends
    // with. Likewise a group's chevron.)
    if (target.closest(".tray, input")) return;
    const face = target.closest<HTMLElement>(".face");
    const id = Number(face?.closest<HTMLElement>(".row")?.dataset.id);
    const layer = this.layers.find((l) => l.id === id);
    if (!face || !layer) return;
    this.#swallowClick = false;
    const press: Press = {
      id,
      pointerId: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      mode: "pending",
      timer: 0,
      base: this.#faceX(layer),
    };
    // A finger or pen picks the row up by resting on it (a mouse drags at
    // once, below): a quick swipe up or down is the list's scroll.
    if (e.pointerType !== "mouse") {
      press.timer = window.setTimeout(() => {
        if (this.#press === press && press.mode === "pending") {
          this.#startDrag(press, face, e.clientY);
        }
      }, HOLD_MS);
    }
    this.#press = press;
    // (No pointer capture yet: a tap's click must land on the row. A swipe
    // or drag takes the pointer, `#capture`.)
  }

  /** Forget a pending press (one that never became a swipe or drag). */
  #endPress() {
    if (this.#press) clearTimeout(this.#press.timer);
    this.#press = null;
  }

  /**
   * Keep a swiping or dragging pointer on the list, wherever it goes. (A
   * finger's pointer was the row's until now; the hand-over makes the row
   * lose it, which the list ignores: see `render`.)
   */
  #capture(pointerId: number) {
    this.renderRoot.querySelector<HTMLElement>(".list")?.setPointerCapture(pointerId);
  }

  #movePress(e: PointerEvent) {
    const press = this.#press;
    if (!press || e.pointerId !== press.pointerId) return;
    // No button held: a mouse let go outside the list before it took the
    // pointer. The press is over; treat it as cancelled (`#upPress`: not a
    // pointerup, so nothing is dropped and a tray goes back as it was).
    if (e.buttons === 0) {
      this.#upPress(e);
      return;
    }
    const dx = e.clientX - press.x;
    const dy = e.clientY - press.y;
    if (press.mode === "pending") {
      if (Math.hypot(dx, dy) < SLOP) return;
      clearTimeout(press.timer);
      if (Math.abs(dx) > Math.abs(dy)) {
        press.mode = "swipe";
        this.#capture(press.pointerId);
        // One tray open at a time: another row's closes.
        if (this.opened !== press.id) this.opened = null;
      } else if (e.pointerType === "mouse") {
        const face = this.#face(press.id);
        if (face) this.#startDrag(press, face, press.y);
      } else {
        press.mode = "scroll"; // the browser's: it will cancel this pointer
      }
    }
    if (press.mode === "swipe") {
      const layer = this.layers.find((l) => l.id === press.id);
      if (!layer) return;
      const x = Math.min(0, Math.max(-this.#trayWidth(layer), press.base + dx));
      this.slide = { id: press.id, x };
      this.#swallowClick = true;
    }
    if (press.mode === "drag") this.#moveDrag(e);
  }

  #upPress(e: PointerEvent) {
    const press = this.#press;
    if (!press || e.pointerId !== press.pointerId) return;
    clearTimeout(press.timer);
    this.#press = null;
    if (press.mode === "swipe") {
      // Past halfway open, it opens; otherwise it shuts. A cancelled
      // pointer puts it back as it was.
      const layer = this.layers.find((l) => l.id === press.id);
      const x = this.slide?.x ?? press.base;
      const cancelled = e.type !== "pointerup";
      const open = cancelled ? press.base < 0 : layer && x < -this.#trayWidth(layer) / 2;
      this.opened = open ? press.id : null;
      this.slide = null;
    }
    if (press.mode === "drag") this.#drop(e);
  }

  /** The face of the row for layer `id`, as shown. */
  #face(id: number) {
    return this.renderRoot.querySelector<HTMLElement>(`.row[data-id="${id}"] .face`);
  }

  // ----- dragging -----------------------------------------------------------------

  #startDrag(press: Press, face: HTMLElement, startY: number) {
    press.mode = "drag";
    this.#capture(press.pointerId);
    this.#swallowClick = true;
    this.opened = null;
    const box = face.getBoundingClientRect();
    this.#drag = {
      id: press.id,
      pointerId: press.pointerId,
      offset: startY - (box.top + box.height / 2),
    };
    // Where it is now: as if dropped back in place.
    const at = this.layers.findIndex((l) => l.id === press.id);
    this.preview = {
      order: this.layers.map((l) => l.id),
      parent: this.layers[at]?.parent ?? null,
      to: at,
    };
  }

  #moveDrag(e: PointerEvent) {
    const drag = this.#drag;
    if (!drag || e.pointerId !== drag.pointerId || !this.preview) return;
    // Near the top or bottom of whatever scrolls the list (the panel, when
    // there are many layers), scroll along so a row can travel far.
    const scroller = scrollParent(this);
    if (scroller) {
      const box = scroller.getBoundingClientRect();
      if (e.clientY < box.top + 24) scroller.scrollTop -= 8;
      else if (e.clientY > box.bottom - 24) scroller.scrollTop += 8;
    }
    // Where the dragged row's middle would be; the gap it's in is how many
    // of the other rows shown (not those it carries: a group's layers) have
    // their middle above that. Where that gap can't take it (a group into
    // a group), the last good place stays.
    const y = e.clientY - drag.offset;
    const moving = carried(this.layers, drag.id);
    const rows = [...this.renderRoot.querySelectorAll<HTMLElement>(".row")];
    const slot = rows.filter((r) => {
      if (moving.includes(Number(r.dataset.id))) return false;
      const b = r.getBoundingClientRect();
      return b.top + b.height / 2 < y;
    }).length;
    const drop = dropAt(this.layers, drag.id, slot);
    const now = this.preview;
    if (drop && (drop.to !== now.to || drop.parent !== now.parent)) this.preview = drop;
  }

  #drop(e: PointerEvent) {
    const drag = this.#drag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    const drop = this.preview;
    this.#drag = null;
    this.preview = null;
    // A cancelled pointer (the browser took it away) drops nothing.
    if (e.type === "pointerup" && drop && moves(this.layers, drag.id, drop)) {
      emit(this, "layer-move", { id: drag.id, to: drop.to, parent: drop.parent });
    }
  }

  // ----- tapping and keys ----------------------------------------------------------

  #tap(e: MouseEvent, layer: LayerRow) {
    // `detail` 0: a click made by the keyboard (Enter / Space), never the
    // tail of a swipe or drag.
    if (this.#swallowClick && e.detail !== 0) {
      this.#swallowClick = false;
      return;
    }
    // With a tray open, a tap (or Enter on a thumbnail) only puts it away.
    if (this.opened !== null) {
      this.#closeTray();
      return;
    }
    if (layer.id !== this.active) emit(this, "layer-select", { id: layer.id });
  }

  /**
   * A click on a button on the face (the eye, a group's chevron): `act`,
   * unless this click ends a swipe or drag that started on the button.
   */
  #faceButton(e: MouseEvent, act: () => void) {
    e.stopPropagation(); // not a tap on the row
    if (this.#swallowClick && e.detail !== 0) {
      this.#swallowClick = false;
      return;
    }
    act();
  }

  /** Keys on a row's thumbnail button: move, open or close the tray, rename. */
  #key(e: KeyboardEvent, layer: LayerRow) {
    const step = e.key === "ArrowUp" ? -1 : e.key === "ArrowDown" ? 1 : 0;
    if (step !== 0) {
      e.preventDefault(); // don't scroll the panel
      const drop = this.#stepped(layer.id, step);
      if (!drop) return;
      emit(this, "layer-move", { id: layer.id, to: drop.to, parent: drop.parent });
      // The row moves in the page, which drops keyboard focus: put it back
      // on its thumbnail, so repeated presses keep moving the same layer.
      void this.updateComplete.then(() =>
        this.renderRoot.querySelector<HTMLElement>(`.row[data-id="${layer.id}"] .thumb`)?.focus(),
      );
    } else if (e.key === "ArrowLeft") {
      e.preventDefault();
      this.opened = layer.id;
    } else if (e.key === "ArrowRight" || e.key === "Escape") {
      if (this.opened === layer.id) this.opened = null;
    } else if (e.key === "F2") {
      e.preventDefault();
      this.#startRename(layer.id);
    }
  }

  /**
   * Where layer `id` lands a gap up (`step` -1) or down (1) from where it
   * is, past gaps that change nothing or can't take it; null at the end.
   */
  #stepped(id: number, step: number): Drop | null {
    const moving = carried(this.layers, id);
    const at = this.layers.findIndex((l) => l.id === id);
    // Its gap now: how many of the other rows shown are above it.
    const others = this.layers.filter((l) => !moving.includes(l.id));
    const shown = shownRows(others);
    let slot = shown.filter((l) => this.layers.indexOf(l) < at).length;
    for (slot += step; slot >= 0 && slot <= shown.length; slot += step) {
      const drop = dropAt(this.layers, id, slot);
      if (drop && moves(this.layers, id, drop)) return drop;
    }
    return null;
  }

  // ----- rendering ----------------------------------------------------------------

  override render() {
    const id = this.active;
    const byId = new Map(this.layers.map((l) => [l.id, l]));
    // While dragging, the drag's order and the dragged row's group (dropping
    // any layer that vanished); then all but the layers of folded groups.
    const preview = this.preview;
    const drag = this.#drag;
    const rows = preview
      ? preview.order.flatMap((x) => {
          const l = byId.get(x);
          if (!l) return [];
          return x === drag?.id ? [{ ...l, parent: preview.parent }] : [l];
        })
      : this.layers;
    const shown = shownRows(rows);
    return html`
      <div
        class="list"
        @pointerdown=${this.#down}
        @pointermove=${this.#movePress}
        @pointerup=${this.#upPress}
        @pointercancel=${this.#upPress}
        @lostpointercapture=${(e: PointerEvent) => {
          // Only the list's own capture ending counts (not a row's, handed over).
          if (e.target === e.currentTarget) this.#upPress(e);
        }}
        @touchmove=${{
          // A held row being dragged: the touch began when the list still
          // scrolled (touch-action is fixed when a finger lands), so stop
          // the browser scrolling, which would cancel the drag. Likewise a
          // swipe, so a finger drifting up or down doesn't become a scroll.
          // (Non-passive, so the browser waits for this before scrolling:
          // the cost of being able to say no.)
          handleEvent: (e: TouchEvent) => {
            if (this.#drag || this.#press?.mode === "swipe") e.preventDefault();
          },
          passive: false,
        }}
        @contextmenu=${(e: Event) => {
          // A long press is a pick-up here, not the platform's menu.
          if (this.#press) e.preventDefault();
        }}
      >
        ${repeat(
          shown,
          (layer) => layer.id,
          (layer) => {
            const x = this.#faceX(layer);
            const open = x < 0;
            const lock = layer.lock ?? "none";
            return html`
              <div
                class="row ${layer.id === id ? "active" : ""} ${layer.id === drag?.id ? "dragging" : ""} ${(layer.role ?? "none") !== "none" ? "working" : ""} ${layer.parent != null ? "child" : ""}"
                data-id=${layer.id}
              >
                <div
                  class="face ${this.slide?.id === layer.id ? "" : "settling"}"
                  style=${x === 0 ? "" : `transform: translateX(${x}px)`}
                  @click=${(e: MouseEvent) => this.#tap(e, layer)}
                >
                  ${
                    layer.group
                      ? html`<mx-icon-button
                          class="fold"
                          quiet
                          icon=${layer.folded ? "collapsed" : "expanded"}
                          label=${layer.folded ? "unfold" : "fold"}
                          @click=${(e: MouseEvent) =>
                            this.#faceButton(e, () =>
                              emit(this, "layer-fold", { id: layer.id, folded: !layer.folded }),
                            )}
                        ></mx-icon-button>`
                      : nothing
                  }
                  <button
                    class="thumb"
                    aria-label=${
                      layer.id === id
                        ? `${layer.name} (selected; arrow keys move, left arrow for actions, F2 renames)`
                        : `select ${layer.name}`
                    }
                    aria-current=${layer.id === id ? "true" : nothing}
                    @keydown=${(e: KeyboardEvent) => this.#key(e, layer)}
                  >
                    ${
                      layer.group
                        ? html`<span class="folder">${layer.thumbnail ?? nothing}</span>`
                        : (layer.thumbnail ?? nothing)
                    }
                  </button>
                  <button
                    class="unseen"
                    tabindex="-1"
                    aria-label="actions for ${layer.name}"
                    aria-expanded=${String(open)}
                    @click=${(e: Event) => {
                      e.stopPropagation(); // not a tap on the row
                      this.opened = open ? null : layer.id;
                    }}
                  ></button>
                  ${
                    layer.reference
                      ? html`<span class="mark reference" title="reference layer" role="img" aria-label="reference layer"
                          >${unsafeSVG(ICONS.reference)}</span
                        >`
                      : nothing
                  }
                  ${
                    this.renaming === layer.id
                      ? html`<input
                          class="name"
                          .value=${layer.name}
                          aria-label="layer name"
                          enterkeyhint="done"
                          spellcheck="false"
                          @keydown=${(e: KeyboardEvent) => this.#renameKey(e, layer)}
                          @blur=${(e: FocusEvent) => this.#renameDone(e, layer)}
                          @click=${(e: Event) => e.stopPropagation()}
                        />`
                      : html`<span class="name">${layer.name}</span>`
                  }
                  ${
                    lock !== "none"
                      ? html`<span class="mark lock" title=${LOCKS[lock].name} role="img"
                          aria-label=${LOCKS[lock].name}
                          >${unsafeSVG(ICONS[LOCKS[lock].icon])}</span
                        >`
                      : nothing
                  }
                  <mx-icon-button
                    quiet
                    icon=${layer.visible ? "visible" : "hidden"}
                    label=${layer.visible ? "hide" : "show"}
                    @click=${(e: MouseEvent) =>
                      this.#faceButton(e, () =>
                        emit(this, "layer-visibility", { id: layer.id, visible: !layer.visible }),
                      )}
                  ></mx-icon-button>
                </div>
                <!-- After the face, so its buttons come next in the tab
                     order; the face sits above it (z-index) until it slides. -->
                <div
                  class="tray"
                  style="width: ${this.#trayWidth(layer)}px"
                  ?inert=${!open}
                  @keydown=${this.#trayKey}
                >
                  ${this.#trayButtons(layer)}
                </div>
              </div>
            `;
          },
        )}
      </div>
    `;
  }
}

customElements.get("mx-layers") ?? customElements.define("mx-layers", Layers);
