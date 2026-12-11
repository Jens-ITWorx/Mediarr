import { describe, expect, it } from "vitest";
import { testDialects } from "@mediarr/database/testing";
import { numericIdsFor, numericIdFor, qualityProfileNumericIdsFor, resolveCompatQualityProfile } from "./services/compat.js";

/**
 * V3-H12 — the compat-id allocator must be concurrency-safe on BOTH dialects (the cold-start fixture
 * test is SQLite-only). Many concurrent allocations for overlapping refs must yield stable,
 * collision-free ids — proving the atomic `UPDATE ... RETURNING` block reservation holds under real
 * PostgreSQL parallelism, not just SQLite's single writer.
 */
for (const dialect of await testDialects()) {
  describe(`compat id allocation [${dialect.name}]`, () => {
    it("preserves historical numeric profile identity without accepting it as a current selection", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const historical = await numericIdFor(db, "quality-profile:retired-policy");
        const before = await db.selectFrom("compat_id_sequence").selectAll().execute();
        expect((await qualityProfileNumericIdsFor(db, ["retired-policy"])).get("retired-policy")).toBe(historical);
        await expect(resolveCompatQualityProfile(db, historical)).rejects.toMatchObject({ statusCode: 400 });
        await expect(qualityProfileNumericIdsFor(db, ["retired-policy", "missing-policy"])).rejects.toThrow(/quality profile/i);
        expect(await db.selectFrom("compat_id_sequence").selectAll().execute()).toEqual(before);
        expect(await db.selectFrom("compat_numeric_ids").select("numeric_id").execute()).toEqual([{ numeric_id: historical }]);
      } finally { await ctx.cleanup(); }
    });

    it("allocates overlapping profile batches stably and rolls back with its caller", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const ids = ["quality-a", "quality-z", "quality-unused"];
        await db.insertInto("quality_profiles").values(ids.map((id) => ({
          id, name: id, items: "[]", cutoff: "SD", upgrades_allowed: 1,
          min_format_score: 0, cutoff_format_score: null, format_scores: "{}", size_limits: "{}",
          created_at: "2026-10-10T00:00:00.000Z", updated_at: "2026-10-10T00:00:00.000Z",
        }))).execute();
        const profiles = await db.selectFrom("quality_profiles").selectAll().orderBy("id").execute();
        const maps = await Promise.all([
          qualityProfileNumericIdsFor(db, ["quality-z", "quality-a"]),
          qualityProfileNumericIdsFor(db, ["quality-a", "quality-z", "quality-a"]),
        ]);
        expect(maps[0]?.get("quality-a")).toBe(maps[1]?.get("quality-a"));
        expect(maps[0]?.get("quality-z")).toBe(maps[1]?.get("quality-z"));
        expect(maps[0]?.get("quality-a")).not.toBe(maps[0]?.get("quality-z"));
        const sequence = await db.selectFrom("compat_id_sequence").selectAll().execute();
        const bindings = await db.selectFrom("compat_numeric_ids").selectAll().orderBy("numeric_id").execute();
        await expect(db.transaction().execute(async (trx) => {
          expect((await qualityProfileNumericIdsFor(trx, ["quality-unused"])).size).toBe(1);
          throw new Error("caller rollback");
        })).rejects.toThrow("caller rollback");
        expect(await db.selectFrom("compat_numeric_ids").selectAll().orderBy("numeric_id").execute()).toEqual(bindings);
        expect(await db.selectFrom("compat_id_sequence").selectAll().execute()).toEqual(sequence);
        expect(await db.selectFrom("quality_profiles").selectAll().orderBy("id").execute()).toEqual(profiles);
      } finally { await ctx.cleanup(); }
    });

    it("concurrent allocations of OVERLAPPING ref sets never collide and are stable", async () => {
      const ctx = await dialect.create();
      try {
        const refs = Array.from({ length: 400 }, (_, i) => `series:${i}`);
        // 6 concurrent callers, each allocating an overlapping slice of the same ref universe
        const slices = [refs.slice(0, 250), refs.slice(150, 400), refs.slice(0, 400), refs.slice(100, 300), refs.slice(50, 350), refs.slice(200, 400)];
        const maps = await Promise.all(slices.map((s) => numericIdsFor(ctx.handle.db, s)));

        // every ref resolved, and the SAME ref got the SAME id across every caller (stable)
        const canonical = new Map<string, number>();
        for (const m of maps) for (const [ref, id] of m) {
          if (canonical.has(ref)) expect(canonical.get(ref)).toBe(id);
          else canonical.set(ref, id);
        }
        expect(canonical.size).toBe(400);
        // no two refs share a numeric id (would violate the PK if the reservation raced)
        const ids = [...canonical.values()];
        expect(new Set(ids).size).toBe(ids.length);
        // the stored table agrees: one row per ref, all numeric ids distinct
        const rows = await ctx.handle.db.selectFrom("compat_numeric_ids").selectAll().execute();
        expect(rows).toHaveLength(400);
        expect(new Set(rows.map((r) => r.numeric_id)).size).toBe(400);
      } finally {
        await ctx.cleanup();
      }
    });

    it("numericIdFor is idempotent and stable for the same ref", async () => {
      const ctx = await dialect.create();
      try {
        const a = await numericIdFor(ctx.handle.db, "series:x");
        const b = await numericIdFor(ctx.handle.db, "series:x");
        expect(a).toBe(b);
      } finally {
        await ctx.cleanup();
      }
    });
  });
}
