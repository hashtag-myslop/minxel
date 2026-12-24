/**
 * @minxel/core: the TypeScript face of minxel's Rust engine.
 *
 * The engine is compiled to WebAssembly by `pnpm build:wasm`, which writes
 * generated files to `packages/core/wasm/`. That folder is git-ignored: it's a
 * build output, like `target/`. This module wraps the generated bindings in a
 * small hand-written API, so the rest of the codebase never imports generated
 * code directly. If the bindings change shape, only this file has to adapt.
 *
 * Loading is asynchronous because the .wasm file has to be fetched and
 * compiled before any engine function can run.
 */

// `init` is the generated loader. The named imports are the functions marked
// `#[wasm_bindgen]` in crates/minxel-wasm/src/lib.rs.
import init, { coreVersion } from "../wasm/minxel_wasm.js";

/** The engine API, available once {@link loadCore} has resolved. */
export interface MinxelCore {
  /** Version of the Rust engine (minxel-core's Cargo.toml version). */
  readonly version: string;
}

/**
 * What to load the .wasm from. Omit it in browsers: the generated loader finds
 * the file next to itself. Pass the raw bytes in environments that can't fetch
 * local files, such as Node or tests.
 */
export type WasmSource = BufferSource;

// Loading the module twice would waste time and memory, so remember the first
// load's promise and hand it to every caller.
let loading: Promise<MinxelCore> | undefined;

/** Load and initialize the engine. Safe to call repeatedly. */
export function loadCore(source?: WasmSource): Promise<MinxelCore> {
  loading ??= init(source === undefined ? undefined : { module_or_path: source }).then(() => ({
    version: coreVersion(),
  }));
  return loading;
}
