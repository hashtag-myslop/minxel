// The brush library (brush-library.ts): loading and checking what's stored,
// shared tips, and the engine refusing brushes it couldn't paint.
import { readFileSync } from "node:fs";
import { loadCore, type MinxelCore } from "@minxel/core";
import { beforeAll, describe, expect, it } from "vitest";
import { BrushLibrary, type BrushStorage } from "./brush-library";
import { SEED_BRUSHES, SEED_TIPS } from "./brushes";

const wasm = readFileSync(
  new URL("../../../packages/core/wasm/minxel_wasm_bg.wasm", import.meta.url),
);
let core: MinxelCore;
beforeAll(async () => {
  core = await loadCore(wasm);
});

/** A stand-in for localStorage. */
function memory(
  initial: Record<string, string> = {},
): BrushStorage & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    getItem: (k) => data[k] ?? null,
    setItem: (k, v) => {
      data[k] = v;
    },
  };
}

describe("BrushLibrary", () => {
  it("starts from the seed set, every brush paintable", () => {
    const lib = new BrushLibrary(core, memory());
    expect(lib.brushes.map((b) => b.id)).toEqual(SEED_BRUSHES.map((b) => b.id));
    expect(lib.tips.length).toBe(SEED_TIPS.length);
    for (const b of lib.brushes)
      expect(core.brushProblem(lib.resolve(b.id) ?? { tip: [], size: 0 })).toBeNull();
    expect(lib.loadProblems).toEqual([]);
  });

  it("saves and loads, leaving out what the engine refuses", () => {
    const store = memory();
    const lib = new BrushLibrary(core, store);
    lib.updateBrush("round", { name: "my round", settings: { size: 40 } });
    lib.save();
    // Damage one stored brush past what the engine accepts.
    const record = JSON.parse(store.data["minxel-brush-library"] ?? "{}");
    record.brushes[0].settings.size = 99999;
    store.setItem("minxel-brush-library", JSON.stringify(record));
    const again = new BrushLibrary(core, store);
    expect(again.brush("round")?.name).toBe("my round");
    expect(again.brush("round")?.settings.size).toBe(40);
    expect(again.brush("pixel")).toBeUndefined();
    expect(again.loadProblems[0]).toContain("pixel");
    // What was stored is kept, untouched, before anything overwrites it.
    expect(store.data["minxel-brush-library-backup"]).toBe(JSON.stringify(record));
  });

  it("leaves out stored tips the engine refuses, used or not", () => {
    const record = {
      version: 1,
      tips: [
        { id: "ok", name: "ok", points: [{ x: 0, y: 0, radius: 0.5 }] },
        { id: "empty", name: "empty", points: [] },
      ],
      brushes: [],
    };
    const lib = new BrushLibrary(core, memory({ "minxel-brush-library": JSON.stringify(record) }));
    expect(lib.loadProblems[0]).toContain("empty");
  });

  it("switches pressure off without losing the curve", () => {
    const lib = new BrushLibrary(core, null);
    const curve = lib.brush("round")?.settings.pressureSize;
    expect(lib.resolve("round")?.pressureSize).toEqual(curve);
    lib.updateBrush("round", { settings: { pressureSizeOn: false } });
    expect(lib.resolve("round")?.pressureSize).toBeUndefined();
    expect(lib.brush("round")?.settings.pressureSize).toEqual(curve);
  });

  it("reads brushes saved before the pressure switches", () => {
    const old = {
      version: 1,
      tips: [{ id: "round", name: "round", points: [{ x: 0, y: 0, radius: 0.5 }] }],
      brushes: [
        {
          id: "b",
          name: "b",
          tip: "round",
          texture: null,
          settings: {
            size: 5,
            spacing: 0.1,
            innerRotation: 0,
            squashX: 1,
            squashY: 1,
            pressureSize: { atZero: 0.2, atFull: 1 },
            pressureDensity: null,
            pixelPerfect: true,
          },
        },
      ],
    };
    const lib = new BrushLibrary(core, memory({ "minxel-brush-library": JSON.stringify(old) }));
    const s = lib.brush("b")?.settings;
    expect([s?.pressureSizeOn, s?.pressureDensityOn]).toEqual([true, false]);
    expect(s?.pressureDensity).toEqual({ atZero: 1, atFull: 1, gamma: 1 });
  });

  it("writes on flush only when something changed (another tab may have saved)", () => {
    const store = memory();
    const lib = new BrushLibrary(core, store);
    lib.flush();
    expect(store.data["minxel-brush-library"]).toBeUndefined();
    lib.updateBrush("round", { settings: { size: 30 } });
    lib.flush();
    expect(store.data["minxel-brush-library"]).toContain("30");
    store.setItem("minxel-brush-library", "saved by another tab");
    lib.flush(); // nothing new here: leaves it alone
    expect(store.data["minxel-brush-library"]).toBe("saved by another tab");
  });

  it("starts over from damaged or foreign storage", () => {
    const lib = new BrushLibrary(core, memory({ "minxel-brush-library": "{not json" }));
    expect(lib.brushes.length).toBe(SEED_BRUSHES.length);
    expect(lib.loadProblems[0]).toContain("damaged");
  });

  it("refuses changes the engine couldn't paint, changing nothing", () => {
    const lib = new BrushLibrary(core, null);
    const before = lib.version;
    expect(lib.updateBrush("round", { settings: { squashX: 50 } })).toContain("squash");
    expect(lib.brush("round")?.settings.squashX).toBe(1);
    expect(lib.version).toBe(before);
    // A change to what's already there isn't a change.
    expect(lib.updateBrush("round", { name: " ", settings: { size: 12 } })).toBeNull();
    expect(lib.version).toBe(before);
  });

  it("knows the biggest size each brush can paint at", () => {
    const lib = new BrushLibrary(core, null);
    expect(lib.sizeLimit("pixel")).toBe(1024); // the engine's size limit
    lib.updateBrush("pixel", { settings: { squashX: 4 } });
    expect(lib.sizeLimit("pixel")).toBe(512);
    const resolved = lib.resolve("pixel");
    if (!resolved) throw new Error("no pixel brush");
    expect(core.brushProblem({ ...resolved, size: 512 })).toBeNull();
    expect(core.brushProblem({ ...resolved, size: 513 })).toContain("too big");
  });

  it("shares tips: editing one changes every brush using it", () => {
    const lib = new BrushLibrary(core, null);
    const users = lib.usersOf("round").map((b) => b.id);
    expect(users).toEqual(["pixel", "round", "nib", "stipple"]);
    const square = [
      { x: -0.4, y: -0.4 },
      { x: 0.4, y: -0.4 },
      { x: 0.4, y: 0.4 },
    ];
    expect(lib.updateTip("round", { points: square })).toBeNull();
    for (const id of users) expect(lib.resolve(id)?.tip).toEqual(square);
    // A tip the engine can't take is refused for all, and when unused too.
    expect(lib.updateTip("round", { points: [] })).toContain("points");
    const unused = lib.addTip("spare", square) ?? "";
    expect(lib.updateTip(unused, { points: [] })).toContain("points");
    expect(lib.addTip("none", [])).toBeNull();
  });

  it("won't delete a tip in use, or the last brush", () => {
    const lib = new BrushLibrary(core, null);
    expect(lib.deleteTip("line").map((b) => b.id)).toEqual(["hairline"]);
    expect(lib.tip("line")).toBeDefined();
    const fresh = lib.addTip("blob", [{ x: 0, y: 0, radius: 0.3 }]) ?? "";
    expect(lib.deleteTip(fresh)).toEqual([]);
    expect(lib.tip(fresh)).toBeUndefined();
    for (const b of [...lib.brushes].slice(1)) lib.deleteBrush(b.id);
    expect(lib.brushes.length).toBe(1);
    expect(lib.deleteBrush(lib.brushes[0]?.id ?? "")).toBe(false);
  });

  it("duplicates a brush right after the original", () => {
    const lib = new BrushLibrary(core, null);
    const copy = lib.duplicateBrush("nib");
    const ids = lib.brushes.map((b) => b.id);
    expect(ids[ids.indexOf("nib") + 1]).toBe(copy);
    expect(lib.brush(copy ?? "")?.name).toBe("nib copy");
  });
});
