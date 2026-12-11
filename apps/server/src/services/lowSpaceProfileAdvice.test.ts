import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { lowSpaceProfileAdvice, profileWeight } from "./lowSpaceProfileAdvice.js";

/** FE020 — a nearly full library suggests a profile without 4K (advice only). */
describe("low-space profile advice", () => {
  let ctx: TestDbContext;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    const at = nowIso();
    const quality = (id: string, items: string[]) =>
      ctx.handle.db
        .insertInto("quality_profiles")
        .values({
          id,
          name: id,
          items: JSON.stringify(items),
          cutoff: items[0]!,
          upgrades_allowed: 1,
          min_format_score: 0,
          cutoff_format_score: null,
          format_scores: "[]",
          size_limits: "{}",
          created_at: at,
          updated_at: at,
        })
        .execute();
    await quality("q-uhd", ["WEBDL-2160p", "WEBDL-1080p"]);
    await quality("q-hd", ["WEBDL-1080p", "WEBDL-720p"]);
    const profile = (id: string, name: string, qualityProfileId: string, isDefault = 0) =>
      ctx.handle.db
        .insertInto("representation_profiles")
        .values({
          id,
          name,
          domain: "movie",
          slots: JSON.stringify([{ key: "main", label: "Main", qualityProfileId, rootFolderId: null, clientTag: null, required: true }]),
          is_default: isDefault,
          created_at: at,
          updated_at: at,
        })
        .execute();
    await profile("p-uhd", "Ultra", "q-uhd", 1);
    await profile("p-hd", "Full HD", "q-hd");
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  const roots = [
    { id: "library:movie", kind: "library" as const, domain: "movie", path: "/films", writable: false },
    { id: "library:movie-2", kind: "library" as const, domain: "movie", path: "/films2", writable: false },
  ];

  it("weighs a quality list by whether it allows 4K", () => {
    expect(profileWeight(["Bluray-2160p"])).toBe("heavy");
    expect(profileWeight(["WEBDL-1080p"])).toBe("light");
    expect(profileWeight([])).toBe("unknown");
  });

  it("suggests the profile without 4K when every folder is under 15% free", async () => {
    const advice = await lowSpaceProfileAdvice({ db: ctx.handle.db, domain: "movie", roots, freeShare: async (path) => (path === "/films" ? 0.08 : 0.12) });
    expect(advice).toEqual({ freePercent: 12, heavyProfileIds: ["p-uhd"], lighter: { profileId: "p-hd", profileName: "Full HD" } });
  });

  it("stays silent when one folder has room or a folder cannot be measured", async () => {
    expect(await lowSpaceProfileAdvice({ db: ctx.handle.db, domain: "movie", roots, freeShare: async (path) => (path === "/films" ? 0.05 : 0.4) })).toBeNull();
    expect(await lowSpaceProfileAdvice({ db: ctx.handle.db, domain: "movie", roots, freeShare: async (path) => (path === "/films" ? 0.05 : null) })).toBeNull();
    expect(await lowSpaceProfileAdvice({ db: ctx.handle.db, domain: "series", roots, freeShare: async () => 0.01 })).toBeNull();
  });
});
