import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { MovieRepository, SeriesRepository } from "@mediarr/domain";
import { exportArchive, importArchive, manifestFor, restoreDrill, type DrDialect } from "./services/dr.js";

/**
 * R19 — PostgreSQL disaster recovery, PROVEN (not merely documented). The portable logical archive
 * must export a populated database and restore it, with matching row counts and content, into a
 * freshly-migrated disposable target — on BOTH SQLite and PostgreSQL. Foreign-key deferral during
 * the restore is exercised because tables are loaded in alphabetical order (e.g. `episodes` before
 * its parent `series`).
 */
for (const dialect of await testDialects()) {
  describe(`disaster recovery round-trip [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    beforeEach(async () => {
      ctx = await dialect.create();
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    async function populate(): Promise<{ movieId: string; seriesId: string }> {
      const movies = new MovieRepository(ctx.handle.db);
      const series = new SeriesRepository(ctx.handle.db);
      const movieId = await movies.create({ title: "Blade Runner 2049", year: 2017 });
      const seriesId = await series.create({ title: "Severance", year: 2022 });
      await series.addSeason(seriesId, 1);
      // child rows whose FK parent (series) is loaded LATER (alphabetical order) — proves FK deferral
      await series.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 1, title: "Good News About Hell" });
      await series.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 2, title: "Half Loop" });
      return { movieId, seriesId };
    }

    it("exports, restores into a fresh target, and every row count matches", async () => {
      await populate();
      const drill = await restoreDrill(ctx.handle.db, dialect.name as DrDialect, async () => {
        const target = await dialect.create();
        return { db: target.handle.db, destroy: target.cleanup };
      });
      expect(drill.mismatches).toEqual([]);
      expect(drill.ok).toBe(true);
      expect(drill.rows).toBeGreaterThan(0);
    });

    it("restored content is faithful (identity + rows survive)", async () => {
      const { seriesId } = await populate();
      const archive = await exportArchive(ctx.handle.db, dialect.name as DrDialect);
      const manifest = manifestFor(archive);
      expect(manifest.rowCount).toBeGreaterThan(0);
      expect(manifest.sha256).toHaveLength(64);

      const target = await dialect.create();
      try {
        await importArchive(target.handle.db, dialect.name as DrDialect, archive);
        // the exact episodes (children of `series`) came back with their series FK intact
        const eps = await target.handle.db
          .selectFrom("episodes")
          .selectAll()
          .where("series_identity_id", "=", seriesId)
          .execute();
        expect(eps).toHaveLength(2);
        expect(eps.map((e) => e.episode_number).sort()).toEqual([1, 2]);
        const restoredSeries = await target.handle.db.selectFrom("series").selectAll().where("identity_id", "=", seriesId).executeTakeFirst();
        expect(restoredSeries?.title).toBe("Severance");
      } finally {
        await target.cleanup();
      }
    });

    it("a corrupt archive fails closed (no half-restore)", async () => {
      await populate();
      const archive = await exportArchive(ctx.handle.db, dialect.name as DrDialect);
      // inject a dangling FK: an episode referencing a non-existent series
      const firstEp = archive.tables["episodes"]![0]!;
      archive.tables["episodes"]!.push({ ...firstEp, identity_id: "ghost-ep", series_identity_id: "no-such-series" });

      const target = await dialect.create();
      try {
        await expect(importArchive(target.handle.db, dialect.name as DrDialect, archive)).rejects.toThrow();
        // the transaction rolled back — the target is untouched (empty), never half-loaded
        const seriesCount = await target.handle.db.selectFrom("series").select((eb) => eb.fn.countAll<number>().as("n")).executeTakeFirstOrThrow();
        expect(Number(seriesCount.n)).toBe(0);
      } finally {
        await target.cleanup();
      }
    });
  });
}
