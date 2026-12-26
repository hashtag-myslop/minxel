# minxel.

A palette-based painting engine. Every pixel stores a palette index rather than
a fixed color, so editing the palette recolors the whole image instantly. History
is per layer: undo and redo only affect the layer you're working on.

minxel is built to be embedded in other apps (web, desktop, tablet, phone) and
developed independently of them.

> **Status:** early. The core document model (palette, layers, history
> chains), the WebGL2 renderer (zoom, pan, rotate, pixel grid), the `.minxel`
> file format with autosave, save/open and indexed PNG export, and the brush
> engine (pressure, any tip shape, pixel-perfect strokes) are in place, with
> a first real drawing interface (palette editing, layers, brushes) and a
> library of drawings in the web app. See [docs/architecture.md](docs/architecture.md) for design
> decisions and the roadmap, and [docs/file-format.md](docs/file-format.md)
> for the file format.

## Layout

```
crates/
  minxel-core/    Rust engine: palette, layers, history, brushes, file format.
                  Pure Rust, no platform APIs, deterministic.
  minxel-wasm/    Thin wasm-bindgen layer exposing minxel-core to JavaScript.
packages/
  core/           @minxel/core: loads the WASM engine and exposes a typed TS API.
  render/         @minxel/render: WebGL2 renderer and viewport (zoom/pan/rotate).
  ui/             @minxel/ui: the interface as Lit web components (palette,
                  color editor, layers, brushes, panels, sliders), host-agnostic.
apps/
  web/            Browser dev/demo app (Vite).
docs/             Architecture decisions, the .minxel file format spec, design briefs.
spikes/           Throwaway experiments (not part of the build).
```

More packages (such as `input`) are added as their phases begin.

## Setup

You need:

- **Rust** via [rustup](https://rustup.rs). `rust-toolchain.toml` selects the
  right version and installs the WebAssembly target automatically.
- **wasm-bindgen CLI**, matching the version pinned in `Cargo.toml`:
  `cargo install wasm-bindgen-cli --version 0.2.130 --locked`
- **Node 24+** and **pnpm 12**: `npm install -g pnpm@12` (pnpm 12 ships as a native
  binary, which corepack does not support)

Then:

```sh
pnpm install
pnpm dev        # build the engine to WASM, then start the dev server
```

The dev server runs with `--host`, so other devices on your network (an iPad,
a phone) can open it at the Mac's LAN address.

## Scripts

| Command                        | What it does                                                            |
| ------------------------------ | ----------------------------------------------------------------------- |
| `pnpm dev`                     | build the WASM engine, start the Vite dev server                        |
| `pnpm build`                   | production build of the web app                                         |
| `pnpm build:wasm`              | compile `minxel-wasm` to WebAssembly and generate JS bindings           |
| `pnpm test` / `pnpm test:rust` | TypeScript tests (Vitest) / Rust tests                                  |
| `pnpm lint` / `pnpm fix`       | check / auto-fix formatting and lint (Biome; fix also runs `cargo fmt`) |
| `pnpm typecheck`               | type-check all TypeScript                                               |
| `pnpm check`                   | everything CI runs, in one go                                           |

## License

[MIT](LICENSE)
