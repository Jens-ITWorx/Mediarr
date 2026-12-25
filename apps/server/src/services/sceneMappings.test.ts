import { describe, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { IdentityRepository, SeriesRepository } from "@mediarr/domain";
import type { HttpRequester } from "@mediarr/networking";
import { fetchXemMappings, refreshSceneMappings } from "./sceneMappings.js";

/** Master TODO 272 — TheXEM scene mappings stored per episode for anime series. */
const XEM = {
  result: "success",
  data: [
    {
      tvdb: { season: 1, episode: 12, absolute: 12 },
      scene: { season: 1, episode: 12, absolute: 12 },
    },
    {
      tvdb: { season: 1, episode: 13, absolute: 13 },
      scene: { season: 2, episode: 1, absolute: 13 },
    },
    {
      tvdb: { season: 1, episode: 14, absolute: 14 },
      scene: { season: 2, episode: 2, absolute: 14 },
    },
    { tvdb: { season: "x" }, scene: {} },
  ],
};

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

describe("TheXEM scene mappings", () => {
  it("parses only well-formed entries and refuses bad ids", async () => {
    const { http, urls } = fake(XEM);
    const entries = await fetchXemMappings(http, "12345");
    expect(urls).toEqual(["https://thexem.info/map/all?id=12345&origin=tvdb"]);
    expect(entries).toHaveLength(3);
    await expect(fetchXemMappings(http, "12345&x=1")).rejects.toThrow(/TVDB id/);
    expect(await fetchXemMappings(fake({ result: "failure" }).http, "1")).toEqual([]);
  });

  it("stores the differing mappings for anime series with a TVDB id only", async () => {
    const ctx = await createSqliteTestDb();
    try {
      const db = ctx.handle.db;
      const series = new SeriesRepository(db);
      const anime = await series.create({ title: "Fixture Anime", year: 2020 });
      const normal = await series.create({ title: "Fixture Drama", year: 2020 });
      await db
        .updateTable("series")
        .set({ monitor_policy: JSON.stringify({ seriesType: "anime" }) })
        .where("identity_id", "=", anime)
        .execute();
      const identities = new IdentityRepository(db);
      for (const [id, tvdb] of [
        [anime, "12345"],
        [normal, "999"],
      ] as const)
        await identities.setExternalAlias(id, {
          provider: "tvdb",
          namespace: "series",
          value: tvdb,
        });
      // TheTVDB's cross references on the same series are not TheTVDB ids.
      await identities.setExternalAlias(anime, { provider: "tvdb", namespace: "tmdb", value: "777" });
      await series.addSeason(anime, 1);
      const ids: Record<number, string> = {};
      for (const episode of [12, 13, 14])
        ids[episode] = await series.addEpisode(anime, {
          seasonNumber: 1,
          episodeNumber: episode,
          title: `E${episode}`,
        });
      const { http, urls } = fake(XEM);
      expect(await refreshSceneMappings({ db, http })).toEqual({
        anime: 1,
        refreshed: 1,
        mapped: 2,
      });
      expect(urls).toEqual(["https://thexem.info/map/all?id=12345&origin=tvdb"]);
      const rows = await db
        .selectFrom("scene_mappings")
        .select(["episode_identity_id", "scene_season", "scene_episode", "scene_absolute"])
        .orderBy("scene_episode")
        .execute();
      expect(rows).toEqual([
        { episode_identity_id: ids[13], scene_season: 2, scene_episode: 1, scene_absolute: 13 },
        { episode_identity_id: ids[14], scene_season: 2, scene_episode: 2, scene_absolute: 14 },
      ]);
      // fresh mappings are not refetched within a day
      expect(await refreshSceneMappings({ db, http })).toMatchObject({ refreshed: 0 });
      expect(urls).toHaveLength(1);
      // a non-anime series with Sonarr's scene numbering on is fetched too; one whose numbering
      // matches TVDB stores no rows but is not refetched either
      await db
        .updateTable("series")
        .set({ monitor_policy: JSON.stringify({ seriesType: "standard", sceneNumbering: true }) })
        .where("identity_id", "=", normal)
        .execute();
      const same = fake({ result: "success", data: [] });
      expect(await refreshSceneMappings({ db, http: same.http })).toMatchObject({ refreshed: 1 });
      expect(await refreshSceneMappings({ db, http: same.http })).toMatchObject({ refreshed: 0 });
      expect(same.urls).toHaveLength(1);
    } finally {
      await ctx.cleanup();
    }
  });
});
