import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { IdentityRepository, MetadataRepository } from "@mediarr/domain";
import { MetadataOrchestrator, type MetadataProvider, type ProviderFieldValues } from "./orchestrator.js";
import { FALLBACK_MATRIX, refreshConfigForDomain, providerCacheTtlMs } from "./fallback.js";

/**
 * Fallback matrix: proves the resolution is FIELD/CAPABILITY-specific (not a flat provider list),
 * that evidence fields merge, and that cache lifetime is derived per provider from its usage
 * policy. Provider resolution runs through the real orchestrator with providers keyed as the
 * real adapters (anilist/tmdb/tvdb) so the matrix's fieldPriority is actually exercised.
 */

class FakeProvider implements MetadataProvider {
  constructor(
    readonly key: string,
    readonly domains: string[],
    private readonly value: ProviderFieldValues
  ) {}
  fetch(): Promise<ProviderFieldValues> {
    return Promise.resolve(this.value);
  }
}

describe("FALLBACK_MATRIX config", () => {
  it("is field/capability-specific for series, not a flat provider list", () => {
    const cfg = refreshConfigForDomain("series");
    expect(cfg.providerPriority).toEqual(["tmdb", "tvdb"]);
    // per-field chains + merge strategies exist — this is the requirement, not providerPriority alone
    expect(cfg.fieldPriority?.episodeCount).toEqual(["tmdb"]);
    expect(cfg.fieldPriority?.title).toEqual(["tmdb", "tvdb"]);
    expect(cfg.fieldMerge?.genres).toBe("union");
    expect(cfg.fieldMerge?.alternateTitles).toBe("union");
  });

  it("derives cache lifetime per provider from its usage policy", () => {
    const DAY = 24 * 60 * 60 * 1000;
    // velocity-sensitive / low-volume providers are cached much longer
    expect(providerCacheTtlMs("openlibrary")).toBe(7 * DAY);
    expect(providerCacheTtlMs("comicvine")).toBe(7 * DAY);
    expect(providerCacheTtlMs("musicbrainz")).toBe(7 * DAY);
    // moderate providers use the standard day TTL
    expect(providerCacheTtlMs("tmdb")).toBe(DAY);
    expect(providerCacheTtlMs("anilist")).toBe(DAY);
  });

  it("covers every provider domain with a resilient degraded note", () => {
    for (const entry of Object.values(FALLBACK_MATRIX)) {
      expect(entry.providerPriority.length).toBeGreaterThan(0);
      expect(entry.degraded).toMatch(/\S/);
    }
  });
});

describe("field-level resolution through the orchestrator (anime)", () => {
  let ctx: TestDbContext;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it("resolves each field from its own priority chain and unions evidence fields", async () => {
    const db = ctx.handle.db;
    const identities = new IdentityRepository(db);
    const metadata = new MetadataRepository(db);
    const id = await identities.create("series"); // an anime entity is a series-kind identity

    const orch = new MetadataOrchestrator(db);
    // anilist owns anime identity; tmdb/tvdb enrich. anilist OMITS year+status so those fall back.
    orch.register(
      new FakeProvider("anilist", ["anime", "manga"], {
        fields: { title: "Frieren", episodeCount: 28, genres: ["Fantasy"] },
        aliases: [{ namespace: "anime", value: "154587" }],
        confidence: 0.95,
      })
    );
    orch.register(
      new FakeProvider("tmdb", ["anime", "series"], {
        fields: { title: "Frieren: TMDB", year: 2023, status: "Returning Series", genres: ["Adventure"] },
        aliases: [{ namespace: "series", value: "209867" }],
        confidence: 0.8,
      })
    );
    orch.register(
      new FakeProvider("tvdb", ["anime", "series"], {
        fields: { title: "Frieren: TVDB", status: "Continuing", alternateTitles: ["Sousou no Frieren"] },
        aliases: [{ namespace: "series", value: "424536" }],
        confidence: 0.75,
      })
    );

    const report = await orch.refresh(id, "anime", { title: "Frieren" }, refreshConfigForDomain("anime"), "foreground");

    // title -> anilist (top of the title chain), NOT last-writer tvdb
    expect((await metadata.getField(id, "title"))?.value).toBe("Frieren");
    // year -> tmdb (anilist omitted it; field-level fallback, not whole-provider fallback)
    expect((await metadata.getField(id, "year"))?.value).toBe(2023);
    // status -> tmdb (first in the status chain that returned it), never tvdb-last-writer
    expect((await metadata.getField(id, "status"))?.value).toBe("Returning Series");
    // genres -> union across contributors
    expect((await metadata.getField(id, "genres"))?.value).toEqual(["Fantasy", "Adventure"]);
    // alternateTitles -> only tvdb offered it
    expect((await metadata.getField(id, "alternateTitles"))?.value).toEqual(["Sousou no Frieren"]);
    expect(report.providersFailed).toHaveLength(0);
  });
});
