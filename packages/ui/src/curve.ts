/**
 * `<mx-curve>`: a small graph of a pressure curve (docs/brush-engine.md
 * §8): pen pressure along the bottom (light → full), the multiplier it
 * gives up the side, `atZero + (atFull − atZero) · pressure^gamma`. A
 * dashed line marks 1× (the brush's own value). Display only: sliders
 * beside it change the curve.
 *
 * Properties: `curve` (`{ atZero, atFull, gamma? }`, or null for "off":
 * a flat 1×), `max` (the top of the graph, default 2).
 */
import { css, html, LitElement, svg } from "lit";
import { base } from "./shared";

export interface CurveValues {
  readonly atZero: number;
  readonly atFull: number;
  readonly gamma?: number;
}

const W = 100;
const H = 50;

export class Curve extends LitElement {
  static override properties = {
    curve: { attribute: false },
    max: { type: Number },
  };

  declare curve: CurveValues | null;
  declare max: number;

  constructor() {
    super();
    this.curve = null;
    this.max = 2;
  }

  static override styles = [
    base,
    css`
      :host {
        display: block;
        padding: 4px 6px;
      }
      svg {
        display: block;
        width: 100%;
        height: 56px;
        background: var(--mx-paper);
      }
      .one {
        stroke: var(--mx-line);
        stroke-width: 1;
        stroke-dasharray: 3 3;
        vector-effect: non-scaling-stroke;
      }
      .line {
        fill: none;
        stroke: var(--mx-slate);
        stroke-width: 2;
        vector-effect: non-scaling-stroke;
      }
      .off {
        opacity: 0.35;
      }
    `,
  ];

  override render() {
    const c = this.curve ?? { atZero: 1, atFull: 1 };
    const gamma = c.gamma ?? 1;
    const top = Math.max(this.max, c.atZero, c.atFull);
    const y = (v: number) => H - (v / top) * H;
    const points = Array.from({ length: 33 }, (_, i) => {
      const p = i / 32;
      return `${p * W},${y(c.atZero + (c.atFull - c.atZero) * p ** gamma)}`;
    }).join(" ");
    return html`<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" class=${this.curve ? "" : "off"}>
      ${svg`<line class="one" x1="0" y1=${y(1)} x2=${W} y2=${y(1)}></line>
      <polyline class="line" points=${points}></polyline>`}
    </svg>`;
  }
}

customElements.get("mx-curve") ?? customElements.define("mx-curve", Curve);
