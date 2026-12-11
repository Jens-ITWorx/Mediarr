import type { Kysely } from "kysely";
import { describe, expect, it } from "vitest";
import { nowIso } from "./index.js";
import { up } from "./migrations/0137_lowercase_sort_titles.js";
import { testDialects } from "./testing.js";

describe.each(await testDialects())(
  "Lowercase sort titles migration 0137 [$name]",
  ({ create }) => {
    it("lower-cases legacy movie/series/collection sort titles (incl. non-ASCII) and is idempotent", async () => {
      const { handle, cleanup } = await create();
      try {
        const db = handle.db;
        const now = nowIso();
        const movieId = "11111111-1111-4111-8111-111111111111";
        const seriesId = "22222222-2222-4222-8222-222222222222";
        await db
          .insertInto("media_identities")
          .values([
            { id: movieId, kind: "movie", created_at: now, updated_at: now },
            { id: seriesId, kind: "series", created_at: now, updated_at: now },
          ])
          .execute();
        const common = {
          year: 2001,
          monitored: 1,
          monitor_policy: null,
          representation_profile_id: null,
          added_at: now,
          updated_at: now,
        };
        await db
          .insertInto("movies")
          .values({
            ...common,
            identity_id: movieId,
            title: "Élan Vital",
            sort_title: "ÉLAN Vital",
            status: "released",
          })
          .execute();
        await db
          .insertInto("series")
          .values({
            ...common,
            identity_id: seriesId,
            title: "The Wire",
            sort_title: "Wire, The",
            status: "ended",
          })
          .execute();
        const schema = db as unknown as Kysely<unknown>;
        await up(schema);
        await up(schema);
        const movie = await db
          .selectFrom("movies")
          .select(["title", "sort_title"])
          .executeTakeFirstOrThrow();
        const series = await db
          .selectFrom("series")
          .select(["title", "sort_title"])
          .executeTakeFirstOrThrow();
        expect(movie).toEqual({ title: "Élan Vital", sort_title: "élan vital" });
        expect(series).toEqual({ title: "The Wire", sort_title: "wire, the" });
      } finally {
        await cleanup();
      }
    });
  }
);
