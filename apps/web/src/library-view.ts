/**
 * The library screen's list of drawings: one card per drawing, with its
 * thumbnail, name, when it was last saved and its size, and buttons to open,
 * rename, duplicate or delete it. Tapping the thumbnail opens it too. Rendering only: what the buttons do is
 * passed in (`LibraryActions`), and lives with the rest of the harness logic
 * in main.ts.
 */
import type { DocMeta } from "./library-store";

export interface LibraryActions {
  open(meta: DocMeta): void;
  rename(meta: DocMeta): void;
  duplicate(meta: DocMeta): void;
  remove(meta: DocMeta): void;
}

/** Fill `list` with a card per drawing. `openId` is the drawing on screen. */
export function renderLibrary(
  list: HTMLElement,
  docs: readonly DocMeta[],
  openId: string,
  actions: LibraryActions,
) {
  list.replaceChildren(
    ...docs.map((meta) => {
      const card = document.createElement("div");
      card.className = meta.id === openId ? "card open" : "card";

      const thumb = document.createElement("canvas");
      thumb.className = "thumb";
      if (meta.thumbnail && meta.thumbnail.width > 0) {
        const { width, height, rgba } = meta.thumbnail;
        thumb.width = width;
        thumb.height = height;
        try {
          // A copy into a fresh buffer: ImageData needs an unshared ArrayBuffer.
          const pixels = new Uint8ClampedArray(rgba);
          thumb.getContext("2d")?.putImageData(new ImageData(pixels, width), 0, 0);
        } catch {
          // A damaged thumbnail record: show the card without a preview, so
          // the drawing can still be opened or deleted.
        }
      }

      // The thumbnail is a button: tapping a drawing is the natural way to open it.
      const thumbButton = document.createElement("button");
      thumbButton.className = "thumb-button";
      thumbButton.title = meta.id === openId ? "back to it" : `open ${meta.name}`;
      thumbButton.onclick = () => actions.open(meta);
      thumbButton.append(thumb);

      const name = document.createElement("div");
      name.className = "name";
      name.textContent = meta.name;

      const detail = document.createElement("div");
      detail.className = meta.problem ? "detail problem" : "detail";
      detail.textContent = meta.problem
        ? `can't open: ${meta.problem}`
        : `${new Date(meta.savedAt).toLocaleString()} · ${Math.max(1, Math.round(meta.size / 1024))} KB`;

      const button = (label: string, action: (m: DocMeta) => void) => {
        const b = document.createElement("button");
        b.textContent = label;
        b.onclick = () => action(meta);
        return b;
      };
      const buttons = document.createElement("div");
      buttons.className = "row";
      buttons.append(
        button(meta.id === openId ? "back to it" : "open", actions.open),
        button("rename", actions.rename),
        button("duplicate", actions.duplicate),
        button("delete", actions.remove),
      );

      card.append(thumbButton, name, detail, buttons);
      return card;
    }),
  );
}
