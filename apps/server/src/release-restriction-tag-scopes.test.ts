import { describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { MovieRepository, SeriesRepository } from "@mediarr/domain";
import { readRestrictionTagScopes } from "./routes/releaseRestrictions.js";

for (const dialect of await testDialects()) {
  describe(`restriction tag catalog usage [${dialect.name}]`, () => {
    it("counts distinct current movie/series titles, ignores stale/private/unsupported refs, and does not mutate assignments", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const movie = await new MovieRepository(db).create({ title: "Tagged movie" });
        const series = await new SeriesRepository(db).create({ title: "Tagged series" });
        await db.insertInto("compat_tags").values([{ id: 14, label: "Kids", created_at: nowIso() }, { id: 19, label: "Unused", created_at: nowIso() }]).execute();
        await db.insertInto("resource_tags").values([
          `movie:${movie}`, `series:${series}`, "movie:deleted-title", `adult-video:${movie}`, `episode:${series}`,
        ].map(resource_ref => ({ resource_ref, tag_id: 14, created_at: nowIso() }))).execute();
        const before = await db.selectFrom("resource_tags").selectAll().orderBy("resource_ref").execute();
        expect(await readRestrictionTagScopes(db)).toEqual({ tags: [{ id: 14, label: "Kids", titleCount: 2 }, { id: 19, label: "Unused", titleCount: 0 }], tagsTruncated: false });
        expect(await db.selectFrom("resource_tags").selectAll().orderBy("resource_ref").execute()).toEqual(before);
        await db.deleteFrom("movies").where("identity_id", "=", movie).execute();
        expect((await readRestrictionTagScopes(db)).tags[0]?.titleCount).toBe(1);
      } finally { await ctx.cleanup(); }
    });

    it("returns a valid empty catalog and caps the response while counting across parameter chunks", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        expect(await readRestrictionTagScopes(db)).toEqual({ tags: [], tagsTruncated: false });
        const tags = Array.from({ length: 1002 }, (_, index) => ({ id: index + 1, label: `Tag ${String(index + 1).padStart(4, "0")}`, created_at: nowIso() }));
        for (let start = 0; start < tags.length; start += 200) await db.insertInto("compat_tags").values(tags.slice(start, start + 200)).execute();
        const movie = await new MovieRepository(db).create({ title: "One title with several tags" });
        await db.insertInto("resource_tags").values([1, 901, 1000, 1001].map(tag_id => ({ tag_id, resource_ref: `movie:${movie}`, created_at: nowIso() }))).execute();
        const result = await readRestrictionTagScopes(db);
        expect(result.tagsTruncated).toBe(true); expect(result.tags).toHaveLength(1000);
        for (const id of [1, 901, 1000]) expect(result.tags.find(tag => tag.id === id)?.titleCount).toBe(1);
        expect(result.tags.some(tag => tag.id === 1001)).toBe(false);
        expect(result.tags.find(tag => tag.id === 900)?.titleCount).toBe(0);
      } finally { await ctx.cleanup(); }
    });
  });
}
