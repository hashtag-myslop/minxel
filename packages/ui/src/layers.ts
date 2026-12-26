/**
 * `<mx-layers>`: the layer list, top of the stack first, rows butted
 * together. Each row: the layer's name and a visibility toggle; tapping a
 * row selects it. Under the list, buttons act on the selected layer: move
 * up, move down, rename, delete.
 *
 * Properties: `layers` (`{ id, name, visible }`, **top first**), `active`
 * (the selected layer's id).
 *
 * Events: `layer-select` `{ id }`, `visibility` `{ id, visible }`, `move`
 * `{ id, step }` (+1 up, −1 down), `rename` `{ id }`, `delete` `{ id }`.
 * (Adding a layer is the panel's title-bar button, owned by the host.)
 */
import { css, html, LitElement } from "lit";
import "./icon-button";
import { base, emit } from "./shared";

export interface LayerRow {
  readonly id: number;
  readonly name: string;
  readonly visible: boolean;
}

export class Layers extends LitElement {
  static override properties = {
    layers: { attribute: false },
    active: { type: Number },
  };

  declare layers: readonly LayerRow[];
  declare active: number;

  constructor() {
    super();
    this.layers = [];
    this.active = -1;
  }

  static override styles = [
    base,
    css`
      :host {
        display: block;
        --mx-tap: 30px;
      }
      .row {
        display: flex;
        align-items: center;
        border-bottom: 1px solid var(--mx-line);
      }
      .row.active {
        background: var(--mx-sky);
      }
      .name {
        flex: 1;
        text-align: left;
        padding: 7px 8px;
        font-size: 14px;
        color: var(--mx-text-strong);
        overflow-wrap: anywhere;
      }
      .tools {
        display: flex;
        justify-content: flex-end;
        gap: 1px;
        padding: 2px;
      }
    `,
  ];

  override render() {
    const id = this.active;
    return html`
      ${this.layers.map(
        (layer) => html`
          <div class="row ${layer.id === id ? "active" : ""}">
            <button class="name" @click=${() => emit(this, "layer-select", { id: layer.id })}>${layer.name}</button>
            <mx-icon-button
              quiet
              icon=${layer.visible ? "visible" : "hidden"}
              label=${layer.visible ? "hide" : "show"}
              @click=${() => emit(this, "visibility", { id: layer.id, visible: !layer.visible })}
            ></mx-icon-button>
          </div>
        `,
      )}
      <div class="tools">
        <mx-icon-button quiet icon="up" label="move up" @click=${() => emit(this, "move", { id, step: 1 })}></mx-icon-button>
        <mx-icon-button quiet icon="down" label="move down" @click=${() => emit(this, "move", { id, step: -1 })}></mx-icon-button>
        <mx-icon-button quiet icon="edit" label="rename" @click=${() => emit(this, "rename", { id })}></mx-icon-button>
        <mx-icon-button quiet icon="trash" label="delete" @click=${() => emit(this, "delete", { id })}></mx-icon-button>
      </div>
    `;
  }
}

customElements.get("mx-layers") ?? customElements.define("mx-layers", Layers);
