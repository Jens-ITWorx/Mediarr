import { createSqliteTestDb } from "@mediarr/database/testing";
import { IdentityRepository, SeriesRepository } from "@mediarr/domain";
import { expect, it, vi } from "vitest";
import { loadSeriesSyncStructure } from "./seriesSyncIdentity.js";

it("rejects a queued sync for a replaced TMDB alias before reading the provider", async () => {
  const context = await createSqliteTestDb();
  try {
    const db = context.handle.db;
    const seriesId = await new SeriesRepository(db).create({ title: "Rebound series" });
    const identities = new IdentityRepository(db);
    await identities.setExternalAlias(seriesId, {
      provider: "tmdb", namespace: "series", value: "101", confidence: 0.8,
    });
    await identities.setExternalAlias(seriesId, {
      provider: "tvdb", namespace: "series", value: "202",
    });
    await identities.setExternalAlias(seriesId, {
      provider: "tmdb", namespace: "series", value: "303",
    });
    const source = {
      readTmdb: vi.fn(async () => {
        throw new Error("stale job reached the wrong provider catalog");
      }),
      readByTvdb: vi.fn(),
      authorize: vi.fn(),
    };

    await expect(loadSeriesSyncStructure(db, seriesId, "101", source)).rejects.toMatchObject({
      reasons: ["series-provider-identity-changed"],
    });
    expect(source.readTmdb).not.toHaveBeenCalled();
    expect(source.readByTvdb).not.toHaveBeenCalled();
    expect(source.authorize).not.toHaveBeenCalled();
  } finally {
    await context.cleanup();
  }
});
