import { describe, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { MusicRepository, IdentityRepository } from "@mediarr/domain";
import { planFromArr } from "./plan.js";
import { applyPlan } from "./apply.js";
import type { ArrSnapshot } from "./arr.js";

const FOLLOWED = "11111111-1111-4111-8111-000000000001";
const QUIET = "11111111-1111-4111-8111-000000000002";
// The live Lidarr "Standard" profile: albums and singles, studio only, official only.
const STANDARD = {
  id: 1,
  name: "Standard",
  primaryAlbumTypes: [
    { albumType: { id: 2, name: "Single" }, allowed: true },
    { albumType: { id: 4, name: "Other" }, allowed: false },
    { albumType: { id: 1, name: "EP" }, allowed: false },
    { albumType: { id: 0, name: "Album" }, allowed: true },
  ],
  secondaryAlbumTypes: [
    { albumType: { id: 0, name: "Studio" }, allowed: true },
    { albumType: { id: 3, name: "Live" }, allowed: false },
  ],
  releaseStatuses: [{ releaseStatus: { id: 0, name: "Official" }, allowed: true }],
};

const snapshot = (): ArrSnapshot => ({
  source: { app: "lidarr", version: null, location: "https://fixture.invalid" },
  movies: [],
  series: [],
  episodesBySeriesId: new Map(),
  artists: [
    { id: 1, artistName: "Followed", foreignArtistId: FOLLOWED, monitored: true, monitorNewItems: "all", metadataProfileId: 1 },
    { id: 2, artistName: "Quiet", foreignArtistId: QUIET, monitored: true, monitorNewItems: "none", metadataProfileId: 1 },
  ],
  albumsByArtistId: new Map(),
  tracksByAlbumId: new Map(),
  authors: [],
  qualityProfiles: [],
  customFormats: [],
  namingConfig: null,
  delayProfiles: [],
  tags: [],
  rootFolders: [],
  indexers: [],
  downloadClients: [],
  languageProfiles: [],
  metadataProfiles: [STANDARD],
});

describe("Lidarr monitor-new-items migration", () => {
  it("follows the artists Lidarr watches for new albums and carries the metadata profile types", async () => {
    const ctx = await createSqliteTestDb();
    try {
      const db = ctx.handle.db;
      const music = new MusicRepository(db);
      for (const [name, mbid] of [["Followed", FOLLOWED], ["Quiet", QUIET]] as const) {
        const id = await music.createArtist({ name, monitored: true });
        await new IdentityRepository(db).setExternalAlias(id, { provider: "musicbrainz", namespace: "artist", value: mbid });
      }
      const plan = await planFromArr(db, snapshot());
      const item = plan.items.find((entry) => entry.kind === "music-follow");
      expect(item).toMatchObject({
        payload: { artistMbids: [FOLLOWED], types: { primary: ["Single", "Album"], secondary: [] } },
      });
      const only = { ...plan, items: plan.items.filter((entry) => entry.kind === "music-follow") };
      await applyPlan(db, only);
      const follows = await db
        .selectFrom("music_artist_follows")
        .innerJoin("artists", "artists.identity_id", "music_artist_follows.artist_identity_id")
        .select(["artists.name", "music_artist_follows.updated_at"])
        .execute();
      expect(follows).toEqual([{ name: "Followed", updated_at: "1970-01-01T00:00:00.000Z" }]);
      const types = await db.selectFrom("app_settings").select("value").where("key", "=", "music.follow.releaseTypes").executeTakeFirst();
      expect(JSON.parse(types!.value)).toEqual({ primary: ["Single", "Album"], secondary: [] });

      // A second run changes nothing, and never overwrites a policy the operator set.
      await db.updateTable("app_settings").set({ value: JSON.stringify({ primary: ["Album"], secondary: [] }) }).where("key", "=", "music.follow.releaseTypes").execute();
      const again = await applyPlan(db, only);
      expect(again.counts["music-follow"]).toEqual({ planned: 1, applied: 0 });
      expect(JSON.parse((await db.selectFrom("app_settings").select("value").where("key", "=", "music.follow.releaseTypes").executeTakeFirst())!.value)).toEqual({ primary: ["Album"], secondary: [] });
    } finally {
      await ctx.cleanup();
    }
  });

  it("refuses forged follow evidence", async () => {
    const ctx = await createSqliteTestDb();
    try {
      const plan = await planFromArr(ctx.handle.db, snapshot());
      const item = plan.items.find((entry) => entry.kind === "music-follow")!;
      item.payload = { artistMbids: ["not-an-id"] };
      const result = await applyPlan(ctx.handle.db, { ...plan, items: [item] });
      expect(result.failed.length + (result.counts["music-follow"]?.applied ?? 0)).toBe(1);
      expect(result.counts["music-follow"]?.applied ?? 0).toBe(0);
    } finally {
      await ctx.cleanup();
    }
  });
});
