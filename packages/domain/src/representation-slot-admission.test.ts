import { afterEach, beforeEach, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { createSqliteDb, nowIso, sql, type Db, type DbHandle } from "@mediarr/database";
import { MovieRepository } from "./movies.js";
import { SeriesRepository } from "./series.js";
import {
  MovieRepresentationRepository,
  EpisodeRepresentationRepository,
} from "./representations.js";

let ctx: TestDbContext;
let second: DbHandle;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
  const databases = await sql<{ name: string; file: string }>`pragma database_list`.execute(
    ctx.handle.db
  );
  second = createSqliteDb(databases.rows.find((row) => row.name === "main")!.file);
  // Both drivers run on this thread: observe the competing lock immediately, then retry after commit.
  await sql`pragma busy_timeout = 0`.execute(second.db);
  const now = nowIso();
  await ctx.handle.db
    .insertInto("quality_profiles")
    .values({
      id: "quality",
      name: "Quality",
      items: "[]",
      cutoff: "SD",
      upgrades_allowed: 1,
      min_format_score: 0,
      cutoff_format_score: null,
      format_scores: "{}",
      size_limits: "{}",
      created_at: now,
      updated_at: now,
    })
    .execute();
});
afterEach(async () => {
  await second?.destroy();
  await ctx?.cleanup();
});

for (const domain of ["movie", "episode"] as const) {
  it.each([null, "quality"])(
    `${domain} obtains writer admission before its first slot read (%s)`,
    async (qualityProfileId) => {
      const db = ctx.handle.db;
      let parentId: string;
      if (domain === "movie") {
        const movie = await new MovieRepository(db).create({ title: "Concurrent movie" });
        parentId = (
          await db
            .selectFrom("movie_editions")
            .select("id")
            .where("movie_identity_id", "=", movie)
            .executeTakeFirstOrThrow()
        ).id;
      } else {
        const series = new SeriesRepository(db);
        parentId = await series.addEpisode(await series.create({ title: "Concurrent series" }), {
          seasonNumber: 1,
          episodeNumber: 1,
        });
      }
      const table = domain === "movie" ? "movie_representations" : "episode_representations";
      const ensure = (connection: Db, slotKey: string) =>
        domain === "movie"
          ? new MovieRepresentationRepository(connection).ensureSlot({
              editionId: parentId,
              slotKey,
              qualityProfileId,
            })
          : new EpisodeRepresentationRepository(connection).ensureSlot({
              episodeIdentityId: parentId,
              slotKey,
              qualityProfileId,
            });
      let pendingRead: object | undefined;
      let attempted = false;
      let competingError: unknown;
      const interleaved = db.withPlugin({
        transformQuery({ node, queryId }) {
          if (
            node.kind === "SelectQueryNode" &&
            node.from?.froms.some(
              (from) =>
                from.kind === "TableNode" &&
                (from as { kind: "TableNode"; table: { identifier: { name: string } } }).table
                  .identifier.name === table
            )
          )
            pendingRead = queryId;
          return node;
        },
        async transformResult({ result, queryId }) {
          if (queryId === pendingRead && !attempted) {
            attempted = true;
            try {
              await ensure(second.db, "second");
            } catch (error) {
              competingError = error;
            }
          }
          return result;
        },
      });
      await ensure(interleaved, "first");
      expect(attempted).toBe(true);
      expect(competingError).toMatchObject({ code: "SQLITE_BUSY" });
      await ensure(second.db, "second");
      const rows = await db
        .selectFrom(table)
        .select(["slot_key", "quality_profile_id"])
        .orderBy("slot_key")
        .execute();
      expect(rows).toEqual([
        { slot_key: "first", quality_profile_id: qualityProfileId },
        { slot_key: "second", quality_profile_id: qualityProfileId },
      ]);
    }
  );
}
