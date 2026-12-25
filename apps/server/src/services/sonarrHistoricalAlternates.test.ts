import { createSqliteTestDb } from "@mediarr/database/testing";
import { FileAssetRepository, IdentityRepository, SeriesRepository } from "@mediarr/domain";
import type { ArrConnection, DonorFile, DonorFileSnapshot, StatResult } from "@mediarr/migration";
import type { HttpRequester } from "@mediarr/networking";
import { expect, it, vi } from "vitest";
import { verifySonarrFileEvidence } from "./sonarrFileEvidence.js";
import { readSonarrHistoricalImports } from "./sonarrHistoricalAlternates.js";

it("counts only exact already-linked historical Sonarr variants without changing file ownership", async () => {
  const ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  try {
    const native = { sonarrEpisodeId: 100, tvdbId: 200, season: 1, episode: 1,
      title: "The exact episode", airDate: "2024-01-02", monitored: true };
    const active = "/Series/Fixture/current.mkv";
    const alternatePath = (title: string, kind: string) => `/Series/Fixture/Fixture - S01E01 - ${title} - ${kind}.mkv`;
    const old = alternatePath(native.title, "old"), renamed = alternatePath(native.title, "renamed");
    const ambiguous = alternatePath(native.title, "ambiguous"), conflicting = alternatePath("Different episode", "old");
    const candidates = [active, old, renamed, ambiguous, conflicting];
    const mtime = "2024-01-02T02:00:00.000Z";
    const files = new Map<string, StatResult>(candidates.map((file, i) => [file,
      { sizeBytes: 50 + i, deviceId: "42", inode: String(100 + i), mtime, linkCount: 1 }]));
    const source: ArrConnection = { app: "sonarr", url: "http://fixture.invalid/base", apiKey: "fixture-key" };
    const snapshot: DonorFileSnapshot = {
      source: { app: "sonarr", location: source.url, version: "fixture" },
      items: [{ provider: "tvdb", externalId: "400", title: "Fixture", hasFile: true }],
      rootFolders: ["/Series"],
      files: candidates.map((donorPath, index): DonorFile => ({
        domain: "episode", provider: "tvdb", externalId: "400", itemTitle: "Fixture", season: 1,
        episodes: index === 0 ? [1] : [], sonarrSeriesId: 10, sonarrFileId: index + 1,
        sonarrEpisodeLinks: index === 0 ? [native] : [], donorPath, sizeBytes: 50 + index,
        dateAdded: null, quality: null, resolution: null, languages: [], mediaInfo: null,
      })),
    };
    const importEvent = (importedPath: string, episodeId = 100) => ({ eventType: "downloadFolderImported", seriesId: 10,
      episodeId, date: "2024-01-04T01:00:00Z", data: { importedPath } });
    const response = [importEvent(old), { ...importEvent(renamed), eventType: "episodeFileRenamed" },
      importEvent(ambiguous), importEvent(ambiguous, 101), importEvent(conflicting)];
    const request = vi.fn<HttpRequester["request"]>(async (url) => ({ statusCode: 200, headers: {}, body: Buffer.alloc(0),
      url: String(url), text: () => "", json: () => response }));
    const history = await readSonarrHistoricalImports({ request }, source, snapshot);
    expect(request).toHaveBeenCalledWith(`${source.url}/api/v3/history/series?seriesId=10`, expect.objectContaining({
      headers: { "x-api-key": "fixture-key", accept: "application/json" },
    }));
    expect([...history.keys()]).toEqual([old, conflicting]);

    const library = new SeriesRepository(db);
    const owner = await library.create({ title: "Fixture" });
    await new IdentityRepository(db).setExternalAlias(owner, { provider: "tvdb", namespace: "series", value: "400" });
    await library.addSeason(owner, 1);
    const episode = await library.addEpisode(owner, { seasonNumber: 1, episodeNumber: 1, title: native.title,
      airDate: native.airDate });
    await db.insertInto("root_folders").values({ id: "series-root", domain: "series", label: "Series",
      path: "/Series", created_at: mtime }).execute();
    const assets = new FileAssetRepository(db);
    for (const [file, stat] of files) {
      const asset = await assets.upsertByPath({ path: file, ...stat });
      await library.mapFileToEpisodes(asset.id, [episode]);
    }
    const beforeAssets = await db.selectFrom("file_assets").selectAll().orderBy("id").execute();
    const beforeLinks = await db.selectFrom("episode_file_mappings").selectAll().orderBy("file_asset_id").execute();
    const inspect = (historicalImports = history, stat = async (file: string) => files.get(file) ?? null,
      mode: "preview" | "apply" = "apply") => verifySonarrFileEvidence(db, snapshot, {
      mode, historicalImports, stat, rootExists: async dir => dir === "/Series",
    });
    expect(await inspect()).toMatchObject({
      sonarrIdentity: { retained: 2, linked: 0, held: 3 }, sonarrHistoricalAlternates: 1,
      sonarrHeldReasons: { "donor-episode-unassigned": 3 },
      changes: { assetsCreated: 0, assetsUpdated: 0, linksCreated: 0, representationsFilled: 0, markedMissing: 0 },
    });
    request.mockRejectedValueOnce(new Error("unavailable"));
    expect(await inspect(await readSonarrHistoricalImports({ request }, source, snapshot))).toMatchObject({
      sonarrIdentity: { retained: 1, held: 4 }, sonarrHistoricalAlternates: 0,
    });
    let activeProbes = 0;
    expect(await inspect(history, async file => {
      const evidence = files.get(file) ?? null;
      if (evidence && file === active && ++activeProbes === 2) return { ...evidence, inode: "replacement" };
      return evidence;
    })).toMatchObject({ sonarrIdentity: { retained: 1, held: 4 }, sonarrHistoricalAlternates: 0 });
    files.set(active, { ...files.get(active)!, inode: "replacement" });
    expect(await inspect(history, undefined, "preview"))
      .toMatchObject({ sonarrIdentity: { retained: 0, held: 5 }, sonarrHistoricalAlternates: 0 });
    expect(await db.selectFrom("file_assets").selectAll().orderBy("id").execute()).toEqual(beforeAssets);
    expect(await db.selectFrom("episode_file_mappings").selectAll().orderBy("file_asset_id").execute()).toEqual(beforeLinks);
    // Applying brings the replaced file's record up to date first, so its old variant counts again.
    expect(await inspect()).toMatchObject({
      sonarrIdentity: { retained: 2, held: 3 }, sonarrHistoricalAlternates: 1, changes: { assetsUpdated: 1, linksCreated: 0 },
    });
    expect(await db.selectFrom("file_assets").select("inode").where("path", "=", active).executeTakeFirst())
      .toEqual({ inode: "replacement" });
    expect(await db.selectFrom("episode_file_mappings").selectAll().orderBy("file_asset_id").execute()).toEqual(beforeLinks);
  } finally { await ctx.cleanup(); }
});
