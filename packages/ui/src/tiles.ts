/**
 * `<mx-tiles>`: a grid of tiles, each a small picture and a name, one of
 * them selected. For picking from a library: brushes (the picture is a
 * stroke made with the brush), tips (the tip's shape), textures. The host
 * draws the pictures (with the real engine) and hands them over as image
 * URLs, so the same picture can show in several places at once.
 *
 * **Groups** (owner, 2026-12-27): `tiles` may hold groups among the tiles,
 * one level deep. A group shows as a header (▾ name, how many it holds)
 * with its tiles under it, a little in; tapping the header folds it shut
 * (▸), and a folded group holding the selected tile lights its header
 * instead. The host owns whether each group is open: the header only asks
 * (`group-open`), so every list showing the same library agrees.
 *
 * **Arranging** (`arrange`): a long press on a tile or a group's header
 * picks it up (with a mouse, a press and a drag is enough); it then follows
 * the pointer, a bar showing where it would land, and letting go sends
 * `tile-move`. A tile can go anywhere: between tiles, into a group (onto
 * its header, or among its tiles), out of one. A group moves whole, only
 * among the ungrouped tiles and other groups (tile-drop.ts has the rules).
 * Dragging near the top or bottom of the scrolling box the list is in
 * scrolls it. Tapping a group's name renames it (its ▸ / ▾ and count still
 * fold it); an empty group gets a delete button (only empty ones: a full
 * group is emptied first) and, open, a space to drop into. From the
 * keyboard, Alt + arrow keys move the focused tile or group one place
 * within its group (or the top level).
 *
 * Properties: `tiles` (`Tile`s and `TileGroup`s, in order), `active` (the
 * selected id), `columns` (default 3), `arrange` (dragging and group
 * editing on). Style: `--mx-tile-image` sets the pictures' height (default
 * 30px; wide pictures want one column and more height); `--mx-tile-columns`
 * overrides `columns` (so a layout can change it); `--mx-tile-label-lines`
 * (default 1) and `--mx-tile-label-size` (default 12px) give names more
 * room (textures: names tell near-alike patterns apart). A name too long
 * still ends in "…"; its tile's tooltip has it all.
 *
 * Methods: `renameGroup(id)` opens group `id`'s name for typing (e.g. a
 * group just made).
 *
 * Events: `tile-select` `{ id }`; while arranging, `tile-move` `{ id, group,
 * before }` (entry `id`, a tile or a group, goes into `group`, null for
 * ungrouped, just before entry `before` there, null for at the end),
 * `group-rename` `{ id, name }` and `group-delete` `{ id }` (an empty
 * group); and always `group-open` `{ id, open }`.
 */
import { css, html, LitElement, nothing, type TemplateResult } from "lit";
import { unsafeSVG } from "lit/directives/unsafe-svg.js";
import { ICONS } from "./icons";
import { base, emit, scrollParent } from "./shared";
import { type Box, type Drop, type DropScene, findDrop } from "./tile-drop";

export interface Tile {
  readonly id: string;
  readonly label: string;
  /** A picture URL (e.g. a canvas's `toDataURL()`), shown pixelated. */
  readonly image?: string;
  /** Shown faded, to set others apart (e.g. what's in use, while unused things are picked out). */
  readonly dim?: boolean;
  /**
   * A word or two on the tile's corner (e.g. "unused"). A folded group
   * shows how many of its tiles are tagged, under the first one's tag: a
   * list's tags are expected to all say the same thing.
   */
  readonly tag?: string;
}

/** A group of tiles, with a header to fold it by. */
export interface TileGroup {
  readonly id: string;
  readonly label: string;
  /** Whether its tiles show, or only its header. */
  readonly open: boolean;
  readonly tiles: readonly Tile[];
}

/** What `tiles` holds: tiles, and groups of them. */
export type TileEntry = Tile | TileGroup;

/** Whether `entry` is a group (it has tiles of its own). */
export const isTileGroup = (entry: TileEntry): entry is TileGroup => "tiles" in entry;

/** How long a touch or pen must press to pick something up, in ms (as the hotbar). */
const LONG_PRESS_MS = 450;
/** How far a pointer may wander (CSS px) and still be a press: further is a scroll (or a mouse drag). */
const PRESS_SLOP = 10;
/** Within this far of the scrolling box's top or bottom (CSS px), a drag scrolls it. */
const SCROLL_EDGE = 40;
/** The fastest a drag scrolls, in CSS px a frame. */
const SCROLL_SPEED = 16;
/** How far (CSS px) the pointer may stray to the list's sides and still drop. */
const SIDE_SLACK = 24;

export class Tiles extends LitElement {
  static override properties = {
    tiles: { attribute: false },
    active: { type: String },
    columns: { type: Number },
    arrange: { type: Boolean, reflect: true },
    lifted: { state: true },
    drop: { state: true },
    renaming: { state: true },
  };

  declare tiles: readonly TileEntry[];
  declare active: string;
  declare columns: number;
  declare arrange: boolean;
  /**
   * The id of the tile or group being dragged, or null for none. (Null, not
   * "": "" is a real id, such as the brush editor's "solid" texture.)
   */
  declare lifted: string | null;
  /** Where the dragged one would land if let go now (null: nowhere). */
  declare drop: Drop | null;
  /** The group whose name is being typed, or null for none. */
  declare renaming: string | null;

  /**
   * A press that may become a drag: what it's on, which pointer, where it
   * went down and where it is now, and (touch and pen) the long press's
   * timer. A mouse needs no long press: it can't scroll by dragging.
   */
  #press: {
    id: string;
    group: boolean;
    pointerId: number;
    x: number;
    y: number;
    lastX: number;
    lastY: number;
    mouse: boolean;
    timer: number;
  } | null = null;
  /**
   * The drag in progress: what, which pointer, where the pointer went down
   * (`x0`, `y0`) and is now, the scrolling box and how far it was scrolled
   * at the start (the lifted element must follow scrolling as well as the
   * pointer), and the animation frame keeping the edge scrolling going.
   */
  #drag: {
    id: string;
    group: boolean;
    pointerId: number;
    x0: number;
    y0: number;
    x: number;
    y: number;
    scroller: HTMLElement | null;
    scroll0: number;
    frame: number;
  } | null = null;
  /** Set when a press became a drag, so the click that ends it isn't a tap. */
  #swallowClick = false;
  /** Whether the last measured tiles sat side by side (the drop bar stands up between them). */
  #across = false;
  /** Set by `renameGroup`: focus the name field once it's on the page. */
  #focusName = false;

  constructor() {
    super();
    this.tiles = [];
    this.active = "";
    this.columns = 3;
    this.arrange = false;
    this.lifted = null;
    this.drop = null;
    this.renaming = null;
  }

  static override styles = [
    base,
    css`
      :host {
        display: block;
        /* iPad: a long press (which picks a tile up) mustn't open the
           picture's "save image" menu. */
        -webkit-touch-callout: none;
      }
      /* Tiles and groups stand apart by a space showing the glass behind
         (also where a last row isn't full). */
      .list {
        display: flex;
        flex-direction: column;
        gap: var(--mx-gap);
        padding: var(--mx-gap);
      }
      .tiles {
        display: grid;
        gap: var(--mx-gap);
      }
      .tile {
        position: relative; /* for its tag and drop bar */
        display: flex;
        flex-direction: column;
        align-items: center;
        gap: 2px;
        min-width: 0;
        padding: 4px 2px 3px;
        background: var(--mx-paper);
        font-size: 12px;
        color: var(--mx-text);
      }
      .tile.active {
        background: var(--mx-sky);
        color: var(--mx-slate);
      }
      .tile.dim {
        opacity: 0.35;
      }
      /* The name: up to --mx-tile-label-lines lines, then "…". Every tile
         keeps room for all its lines, so a row's pictures line up, and a
         shorter name sits in the middle of that room (owner). The outer
         box centers; the inner one clamps (line clamping needs its own
         display, so it can't also center). */
      .label {
        --lines: var(--mx-tile-label-lines, 1);
        max-width: 100%;
        font-size: var(--mx-tile-label-size, 12px);
        line-height: 1.2;
        min-height: calc(var(--lines) * 1.2em);
        display: flex;
        align-items: center;
        justify-content: center;
      }
      .label span {
        max-width: 100%;
        text-align: center;
        overflow-wrap: anywhere; /* a long word breaks rather than vanishing */
        display: -webkit-box;
        -webkit-box-orient: vertical;
        -webkit-line-clamp: var(--lines);
        line-clamp: var(--lines);
        overflow: hidden;
      }
      /* Pictures are pixel art: enlarged 2×, never blurred, any shape fits.
         Never dragged by the browser itself (a mouse drag on a picture
         would start the browser's own drag and drop, taking the pointer). */
      img {
        height: var(--mx-tile-image, 30px);
        max-width: 100%;
        object-fit: contain;
        image-rendering: pixelated;
        pointer-events: none;
        -webkit-user-drag: none;
      }
      .blank {
        height: var(--mx-tile-image, 30px);
      }
      /* A tag: small type in the tile's top right corner, slate like a
         button so it reads at a glance. In a header it sits in line. */
      .tag {
        position: absolute;
        top: 2px;
        right: 2px;
        padding: 0 3px;
        font-family: var(--mx-font-small);
        font-size: 9px;
        line-height: 13px;
        background: var(--mx-slate);
        color: var(--mx-sky);
      }
      .head .tag {
        position: static;
        flex: none;
      }

      /* ----- groups ----- */
      .group {
        position: relative; /* for its drop bar */
        display: flex;
        flex-direction: column;
        gap: var(--mx-gap);
      }
      /* A group's tiles sit a little in from its header: they belong to it.
         A little more space after a group marks where it ends, so the
         ungrouped tiles after it don't read as more of it. */
      .group > .tiles,
      .group > .empty {
        margin-left: 10px;
      }
      .group + .tiles {
        margin-top: var(--mx-gap);
      }
      /* The header: a slim raised bar, like the studio's toolbars. */
      .head {
        display: flex;
        align-items: center;
        min-height: 30px;
        background: var(--mx-title);
        box-shadow: var(--mx-raise);
      }
      /* Folded with the selected tile inside: the header stands in for it. */
      .head.holds-active {
        background: var(--mx-sky);
        color: var(--mx-slate);
      }
      /* The header's parts fill its height, so each is easy to hit. */
      .fold,
      .chevron,
      .group-name,
      .counts {
        align-self: stretch;
        display: flex;
        align-items: center;
        font-size: 13px;
        color: var(--mx-text-strong);
      }
      .fold,
      .chevron {
        flex: none;
        padding: 0 4px 0 6px;
      }
      /* Outside arranging, one button: the whole header folds. */
      .fold.whole {
        flex: 1;
        min-width: 0;
        gap: 5px;
        padding-right: 6px;
        text-align: left;
      }
      .fold svg,
      .chevron svg {
        flex: none;
        width: 13px;
        height: 13px;
      }
      .group-name {
        flex: 1;
        min-width: 0;
        padding: 0 4px 0 0;
        text-align: left;
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
      }
      /* While arranging, the name is a button: say so the way text fields do. */
      button.group-name {
        cursor: text;
      }
      /* (Centred, not stretched: a block that fills the header's height
         puts its text at the top.) */
      .fold.whole .group-name {
        display: block;
        align-self: center;
        padding: 0;
      }
      .counts {
        flex: none;
        gap: 5px;
        padding: 0 6px;
        cursor: pointer;
      }
      .count {
        flex: none;
        font-family: var(--mx-font-small);
        font-size: 11px;
        font-weight: 500;
      }
      .head .control {
        flex: none;
        width: 28px;
        height: 28px;
        padding: 7px;
        color: var(--mx-slate);
      }
      .head .control svg {
        display: block;
        width: 100%;
        height: 100%;
      }
      .name-field {
        flex: 1;
        min-width: 0;
        margin: 2px;
        padding: 3px 4px;
        border: none;
        font: inherit;
        font-size: 13px;
        background: var(--mx-paper);
        color: var(--mx-text-strong);
        outline: 2px solid var(--mx-focus);
        outline-offset: -2px;
      }
      /* An open group with nothing in it yet, while arranging: room to drop into. */
      .empty {
        padding: 8px 6px;
        font-family: var(--mx-font-small);
        font-size: 12px;
        font-weight: 500;
        background: var(--mx-paper);
        opacity: 0.6;
      }

      /* ----- dragging ----- */
      /* What's being dragged lifts and follows the pointer (moved there by
         its translate, set as the pointer moves). It takes no pointer
         events: the list keeps them for the whole drag. */
      .lifted {
        z-index: 2;
        pointer-events: none;
        box-shadow: var(--mx-shadow);
        opacity: 0.85; /* the drop bar under it shows through */
      }
      /* Where it would land: a slate bar in the gap beside, above or below
         an element, or a lit header for "into this group". */
      .drop-before::after,
      .drop-after::after,
      .end.drop::after {
        content: "";
        position: absolute;
        left: 0;
        right: 0;
        height: 2px;
        background: var(--mx-slate);
        pointer-events: none;
      }
      .drop-before::after {
        top: calc(var(--mx-gap) / -2 - 1px);
      }
      .drop-after::after {
        bottom: calc(var(--mx-gap) / -2 - 1px);
      }
      /* Tiles side by side: the bar stands up between them instead. */
      .across .tile.drop-before::after,
      .across .tile.drop-after::after {
        top: 0;
        bottom: 0;
        width: 2px;
        height: auto;
      }
      .across .tile.drop-before::after {
        left: calc(var(--mx-gap) / -2 - 1px);
        right: auto;
      }
      .across .tile.drop-after::after {
        right: calc(var(--mx-gap) / -2 - 1px);
        left: auto;
      }
      .group.drop-into .head {
        background: var(--mx-sky);
        box-shadow: inset 0 0 0 2px var(--mx-slate);
      }
      /* While dragging, room below everything to drop "at the end, ungrouped". */
      .end {
        position: relative;
        height: 36px;
      }
      .end.drop::after {
        top: calc(var(--mx-gap) / -2 - 1px);
      }
    `,
  ];

  // ----- groups' names ------------------------------------------------------------

  /** Open group `id`'s name for typing (Return keeps it, Escape doesn't). */
  renameGroup(id: string) {
    this.renaming = id;
    this.#focusName = true;
  }

  override updated() {
    // The name field appears once the group does (a group just made may
    // only arrive with the host's next `tiles`).
    if (!this.#focusName) return;
    const field = this.renderRoot.querySelector<HTMLInputElement>(".name-field");
    if (!field) return;
    this.#focusName = false;
    field.focus();
    field.select();
  }

  /**
   * A press anywhere in the list but on the name being typed ends the
   * typing. Leaving the field does that already (keeping the name), but a
   * field that never got focus (a browser may refuse it) would otherwise
   * stay open, its header unable to fold or move.
   */
  #endRenaming(pressed: Element) {
    const field = this.renderRoot.querySelector<HTMLInputElement>(".name-field");
    if (!field || field === pressed) return;
    // Leaving a focused field keeps what was typed (#nameDone); one never
    // focused has nothing typed, so it just closes.
    if (this.shadowRoot?.activeElement === field) field.blur();
    else this.renaming = null;
  }

  #nameKey(e: KeyboardEvent, group: TileGroup) {
    // Keys while an input method (IME) is composing belong to it (as layers.ts).
    if (e.isComposing || e.keyCode === 229) return;
    const field = e.currentTarget as HTMLInputElement;
    if (e.key === "Escape") field.value = group.label; // = no change
    if (e.key === "Enter" || e.key === "Escape") field.blur();
  }

  #nameDone(e: FocusEvent, group: TileGroup) {
    const name = (e.currentTarget as HTMLInputElement).value.trim();
    this.renaming = null;
    // A blank name would leave the header empty: keep the old one.
    if (name !== "" && name !== group.label) emit(this, "group-rename", { id: group.id, name });
  }

  // ----- pressing and dragging ------------------------------------------------------
  // The handlers sit on the list, which stays put while what's dragged
  // moves (as in the hotbar and layers). A long press picks up; a touch that
  // moves before that is a scroll and is left to the browser.

  #down(e: PointerEvent) {
    const target = e.target as Element;
    this.#endRenaming(target);
    if (!this.arrange || !e.isPrimary || e.button !== 0 || this.#drag) return;
    this.#swallowClick = false;
    if (target.closest(".control, .name-field")) return; // a header's buttons, or typing
    const tile = target.closest<HTMLElement>("[data-tile]");
    const id = tile ? tile.dataset.tile : target.closest<HTMLElement>("[data-head]")?.dataset.head;
    if (id === undefined) return;
    this.#cancelPress();
    const mouse = e.pointerType === "mouse";
    this.#press = {
      id,
      group: !tile,
      pointerId: e.pointerId,
      x: e.clientX,
      y: e.clientY,
      lastX: e.clientX,
      lastY: e.clientY,
      mouse,
      timer: mouse ? 0 : window.setTimeout(() => this.#pickUp(), LONG_PRESS_MS),
    };
  }

  #move(e: PointerEvent) {
    const press = this.#press;
    if (press && e.pointerId === press.pointerId) {
      press.lastX = e.clientX;
      press.lastY = e.clientY;
      if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > PRESS_SLOP) {
        // A mouse picks up by dragging; a finger or pen dragging is scrolling.
        if (press.mouse) this.#pickUp();
        else this.#cancelPress();
      }
    }
    const drag = this.#drag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    drag.x = e.clientX;
    drag.y = e.clientY;
    this.#follow();
  }

  #up(e: PointerEvent) {
    // Taking the pointer over from the tile it landed on (a touch is held
    // by what it first touched) makes that tile lose it: only the list's
    // own loss ends a drag. (The event bubbles up here from the tile.)
    if (e.type === "lostpointercapture" && e.target !== e.currentTarget) return;
    if (this.#press?.pointerId === e.pointerId) this.#cancelPress();
    const drag = this.#drag;
    if (!drag || e.pointerId !== drag.pointerId) return;
    // Only a real release drops: a cancelled pointer (the browser took it,
    // or the capture was lost) puts it back.
    const drop = e.type === "pointerup" ? this.drop : null;
    this.#endDrag();
    if (drop) emit(this, "tile-move", { id: drag.id, ...drop.place });
  }

  #cancelPress() {
    if (this.#press) clearTimeout(this.#press.timer);
    this.#press = null;
  }

  /** The press becomes a drag: lift what it's on, and keep the pointer on the list. */
  #pickUp() {
    const press = this.#press;
    const list = this.renderRoot.querySelector<HTMLElement>(".list");
    this.#cancelPress();
    if (!press || !list) return;
    try {
      list.setPointerCapture(press.pointerId); // throws if the pointer is already gone
    } catch {
      return;
    }
    this.#swallowClick = true;
    const scroller = scrollParent(this);
    this.#drag = {
      id: press.id,
      group: press.group,
      pointerId: press.pointerId,
      x0: press.x,
      y0: press.y,
      x: press.lastX,
      y: press.lastY,
      scroller,
      scroll0: scroller?.scrollTop ?? 0,
      frame: requestAnimationFrame(this.#edgeScroll),
    };
    this.lifted = press.id;
    // A lifted group folds (it moves whole), which moves what's below it:
    // measure once that's on the page.
    void this.updateComplete.then(() => this.#follow());
  }

  /** Keep the lifted element under the pointer, and work out where it would land. */
  #follow() {
    const drag = this.#drag;
    if (!drag) return;
    const scrolled = (drag.scroller?.scrollTop ?? 0) - drag.scroll0;
    const dx = drag.x - drag.x0;
    const dy = drag.y - drag.y0 + scrolled;
    const lifted = this.#liftedElement();
    if (lifted) lifted.style.translate = `${dx}px ${dy}px`;
    const box = this.getBoundingClientRect();
    const beside = drag.x >= box.left - SIDE_SLACK && drag.x <= box.right + SIDE_SLACK;
    const scene = this.#scene(lifted, dx, dy);
    this.#across = scene.across;
    const drop = beside ? findDrop(scene, drag.id, drag.group, drag.x, drag.y) : null;
    if (JSON.stringify(drop) !== JSON.stringify(this.drop)) this.drop = drop;
  }

  /**
   * While the pointer is near the scrolling box's top or bottom, scroll it
   * a little every frame (faster the closer it is), so a tile can travel
   * further than the box shows, even while the pointer holds still.
   */
  #edgeScroll = () => {
    const drag = this.#drag;
    if (!drag) return;
    const s = drag.scroller;
    if (s) {
      const box = s.getBoundingClientRect();
      const into =
        Math.max(box.top + SCROLL_EDGE - drag.y, 0) -
        Math.max(drag.y - (box.bottom - SCROLL_EDGE), 0);
      if (into !== 0) {
        const step = Math.min(
          Math.ceil((Math.abs(into) / SCROLL_EDGE) * SCROLL_SPEED),
          SCROLL_SPEED,
        );
        const before = s.scrollTop;
        s.scrollTop -= Math.sign(into) * step;
        if (s.scrollTop !== before) this.#follow();
      }
    }
    drag.frame = requestAnimationFrame(this.#edgeScroll);
  };

  #endDrag() {
    const drag = this.#drag;
    if (!drag) return;
    cancelAnimationFrame(drag.frame);
    const lifted = this.#liftedElement();
    if (lifted) lifted.style.translate = "";
    this.#drag = null;
    this.lifted = null;
    this.drop = null;
  }

  /** The element being dragged: a tile, or a group's whole box. */
  #liftedElement(): HTMLElement | null {
    if (this.lifted === null) return null;
    const id = CSS.escape(this.lifted);
    return this.renderRoot.querySelector<HTMLElement>(
      `[data-tile="${id}"], .group[data-group="${id}"]`,
    );
  }

  /**
   * Measure what's on screen for `findDrop`. The lifted element is
   * measured where it sits in the list, not where it's been dragged to
   * (its translate `dx`, `dy` taken back off).
   */
  #scene(lifted: HTMLElement | null, dx: number, dy: number): DropScene {
    const boxOf = (el: Element): Box => {
      const r = el.getBoundingClientRect();
      const home = el === lifted || (lifted?.contains(el) ?? false);
      return home
        ? { left: r.left - dx, top: r.top - dy, right: r.right - dx, bottom: r.bottom - dy }
        : r;
    };
    const root = this.renderRoot;
    const tiles = [...root.querySelectorAll<HTMLElement>("[data-tile]")].map((el) => ({
      id: el.dataset.tile ?? "",
      group: el.dataset.in || null,
      box: boxOf(el),
    }));
    const groups = [...root.querySelectorAll<HTMLElement>(".group")].map((el) => {
      const head = el.querySelector(".head");
      return { id: el.dataset.group ?? "", head: boxOf(head ?? el), whole: boxOf(el) };
    });
    // Side by side when any two tiles in a row share their top.
    const across = tiles.some(
      (t, i) => i > 0 && Math.abs((tiles[i - 1]?.box.top ?? NaN) - t.box.top) < 1,
    );
    return {
      tiles,
      groups,
      top: this.tiles.map((e) => e.id),
      members: new Map(this.tiles.filter(isTileGroup).map((g) => [g.id, g.tiles.map((t) => t.id)])),
      across,
      bottom: Math.max(
        -Infinity,
        ...tiles.map((t) => t.box.bottom),
        ...groups.map((g) => g.whole.bottom),
      ),
    };
  }

  /**
   * Alt + an arrow key on a tile or group header (while arranging): move
   * it one place earlier (↑ ←) or later (↓ →) within its group, or the top
   * level. Dragging does the rest (into and out of groups).
   */
  #nudge(e: KeyboardEvent, id: string, group: string | null) {
    if (!this.arrange || !e.altKey) return;
    const step =
      e.key === "ArrowUp" || e.key === "ArrowLeft"
        ? -1
        : e.key === "ArrowDown" || e.key === "ArrowRight"
          ? 1
          : 0;
    if (step === 0) return;
    e.preventDefault();
    const holder = group === null ? null : this.tiles.find((g) => g.id === group);
    const siblings = (holder && isTileGroup(holder) ? holder.tiles : this.tiles).map((x) => x.id);
    const to = siblings.indexOf(id) + step;
    if (to < 0 || to >= siblings.length) return;
    // Earlier: before the one it passes. Later: before the one after that.
    const before = step < 0 ? (siblings[to] ?? null) : (siblings[to + 1] ?? null);
    emit(this, "tile-move", { id, group, before });
    // Focus doesn't follow it: tiles are drawn by position, so the focused
    // button now shows a neighbour (or, crossing a group, is gone). Put
    // focus back on it, so repeated presses keep moving the same one.
    const selector = this.#isGroup(id)
      ? `[data-head="${CSS.escape(id)}"] .fold`
      : `[data-tile="${CSS.escape(id)}"]`;
    void this.updateComplete.then(() =>
      this.renderRoot.querySelector<HTMLElement>(selector)?.focus(),
    );
  }

  #isGroup(id: string) {
    return this.tiles.some((e) => isTileGroup(e) && e.id === id);
  }

  // ----- rendering ----------------------------------------------------------------

  /** The drop-mark class for element `id`, if the drop is beside or into it. */
  #mark(id: string) {
    const mark = this.drop?.mark;
    return mark && "id" in mark && mark.id === id ? `drop-${mark.side}` : "";
  }

  #tile(t: Tile, group: string | null): TemplateResult {
    return html`<button
      class="tile ${t.id === this.active ? "active" : ""} ${t.dim ? "dim" : ""} ${t.id === this.lifted ? "lifted" : ""} ${this.#mark(t.id)}"
      data-tile=${t.id}
      data-in=${group ?? ""}
      aria-pressed=${String(t.id === this.active)}
      title=${t.label}
      @click=${() => emit(this, "tile-select", { id: t.id })}
      @keydown=${(e: KeyboardEvent) => this.#nudge(e, t.id, group)}
    >
      ${t.tag ? html`<span class="tag">${t.tag}</span>` : nothing}
      ${t.image ? html`<img src=${t.image} alt="" draggable="false" />` : html`<div class="blank"></div>`}
      <span class="label"><span>${t.label}</span></span>
    </button>`;
  }

  #grid(tiles: readonly Tile[], group: string | null): TemplateResult {
    return html`<div
      class="tiles"
      style="grid-template-columns: repeat(var(--mx-tile-columns, ${this.columns}), 1fr)"
    >
      ${tiles.map((t) => this.#tile(t, group))}
    </div>`;
  }

  #group(g: TileGroup): TemplateResult {
    // A group being dragged shows folded: it moves whole, as one header.
    const open = g.open && g.id !== this.lifted;
    const holdsActive = !open && g.tiles.some((t) => t.id === this.active);
    const tagged = g.tiles.filter((t) => t.tag);
    // While arranging, the name is a button of its own: tapping it renames
    // the group (as a layer's name does). The ▸ / ▾ before it and the count
    // after it fold the group, so a long name can't hide the way to fold
    // it (owner). Elsewhere the whole header folds.
    const fold = () => emit(this, "group-open", { id: g.id, open: !g.open });
    const foldLabel = g.open ? `fold ${g.label}` : `open ${g.label}`;
    const chevron = unsafeSVG(ICONS[g.open ? "expanded" : "collapsed"]);
    const counts = html`${
      !open && tagged.length > 0
        ? html`<span class="tag">${tagged.length} ${tagged[0]?.tag}</span>`
        : nothing
    }<span class="count">${g.tiles.length}</span>`;
    let head: TemplateResult;
    if (this.renaming === g.id) {
      head = html`<span class="chevron">${chevron}</span><input
          class="name-field"
          .value=${g.label}
          aria-label="group name"
          enterkeyhint="done"
          spellcheck="false"
          @keydown=${(e: KeyboardEvent) => this.#nameKey(e, g)}
          @blur=${(e: FocusEvent) => this.#nameDone(e, g)}
        />`;
    } else if (this.arrange) {
      head = html`<button
          class="fold"
          aria-expanded=${String(g.open)}
          title=${foldLabel}
          @click=${fold}
          @keydown=${(e: KeyboardEvent) => this.#nudge(e, g.id, null)}
        >
          ${chevron}
        </button>
        <button
          class="group-name"
          title="rename ${g.label}"
          @click=${() => this.renameGroup(g.id)}
        >
          ${g.label}
        </button>
        <span class="counts" title=${foldLabel} aria-hidden="true" @click=${fold}>${counts}</span>
        ${
          // Only an empty group can be deleted (owner): a full one is
          // emptied first, by dragging its contents out.
          g.tiles.length === 0
            ? html`<button
                class="control"
                title="delete group"
                @click=${() => emit(this, "group-delete", { id: g.id })}
              >
                ${unsafeSVG(ICONS.trash)}
              </button>`
            : nothing
        }`;
    } else {
      head = html`<button class="fold whole" aria-expanded=${String(g.open)} title=${foldLabel} @click=${fold}>
        ${chevron}<span class="group-name">${g.label}</span>${counts}
      </button>`;
    }
    let body: TemplateResult | typeof nothing = nothing;
    if (open && g.tiles.length > 0) body = this.#grid(g.tiles, g.id);
    else if (open && this.arrange) body = html`<div class="empty">empty: drag things here</div>`;
    return html`<div
      class="group ${g.id === this.lifted ? "lifted" : ""} ${this.#mark(g.id)}"
      data-group=${g.id}
      role="group"
      aria-label=${g.label}
    >
      <div class="head ${holdsActive ? "holds-active" : ""}" data-head=${g.id}>${head}</div>
      ${body}
    </div>`;
  }

  override render() {
    // Runs of ungrouped tiles share a grid; each group gets its own block.
    const blocks: TemplateResult[] = [];
    let run: Tile[] = [];
    const endRun = () => {
      if (run.length > 0) blocks.push(this.#grid(run, null));
      run = [];
    };
    for (const entry of this.tiles) {
      if (isTileGroup(entry)) {
        endRun();
        blocks.push(this.#group(entry));
      } else {
        run.push(entry);
      }
    }
    endRun();
    const atEnd = this.drop !== null && "end" in this.drop.mark;
    return html`<div
      class="list ${this.#across ? "across" : ""}"
      @pointerdown=${this.#down}
      @pointermove=${this.#move}
      @pointerup=${this.#up}
      @pointercancel=${this.#up}
      @lostpointercapture=${this.#up}
      @dragstart=${(e: Event) => e.preventDefault()}
      @click=${{
        // The click that ends a drag isn't a tap on what was dragged.
        handleEvent: (e: MouseEvent) => {
          if (this.#swallowClick && e.detail !== 0) {
            e.stopPropagation();
            this.#swallowClick = false;
          }
        },
        capture: true,
      }}
      @touchmove=${
        // A long press that then drags: the touch began when the list
        // still scrolled (touch-action is fixed when a finger lands), so
        // stop the browser scrolling, which would cancel the drag. Only
        // while arranging: a listener that can cancel scrolling makes the
        // browser wait on the page before every scroll that starts here.
        this.arrange
          ? {
              handleEvent: (e: TouchEvent) => {
                if (this.#drag) e.preventDefault();
              },
              passive: false,
            }
          : nothing
      }
      @contextmenu=${(e: Event) => {
        // A long press mustn't open the browser's menu while arranging.
        if (this.arrange) e.preventDefault();
      }}
    >
      ${blocks}
      ${this.lifted !== null ? html`<div class="end ${atEnd ? "drop" : ""}"></div>` : nothing}
    </div>`;
  }

  override disconnectedCallback() {
    super.disconnectedCallback();
    this.#cancelPress();
    this.#endDrag();
  }
}

customElements.get("mx-tiles") ?? customElements.define("mx-tiles", Tiles);
