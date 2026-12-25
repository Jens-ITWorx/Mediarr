import { createSqliteTestDb } from "@mediarr/database/testing";
import { FileAssetRepository, IdentityRepository, SeriesRepository } from "@mediarr/domain";
import type { DonorFile, DonorFileSnapshot, StatResult } from "@mediarr/migration";
import { expect, it } from "vitest";
import { verifySonarrFileEvidence } from "./sonarrFileEvidence.js";

/**
 * Audit 2026-12-24: 11,881 files under /Series were missing but still linked to their episodes, and
 * 8,219 episodes had only missing files. When the Sonarr file check (apply) verifies an episode's
 * linked donor file on disk, links of that episode to files missing for over a day are forgotten.
 */
it("forgets an episode's links to long-missing files once its donor file is verified", async () => {
  const ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  try {
    const native = { sonarrEpisodeId: 100, tvdbId: 200, season: 1, episode: 1,
      title: "The exact episode", airDate: "2024-01-02", monitored: true };
    const active = "/Series/Fixture/Season 01/Fixture - S01E01 - 2160p.mkv";
    const mtime = "2024-01-02T02:00:00.000Z";
    const stat: StatResult = { sizeBytes: 50, deviceId: "42", inode: "100", mtime, linkCount: 1 };
    const snapshot: DonorFileSnapshot = {
      source: { app: "sonarr", location: "http://fixture.invalid", version: "fixture" },
      items: [{ provider: "tvdb", externalId: "400", title: "Fixture", hasFile: true }],
      rootFolders: ["/Series"],
      files: [{
        domain: "episode", provider: "tvdb", externalId: "400", itemTitle: "Fixture", season: 1, episodes: [1],
        sonarrSeriesId: 10, sonarrFileId: 1, sonarrEpisodeLinks: [native], donorPath: active, sizeBytes: 50,
        dateAdded: null, quality: null, resolution: null, languages: [], mediaInfo: null,
      } satisfies DonorFile],
    };
    const library = new SeriesRepository(db);
    const owner = await library.create({ title: "Fixture" });
    await new IdentityRepository(db).setExternalAlias(owner, { provider: "tvdb", namespace: "series", value: "400" });
    await library.addSeason(owner, 1);
    const episode = await library.addEpisode(owner, { seasonNumber: 1, episodeNumber: 1, title: native.title, airDate: native.airDate });
    const other = await library.addEpisode(owner, { seasonNumber: 1, episodeNumber: 2, title: "Another" });
    await db.insertInto("root_folders").values({ id: "series-root", domain: "series", label: "Series",
      path: "/Series", created_at: mtime }).execute();
    const assets = new FileAssetRepository(db);
    const verified = await assets.upsertByPath({ path: active, ...stat });
    await library.mapFileToEpisodes(verified.id, [episode]);
    const missing = async (name: string, missingFor: number, episodes: string[]) => {
      const asset = await assets.upsertByPath({ path: `/Series/Fixture/Season 01/${name}`, sizeBytes: 10 });
      await db.updateTable("file_assets").set({ missing_since: new Date(Date.now() - missingFor).toISOString() })
        .where("id", "=", asset.id).execute();
      await library.mapFileToEpisodes(asset.id, episodes);
      return asset.id;
    };
    const replaced = await missing("Fixture - S01E01 - 1080p.mkv", 3 * 86_400_000, [episode]);
    const recent = await missing("Fixture - S01E01 - remount.mkv", 3_600_000, [episode]);
    // an episode without a verified donor file keeps its (missing) file: nothing proves a successor
    const lonely = await missing("Fixture - S01E02.mkv", 3 * 86_400_000, [other]);
    const links = async () => (await db.selectFrom("episode_file_mappings").select(["episode_identity_id", "file_asset_id"])
      .execute()).map((row) => `${row.episode_identity_id === episode ? "e1" : "e2"}:${row.file_asset_id}`).sort();
    const before = await links();
    const run = (mode: "preview" | "apply") => verifySonarrFileEvidence(db, snapshot, {
      mode, stat: async (file) => (file === active ? stat : null), rootExists: async (dir) => dir === "/Series",
    });

    const preview = await run("preview");
    expect(preview.sonarrIdentity).toMatchObject({ retained: 1 });
    expect(preview.changes.staleLinksRemoved).toBeUndefined();
    expect(await links()).toEqual(before);

    const applied = await run("apply");
    expect(applied.changes.staleLinksRemoved).toBe(1);
    expect(await links()).toEqual([`e1:${verified.id}`, `e1:${recent}`, `e2:${lonely}`].sort());
    expect((await db.selectFrom("file_assets").select("id").execute()).map((row) => row.id))
      .toEqual(expect.arrayContaining([replaced, recent, lonely, verified.id]));
    expect((await run("apply")).changes.staleLinksRemoved).toBeUndefined();
  } finally {
    await ctx.cleanup();
  }
});
