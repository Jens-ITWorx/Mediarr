import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { IdentityRepository } from "@mediarr/domain";
import { MetadataOrchestrator, type MetadataProvider, type ProviderFieldValues } from "./orchestrator.js";
import { applyProviderOrder, parseProviderOrders, PROVIDER_ORDER_KEY, validProviderOrder } from "./provider-order.js";

describe("ST067 provider fallback order", () => {
  it("accepts only an exact permutation of the domain's chain", () => {
    expect(validProviderOrder("series", ["tvdb", "tmdb"])).toBe(true);
    expect(validProviderOrder("series", ["tvdb"])).toBe(false);
    expect(validProviderOrder("series", ["tvdb", "anilist"])).toBe(false);
    expect(validProviderOrder("series", ["tvdb", "tvdb"])).toBe(false);
    expect(validProviderOrder("unknown", [])).toBe(false);
  });

  it("drops stored entries that are not valid", () => {
    expect(parseProviderOrders({ series: ["tvdb", "tmdb"], comic: ["x"], movie: "tmdb" })).toEqual({ series: ["tvdb", "tmdb"] });
    expect(parseProviderOrders(null)).toEqual({});
  });

  it("permutes provider and field chains without adding providers", () => {
    const config = { providerPriority: ["tmdb", "tvdb"], fieldPriority: { title: ["tmdb", "tvdb"], episodeCount: ["tmdb"] } };
    expect(applyProviderOrder(config, ["tvdb", "tmdb"])).toEqual({
      providerPriority: ["tvdb", "tmdb"],
      fieldPriority: { title: ["tvdb", "tmdb"], episodeCount: ["tmdb"] },
    });
    expect(applyProviderOrder(config, undefined)).toBe(config);
  });

  describe("through the orchestrator", () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await createSqliteTestDb();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    class Fake implements MetadataProvider {
      constructor(readonly key: string, readonly domains: string[], private readonly value: ProviderFieldValues) {}
      fetch(): Promise<ProviderFieldValues> {
        return Promise.resolve(this.value);
      }
    }

    it("lets the stored order decide which provider's value wins", async () => {
      const orchestrator = new MetadataOrchestrator(ctx.handle.db);
      orchestrator.register(new Fake("tmdb", ["series"], { fields: { title: "From TMDB" } }));
      orchestrator.register(new Fake("tvdb", ["series"], { fields: { title: "From TVDB" } }));
      const identityId = await new IdentityRepository(ctx.handle.db).create("series");
      const before = await orchestrator.refresh(identityId, "series", { title: "x" }, { providerPriority: ["tmdb", "tvdb"] });
      expect(before.fieldsApplied.title).toBe("tmdb");
      await ctx.handle.db
        .insertInto("app_settings")
        .values({ key: PROVIDER_ORDER_KEY, value: JSON.stringify({ series: ["tvdb", "tmdb"] }), updated_at: new Date().toISOString() })
        .execute();
      const after = await orchestrator.refresh(identityId, "series", { title: "x" }, { providerPriority: ["tmdb", "tvdb"] });
      expect(after.fieldsApplied.title).toBe("tvdb");
    });
  });
});
