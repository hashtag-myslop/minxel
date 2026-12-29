// The brush library (brush-library.ts): loading and checking what's stored,
// shared tips, and the engine refusing brushes it couldn't paint.
import { readFileSync } from "node:fs";
import { encodeTexels, loadCore, type MinxelCore } from "@minxel/core";
import { beforeAll, describe, expect, it } from "vitest";
import {
  BrushLibrary,
  type BrushStorage,
  spacingFromDensity,
  type TextureAsset,
  type TextureStorage,
} from "./brush-library";
import { SEED_BRUSHES, SEED_TEXTURES, SEED_TIPS } from "./brushes";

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

/** A stand-in for the IndexedDB texture store. */
function textureMemory(): TextureStorage & { data: Map<string, TextureAsset> } {
  const data = new Map<string, TextureAsset>();
  return {
    data,
    load: async () => [...data.values()],
    put: async (t) => {
      data.set(t.id, t);
    },
    remove: async (id) => {
      data.delete(id);
    },
  };
}

/** Let the texture store's (instant) promises settle. */
const settled = () => new Promise((resolve) => setTimeout(resolve, 0));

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

  it("hands the engine jitter and scatter only when there is some", () => {
    const lib = new BrushLibrary(core, null);
    const curve = { atZero: 0.5, atFull: 1, gamma: 1 };
    // Curves switched on, but no jitter or scatter for them to scale: nothing.
    lib.updateBrush("round", {
      settings: {
        pressureJitter: curve,
        pressureJitterOn: true,
        pressureScatter: curve,
        pressureScatterOn: true,
      },
    });
    const none = lib.resolve("round");
    expect([
      none?.rotationJitter,
      none?.scatter,
      none?.pressureJitter,
      none?.pressureScatter,
    ]).toEqual([undefined, undefined, undefined, undefined]);
    lib.updateBrush("round", { settings: { rotationJitter: 30, scatter: 0.5 } });
    const some = lib.resolve("round");
    expect([some?.rotationJitter, some?.scatter]).toEqual([30, 0.5]);
    expect([some?.pressureJitter, some?.pressureScatter]).toEqual([curve, curve]);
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
    expect([s?.pressureSizeOn, s?.pressureSpacingOn]).toEqual([true, false]);
    expect(s?.pressureSpacing).toEqual({ atZero: 1, atFull: 1, gamma: 1 });
  });

  it("turns a saved pressure → density curve into pressure → spacing", () => {
    // Before 2026-12-28 the curve was a density (2 = twice as close).
    const saved = (settings: object) => ({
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
            spacing: 2.5,
            innerRotation: 0,
            squashX: 1,
            squashY: 1,
            pressureSize: { atZero: 1, atFull: 1, gamma: 1 },
            pressureSizeOn: false,
            pixelPerfect: true,
            ...settings,
          },
        },
      ],
    });
    const store = memory({
      "minxel-brush-library": JSON.stringify(
        saved({ pressureDensity: { atZero: 1, atFull: 4, gamma: 1.5 }, pressureDensityOn: true }),
      ),
    });
    const s = new BrushLibrary(core, store).brush("b")?.settings;
    expect(s?.pressureSpacingOn).toBe(true);
    // The ends flip exactly; the gamma is chosen so half pressure matches
    // too: the old density there was 1 + 3 · ½^1.5, so the spacing 1 / that.
    expect(s?.pressureSpacing?.atZero).toBe(1);
    expect(s?.pressureSpacing?.atFull).toBe(0.25);
    const g = s?.pressureSpacing?.gamma ?? 1;
    expect(1 + (0.25 - 1) * 0.5 ** g).toBeCloseTo(1 / (1 + 3 * 0.5 ** 1.5), 10);
    // And the density keys aren't kept.
    expect(s && "pressureDensity" in s).toBe(false);
    // Density 0 meant as sparse as could be: the engine's 10×.
    // (Its fitted gamma would be under the studio's 0.2, so it's 0.2.)
    expect(spacingFromDensity({ atZero: 0, atFull: 2 })).toEqual({
      atZero: 10,
      atFull: 0.5,
      gamma: 0.2,
    });
    // The stipple starter's old curve comes out near its new one (γ 0.25).
    expect(spacingFromDensity({ atZero: 1, atFull: 6, gamma: 1 }).gamma).toBeCloseTo(0.22, 2);
    // A flat curve keeps its gamma: there's nothing to fit.
    expect(spacingFromDensity({ atZero: 2, atFull: 2, gamma: 3 }).gamma).toBe(3);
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
    expect(users).toEqual(["pixel", "round", "nib", "stipple", "screentone", "grain"]);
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

  it("gives a library from before textures the starter textures, once", async () => {
    // A library saved before textures: no flag, no textured brushes.
    const store = memory();
    const old = new BrushLibrary(core, store, { stored: null, storage: null });
    old.updateBrush("round", { settings: { size: 30 } });
    old.save();
    expect(old.textures).toEqual([]); // textures unavailable: none given yet
    const textures = textureMemory();
    const lib = await BrushLibrary.open(core, store, textures);
    expect(lib.textures.map((t) => t.id)).toEqual(SEED_TEXTURES.map((t) => t.id));
    expect(lib.brush("screentone")?.texture).toBe("dots");
    expect(lib.brush("round")?.settings.size).toBe(30); // kept
    // Saved with the record; a deleted starter stays deleted.
    lib.deleteBrush("screentone");
    expect(lib.deleteTexture("dots")).toEqual([]);
    lib.save();
    await settled();
    expect(textures.data.has("dots")).toBe(false);
    expect(textures.data.has("grain")).toBe(true);
    const again = await BrushLibrary.open(core, store, textures);
    expect(again.texture("dots")).toBeUndefined();
    expect(again.brush("screentone")).toBeUndefined();
    // In the library's order, not the store's (which sorts by id).
    const order = SEED_TEXTURES.map((t) => t.id).filter((id) => id !== "dots");
    expect(again.textures.map((t) => t.id)).toEqual(order);
  });

  it("lays textures on as each brush says, and checks texture edits", () => {
    const lib = new BrushLibrary(core, null);
    lib.updateBrush("round", {
      texture: "checker",
      settings: { textureMode: "trim", textureScale: 3 },
    });
    const texture = lib.resolve("round")?.texture;
    expect(texture).toMatchObject({ width: 2, height: 2, mode: "trim", scale: 3 });
    expect(lib.textureUsers("checker").map((b) => b.id)).toEqual(["round"]);
    // Turns and offsets (whole texels) reach the engine, which refuses past 512.
    const turned = { textureTurns: 3, textureOffsetX: 1, textureOffsetY: -2 };
    expect(lib.updateBrush("round", { settings: turned })).toBeNull();
    expect(lib.resolve("round")?.texture).toMatchObject({ turns: 3, offsetX: 1, offsetY: -2 });
    expect(lib.updateBrush("round", { settings: { textureOffsetX: 600 } })).toContain("offset");
    // An edit reaches every user; one the engine refuses changes nothing.
    const stripes = { width: 2, height: 1, texels: encodeTexels(Uint8Array.of(1, 0)) };
    expect(lib.updateTexture("checker", { pixels: stripes })).toBeNull();
    expect(lib.resolve("round")?.texture?.width).toBe(2);
    expect(lib.resolve("round")?.texture?.height).toBe(1);
    const tooBig = { width: 600, height: 1, texels: encodeTexels(new Uint8Array(600)) };
    expect(lib.updateTexture("checker", { pixels: tooBig })).toContain("512");
    expect(lib.addTexture("huge", tooBig)).toBeNull();
    // In use: not deleted. Solid again: deletable.
    expect(lib.deleteTexture("checker").map((b) => b.id)).toEqual(["round"]);
    lib.updateBrush("round", { texture: null });
    expect(lib.resolve("round")?.texture).toBeUndefined();
    expect(lib.deleteTexture("checker")).toEqual([]);
    expect(lib.updateBrush("round", { texture: "checker" })).toContain("no texture");
  });

  it("copies a texture as a texture of its own", () => {
    const lib = new BrushLibrary(core, null);
    const original = lib.texture("checker");
    if (!original) throw new Error("no checker");
    // The studio's "+" hands over the whole texture: only its pixels count.
    const copy = lib.addTexture("checker copy", original) ?? "";
    expect(copy).not.toBe("checker");
    expect(lib.textures.filter((t) => t.id === "checker")).toHaveLength(1);
    const blank = { width: 2, height: 2, texels: encodeTexels(new Uint8Array(4)) };
    expect(lib.updateTexture(copy, { pixels: blank })).toBeNull();
    expect(lib.texture("checker")?.texels).toBe(original.texels); // untouched
    expect(lib.deleteTexture(copy)).toEqual([]);
    expect(lib.texture("checker")).toBeDefined();
  });

  it("keeps a brush whose texture is missing, painting solid", async () => {
    const store = memory();
    const textures = textureMemory();
    const lib = await BrushLibrary.open(core, store, textures);
    lib.updateBrush("round", { name: "kept" }); // so the record is saved
    lib.save();
    await settled();
    textures.data.delete("grain"); // lost, e.g. storage cleared
    const again = await BrushLibrary.open(core, store, textures);
    expect(again.brush("grain")?.texture).toBe("grain"); // still asks for it
    expect(again.resolve("grain")?.texture).toBeUndefined(); // paints solid meanwhile
  });

  it("retries a texture that failed to save, and says so", async () => {
    const textures = textureMemory();
    let failing = true;
    const flaky: TextureStorage = {
      load: textures.load,
      put: async (t) => (failing ? Promise.reject(new Error("full")) : textures.put(t)),
      remove: textures.remove,
    };
    const lib = await BrushLibrary.open(core, memory(), flaky);
    const told: (string | null)[] = [];
    lib.onProblem((problem) => told.push(problem));
    lib.save(); // the starter textures: all refused
    await settled();
    expect(told).toHaveLength(1);
    expect(told[0]).toContain("couldn't be saved");
    expect(textures.data.size).toBe(0);
    // Edited meanwhile: the retry writes the texture as it is now.
    const blank = { width: 2, height: 2, texels: encodeTexels(new Uint8Array(4)) };
    lib.updateTexture("checker", { pixels: blank });
    failing = false;
    lib.flush();
    await settled();
    expect(textures.data.size).toBe(SEED_TEXTURES.length);
    expect(textures.data.get("checker")?.texels).toBe(blank.texels);
    expect(told).toEqual([told[0], null]); // and it's put right
  });

  it("never retries an older version over a newer one", async () => {
    const textures = textureMemory();
    // Writes of checker fail until released; the rest go through.
    let release: (() => void) | undefined;
    const slow: TextureStorage = {
      load: textures.load,
      put: (t) =>
        t.id === "checker" && t.width === 2 && !release
          ? new Promise((_, reject) => {
              release = () => reject(new Error("full"));
            })
          : textures.put(t),
      remove: textures.remove,
    };
    const lib = await BrushLibrary.open(core, memory(), slow);
    lib.save(); // the starters; checker's write hangs
    await settled();
    const wide = { width: 4, height: 1, texels: encodeTexels(Uint8Array.of(1, 0, 1, 0)) };
    lib.updateTexture("checker", { pixels: wide });
    lib.save(); // the newer checker goes through
    await settled();
    release?.(); // the older write fails now
    await settled();
    lib.flush(); // the retry: the newer version, not the old one
    await settled();
    expect(textures.data.get("checker")?.width).toBe(4);
  });

  it("names brushes whose texture is missing, without backing up the record", async () => {
    const store = memory();
    const textures = textureMemory();
    const lib = await BrushLibrary.open(core, store, textures);
    lib.updateBrush("round", { name: "kept" });
    lib.save();
    await settled();
    textures.data.delete("grain");
    const again = await BrushLibrary.open(core, store, textures);
    expect(again.loadProblems).toEqual(["brush “grain” paints solid: its texture is missing"]);
    // Texture problems aren't the record's: no backup made.
    expect(store.data["minxel-brush-library-backup"]).toBeUndefined();
  });

  it("keeps each list in its arrangement's order, groups saved and loaded", () => {
    const store = memory();
    const lib = new BrushLibrary(core, store);
    const seeded = SEED_TIPS.map((t) => t.id);
    expect(lib.arrangement("tips")).toEqual(seeded); // flat, in the seed order
    const g = lib.addGroup("tips", "shapes");
    lib.moveEntry("tips", "star", { group: g, before: null });
    lib.moveEntry("tips", "square", { group: g, before: "star" });
    lib.setGroupOpen("tips", g, false);
    // The group comes first (new groups go at the top), holding its two.
    expect(lib.tips.map((t) => t.id).slice(0, 2)).toEqual(["square", "star"]);
    lib.save();
    const again = new BrushLibrary(core, store);
    expect(again.arrangement("tips")[0]).toEqual({
      id: g,
      name: "shapes",
      open: false,
      items: ["square", "star"],
    });
    expect(again.tips.map((t) => t.id)).toEqual(lib.tips.map((t) => t.id));
  });

  it("puts copies beside their originals, in their group", () => {
    const lib = new BrushLibrary(core, null);
    const g = lib.addGroup("brushes", "inks");
    lib.moveEntry("brushes", "nib", { group: g, before: null });
    const copy = lib.duplicateBrush("nib") ?? "";
    expect(lib.arrangement("brushes")[0]).toMatchObject({ items: ["nib", copy] });
    const tip = lib.addTip("round copy", lib.tip("round")?.points ?? [], "round") ?? "";
    const tips = lib.tips.map((t) => t.id);
    expect(tips[tips.indexOf("round") + 1]).toBe(tip);
  });

  it("forgets deleted items, and a deleted group keeps its items", () => {
    const lib = new BrushLibrary(core, null);
    const g = lib.addGroup("brushes", "mine");
    lib.moveEntry("brushes", "nib", { group: g, before: null });
    lib.moveEntry("brushes", "round", { group: g, before: null });
    lib.deleteBrush("nib");
    expect(lib.arrangement("brushes")[0]).toMatchObject({ items: ["round"] });
    const before = lib.brushes.map((b) => b.id);
    lib.deleteGroup("brushes", g);
    expect(lib.arrangement("brushes").every((e) => typeof e === "string")).toBe(true);
    expect(lib.brushes.map((b) => b.id)).toEqual(before); // same order, ungrouped
  });

  it("doesn't count a move that goes nowhere as a change", () => {
    const lib = new BrushLibrary(core, null);
    const version = lib.version;
    const [first, second] = lib.brushes.map((b) => b.id);
    lib.moveEntry("brushes", first ?? "", { group: null, before: second ?? null });
    lib.renameGroup("brushes", "no-such-group", "x");
    expect(lib.version).toBe(version);
  });

  it("orders textures by their arrangement, over the older texture order", async () => {
    const store = memory();
    const textures = textureMemory();
    const lib = await BrushLibrary.open(core, store, textures);
    lib.moveEntry("textures", "grain", { group: null, before: lib.textures[0]?.id ?? null });
    lib.save();
    await settled();
    const again = await BrushLibrary.open(core, store, textures);
    expect(again.textures[0]?.id).toBe("grain");
  });

  it("keeps the textures' groups through a visit where they couldn't load", async () => {
    const store = memory();
    const textures = textureMemory();
    const lib = await BrushLibrary.open(core, store, textures);
    const g = lib.addGroup("textures", "lines");
    lib.moveEntry("textures", "grain", { group: g, before: null });
    lib.save();
    await settled();
    // IndexedDB fails this visit; something unrelated is changed and saved.
    const broken = { ...textures, load: () => Promise.reject(new Error("no IndexedDB")) };
    const blind = await BrushLibrary.open(core, store, broken);
    expect(blind.textures).toEqual([]);
    blind.setGroupOpen("brushes", blind.addGroup("brushes"), false);
    blind.save();
    // Back to normal: the group still holds its texture, in its place.
    const again = await BrushLibrary.open(core, store, textures);
    expect(again.arrangement("textures")[0]).toMatchObject({ id: g, items: ["grain"] });
    expect(again.textures.map((t) => t.id)).toEqual(lib.textures.map((t) => t.id));
  });

  it("gives the starter textured brushes only with their tip", async () => {
    // A library from before textures, its "round" tip deleted.
    const store = memory();
    const old = new BrushLibrary(core, store, { stored: null, storage: null });
    for (const id of old.usersOf("round").map((b) => b.id)) old.deleteBrush(id);
    expect(old.deleteTip("round")).toEqual([]);
    old.save();
    const lib = await BrushLibrary.open(core, store, textureMemory());
    expect(lib.texture("dots")).toBeDefined(); // the textures, still
    expect(lib.brush("screentone")).toBeUndefined(); // not a brush with no tip
  });
});
