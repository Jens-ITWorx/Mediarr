import { describe, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { applyPlan } from "./apply.js";
import type { MigrationPlan } from "./types.js";

describe("migration naming control boundary", () => {
  it.each(["runtime.denyAllSideEffects", "migration.takeover.state", "secrets.keyFingerprint", "naming.unsupported"])("rejects %s before any earlier plan item changes canonical state", async (key) => {
    const ctx = await createSqliteTestDb();
    try {
      const plan: MigrationPlan = { source: { app: "aonarr", version: "config-bundle-1", location: "fixture" }, unsupported: [], conflicts: [], items: [
        { kind: "author", name: "Must not be created", action: "create", provenance: "fixture", payload: { name: "Must not be created", monitored: true } },
        { kind: "naming", name: "templates", action: "merge", provenance: "fixture", payload: { settings: { "naming.movieFile": "{MovieTitle}", [key]: "0" } } },
      ] };
      await expect(applyPlan(ctx.handle.db, plan)).rejects.toThrow("only supported naming template keys");
      expect(await ctx.handle.db.selectFrom("authors").select("identity_id").execute()).toEqual([]);
      expect(await ctx.handle.db.selectFrom("app_settings").select("key").where("key", "=", "naming.movieFile").execute()).toEqual([]);
    } finally { await ctx.cleanup(); }
  });

  it("preserves the supported donor movie and series naming conversions", async () => {
    const ctx = await createSqliteTestDb();
    try {
      const settings = Object.fromEntries(["movieFile", "movieFolder", "episodeFile", "dailyEpisodeFile", "animeEpisodeFile", "seriesFolder", "seasonFolder"].map((key) => [`naming.${key}`, "template"]));
      const result = await applyPlan(ctx.handle.db, { source: { app: "sonarr", version: "4", location: "fixture" }, unsupported: [], conflicts: [], items: [{ kind: "naming", name: "templates", action: "merge", provenance: "fixture", payload: { settings } }] });
      expect(result.failed).toEqual([]);
      expect(await ctx.handle.db.selectFrom("app_settings").select("key").where("key", "like", "naming.%").execute()).toHaveLength(7);
    } finally { await ctx.cleanup(); }
  });
});
