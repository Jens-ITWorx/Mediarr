import { describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { IdentityRepository, SeriesRepository } from "@mediarr/domain";
import type { HttpRequester } from "@mediarr/networking";
import { parseAnimeList, syncAnimeIdMappings } from "./animeIdMappings.js";

/** Master TODO 350 — cross-provider anime ids. */
const list = [
  {
    anidb_id: 69,
    anilist_id: 21,
    mal_id: 21,
    thetvdb_id: 81797,
    themoviedb_id: "37854",
    type: "TV",
    season: { tvdb: 1 },
  },
  { anidb_id: 7000, anilist_id: 9999, thetvdb_id: 81797, season: { tvdb: 2 } },
  { anilist_id: 5 },
  ...Array.from({ length: 120 }, (_, index) => ({
    anidb_id: 100_000 + index,
    anilist_id: 200_000 + index,
  })),
];

const fake = (body: unknown) => {
  const urls: string[] = [];
  const http = {
    request: async (url: string) => {
      urls.push(url);
      return {
        statusCode: 200,
        headers: {},
        body: Buffer.alloc(0),
        url,
        text: () => "",
        json: () => body,
      };
    },
  } as unknown as HttpRequester;
  return { http, urls };
};

describe("anime id mappings", () => {
  it("parses entries keyed by AniDB id and skips ones without", () => {
    const rows = parseAnimeList(list);
    expect(rows).toHaveLength(122);
    expect(rows[0]).toEqual({
      anidb_id: 69,
      anilist_id: 21,
      mal_id: 21,
      tvdb_id: 81797,
      tvdb_season: 1,
      tmdb_id: 37854,
      kind: "TV",
    });
    expect(() => parseAnimeList({})).toThrow();
  });

  it("does nothing until the owner enables the source, then links anime series by TVDB id", async () => {
    const ctx = await createSqliteTestDb();
    try {
      const db = ctx.handle.db;
      const { http, urls } = fake(list);
      expect(await syncAnimeIdMappings({ db, http })).toEqual({ enabled: false, rows: 0 });
      expect(urls).toEqual([]);

      const series = new SeriesRepository(db);
      const anime = await series.create({ title: "One Piece", year: 1999 });
      const drama = await series.create({ title: "Not Anime", year: 1999 });
      await db
        .updateTable("series")
        .set({ monitor_policy: JSON.stringify({ seriesType: "anime" }) })
        .where("identity_id", "=", anime)
        .execute();
      const identities = new IdentityRepository(db);
      await identities.setExternalAlias(anime, {
        provider: "tvdb",
        namespace: "series",
        value: "81797",
      });
      await identities.setExternalAlias(drama, {
        provider: "tvdb",
        namespace: "series",
        value: "81797-not-anime",
      });
      await db
        .insertInto("app_settings")
        .values({
          key: "anime.idMappings.source",
          value: "https://lists.example/anime.json",
          updated_at: nowIso(),
        })
        .execute();

      expect(await syncAnimeIdMappings({ db, http })).toEqual({
        enabled: true,
        rows: 122,
        linked: 1,
      });
      expect(urls).toEqual(["https://lists.example/anime.json"]);
      const aliases = await db
        .selectFrom("external_aliases")
        .select(["provider", "namespace", "value"])
        .where("identity_id", "=", anime)
        .where("provider", "in", ["anidb", "anilist"])
        .orderBy("provider")
        .orderBy("namespace")
        .execute();
      // season 1's AniDB entry represents the show
      expect(aliases).toEqual([
        { provider: "anidb", namespace: "anime", value: "69" },
        { provider: "anilist", namespace: "anime", value: "21" },
        { provider: "anilist", namespace: "mal-anime", value: "21" },
      ]);

      // a verified AniList id is never replaced by the list value
      await identities.setExternalAlias(anime, {
        provider: "anilist",
        namespace: "anime",
        value: "424242",
        confidence: 1,
      });
      // a series known only by TMDB never takes a MOVIE entry's ids
      const tmdbSeries = await series.create({ title: "Movie Clash", year: 2001 });
      await db
        .updateTable("series")
        .set({ monitor_policy: JSON.stringify({ seriesType: "anime" }) })
        .where("identity_id", "=", tmdbSeries)
        .execute();
      await identities.setExternalAlias(tmdbSeries, {
        provider: "tmdb",
        namespace: "series",
        value: "555",
      });
      await db
        .updateTable("app_settings")
        .set({ value: "https://lists.example/anime2.json" })
        .where("key", "=", "anime.idMappings.source")
        .execute();
      const withMovie = fake([
        ...list,
        { anidb_id: 8000, anilist_id: 8001, themoviedb_id: 555, type: "MOVIE" },
      ]);
      await syncAnimeIdMappings({ db, http: withMovie.http });
      const anilist = await db
        .selectFrom("external_aliases")
        .select("value")
        .where("identity_id", "=", anime)
        .where("provider", "=", "anilist")
        .where("namespace", "=", "anime")
        .executeTakeFirstOrThrow();
      expect(anilist.value).toBe("424242");
      const movieIds = await db
        .selectFrom("external_aliases")
        .select("provider")
        .where("identity_id", "=", tmdbSeries)
        .where("provider", "in", ["anidb", "anilist"])
        .execute();
      expect(movieIds).toEqual([]);
    } finally {
      await ctx.cleanup();
    }
  });

  it("keeps the previous mapping when the list looks truncated", async () => {
    const ctx = await createSqliteTestDb();
    try {
      const db = ctx.handle.db;
      await db
        .insertInto("app_settings")
        .values({
          key: "anime.idMappings.source",
          value: "https://lists.example/anime.json",
          updated_at: nowIso(),
        })
        .execute();
      await expect(syncAnimeIdMappings({ db, http: fake(list.slice(0, 5)).http })).rejects.toThrow(
        /suspiciously small/
      );
    } finally {
      await ctx.cleanup();
    }
  });
});
