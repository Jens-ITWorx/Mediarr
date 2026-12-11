import { afterEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { readProviderOrder, saveProviderOrder } from "./services/providerOrder.js";

describe("ST067 metadata provider fallback order", () => {
  let ctx: TestDbContext;
  afterEach(async () => ctx?.cleanup());
  const allow = async () => undefined;

  it("shows each refresh path's chain and stores a permutation", async () => {
    ctx = await createSqliteTestDb();
    const initial = await readProviderOrder(ctx.handle.db);
    expect(initial.domains.find((row) => row.domain === "series")).toEqual({
      domain: "series",
      chain: ["tmdb", "tvdb"],
      order: ["tmdb", "tvdb"],
      custom: false,
    });
    const saved = await saveProviderOrder(ctx.handle.db, { domain: "series", order: ["tvdb", "tmdb"] }, allow);
    expect(saved.domains.find((row) => row.domain === "series")).toMatchObject({ order: ["tvdb", "tmdb"], custom: true });
    const reset = await saveProviderOrder(ctx.handle.db, { domain: "series", order: null }, allow);
    expect(reset.domains.find((row) => row.domain === "series")).toMatchObject({ order: ["tmdb", "tvdb"], custom: false });
  });

  it("refuses an order that adds, drops or repeats a provider", async () => {
    ctx = await createSqliteTestDb();
    for (const order of [["tvdb"], ["tvdb", "anilist"], ["tvdb", "tvdb"]])
      await expect(saveProviderOrder(ctx.handle.db, { domain: "series", order }, allow)).rejects.toMatchObject({ statusCode: 400 });
    await expect(saveProviderOrder(ctx.handle.db, { domain: "adult", order: [] }, allow)).rejects.toMatchObject({ statusCode: 400 });
  });

  it("writes nothing when the runtime mode refuses", async () => {
    ctx = await createSqliteTestDb();
    await expect(
      saveProviderOrder(ctx.handle.db, { domain: "series", order: ["tvdb", "tmdb"] }, async () => {
        throw new Error("denied");
      })
    ).rejects.toThrow("denied");
    expect((await readProviderOrder(ctx.handle.db)).domains.every((row) => !row.custom)).toBe(true);
  });
});
