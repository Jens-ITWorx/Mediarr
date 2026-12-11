import { describe, expect, it } from "vitest";
import { planFromArr } from "./plan.js";
import type { ArrSnapshot } from "./arr.js";

const base = (app: "radarr" | "sonarr", colon: unknown): ArrSnapshot => ({
  source: { app, version: null, location: "https://fixture.invalid" },
  movies: [],
  series: [],
  episodesBySeriesId: new Map(),
  artists: [],
  albumsByArtistId: new Map(),
  tracksByAlbumId: new Map(),
  authors: [],
  qualityProfiles: [],
  customFormats: [],
  namingConfig: { colonReplacementFormat: colon },
  delayProfiles: [],
  tags: [],
  rootFolders: [],
  indexers: [],
  downloadClients: [],
  languageProfiles: [],
});

const db = (await import("@mediarr/database/testing")).createSqliteTestDb;

describe("colon replacement migration", () => {
  it("carries each donor's colon replacement to its own library and reports one with no equivalent", async () => {
    const ctx = await db();
    try {
      const radarr = await planFromArr(ctx.handle.db, base("radarr", "delete"));
      expect(radarr.items.find((item) => item.name === "naming.movieColon")).toMatchObject({
        kind: "naming", action: "create", payload: { settings: { "naming.movieColon": "delete" } },
      });
      const sonarr = await planFromArr(ctx.handle.db, base("sonarr", 4));
      expect(sonarr.items.find((item) => item.name === "naming.episodeColon")).toMatchObject({
        action: "create", payload: { settings: { "naming.episodeColon": "smart" } },
      });
      const odd = await planFromArr(ctx.handle.db, base("sonarr", 1));
      expect(odd.items.some((item) => item.name === "naming.episodeColon")).toBe(false);
      expect(odd.unsupported.some((entry) => entry.name === "colonReplacementFormat")).toBe(true);
      await ctx.handle.db.insertInto("app_settings")
        .values({ key: "naming.movieColon", value: "smart", updated_at: new Date().toISOString() }).execute();
      const styled = await planFromArr(ctx.handle.db, { ...base("sonarr", 4), namingConfig: { colonReplacementFormat: 4, multiEpisodeStyle: 0 } });
      expect(styled.items.find((item) => item.name === "naming.multiEpisodeStyle")).toMatchObject({
        action: "create", payload: { settings: { "naming.multiEpisodeStyle": "extend" } },
      });
      const kept = await planFromArr(ctx.handle.db, base("radarr", "delete"));
      expect(kept.items.find((item) => item.name === "naming.movieColon")?.action).toBe("skip-exists");
    } finally {
      await ctx.cleanup();
    }
  });
});
