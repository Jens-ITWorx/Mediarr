import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { integrityInventory } from "./integrityInventory.js";

const base = path.resolve("synthetic-library");
const root = { id: "main", kind: "library" as const, domain: "movie", writable: false, path: base };
const adult = { ...root, id: "private", domain: "adult", path: path.join(base, "private") };
const child = { ...root, id: "child", path: path.join(adult.path, "shared") };
const signal = new AbortController().signal;

describe("integrity inventory", () => {
  it("keeps nested scopes, ID privacy and registration order distinct", async () => {
    const outside = path.join(base, "private-old", "movie.mkv");
    const nested = path.join(child.path, "a.mp4");
    const hidden = path.join(adult.path, "hidden.mkv");
    const assets = ["one", "two", "three", "four"].map((id, i) => ({
      id,
      path: path.join(i === 2 ? adult.path : base, id + ".mkv"),
    }));
    const onDisk = new Set([outside, hidden, nested, ...assets.map((a) => a.path)]);
    const classify = vi.fn(async () => "present" as const);
    const inv = integrityInventory(
      [root, adult, child, { ...adult, path: child.path }],
      adult,
      new Set(["two"]),
      assets,
      { onDisk, classify },
      signal
    );
    expect(inv.privateAssets).toEqual([assets[1], assets[2]]);
    expect(inv.publicAssets).toEqual([assets[0], assets[3]]);
    expect(inv.isPrivateFinding(assets[1]!.path)).toBe(true);
    expect(inv.isPrivatePath(assets[1]!.path)).toBe(false);
    expect(inv.isPrivateFinding(nested)).toBe(false);
    expect(await inv.collectPublic()).toEqual({
      unknownFiles: [outside, nested],
      privateCount: 2,
      publicCount: 5,
      privateCandidates: [hidden],
    });
    expect(classify.mock.calls).toEqual([[outside], [nested]]);
  });
  it("caps confirmed public results without losing later private entries", async () => {
    const files = Array.from({ length: 503 }, (_, i) => path.join(base, i + ".mkv"));
    const hidden = path.join(adult.path, "after.mkv");
    const onDisk = new Set([path.join(base, "ignore.txt"), ...files, hidden]);
    const classify = vi.fn(async (p: string) =>
      p === files[0] ? ("unknown" as const) : ("present" as const)
    );
    const inv = integrityInventory(
      [root, adult],
      adult,
      new Set(),
      [],
      { onDisk, classify },
      signal
    );
    expect(await inv.collectPublic()).toEqual({
      unknownFiles: files.slice(1, 501),
      privateCount: 1,
      publicCount: 504,
      privateCandidates: [hidden],
    });
    expect(classify).toHaveBeenCalledTimes(501);
  });
  it("reuses public inventory and respects cancellation", async () => {
    const assets = [{ id: "id", path: path.join(base, "a.mkv") }];
    const abort = new AbortController();
    const inv = integrityInventory(
      [root],
      null,
      new Set(),
      assets,
      { onDisk: new Set([assets[0]!.path]), classify: async () => "present" },
      abort.signal
    );
    expect(inv.publicAssets).toBe(assets);
    abort.abort();
    await expect(inv.collectPublic()).rejects.toMatchObject({ name: "AbortError" });
  });
});
