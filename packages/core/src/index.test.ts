// Vitest test: runs in Node, so it exercises the real compiled .wasm without a
// browser. This proves the whole chain (Rust → wasm-bindgen → TypeScript) works.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadCore } from "./index";

// Node's fetch can't load file:// URLs, so read the .wasm bytes ourselves and
// pass them in. (Browsers don't need this step.)
const wasmBytes = readFileSync(new URL("../wasm/minxel_wasm_bg.wasm", import.meta.url));

describe("loadCore", () => {
  it("loads the engine and reports its version", async () => {
    const core = await loadCore(wasmBytes);
    expect(core.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("returns the same instance when called again", async () => {
    expect(await loadCore(wasmBytes)).toBe(await loadCore(wasmBytes));
  });
});
