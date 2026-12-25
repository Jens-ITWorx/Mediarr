import { createSqliteTestDb } from "@mediarr/database/testing";
import { IdentityRepository, SeriesRepository } from "@mediarr/domain";
import { MetadataNoMatchError } from "@mediarr/metadata";
import { expect, it, vi } from "vitest";
import { loadSeriesSyncStructure } from "./seriesSyncIdentity.js";

it("rejects a queued sync for a replaced TMDB alias before reading the provider", async () => {
  const context = await createSqliteTestDb();
  try {
    const db = context.handle.db;
    const seriesId = await new SeriesRepository(db).create({ title: "Rebound series" });
    const identities = new IdentityRepository(db);
    await identities.setExternalAlias(seriesId, {
      provider: "tmdb", namespace: "series", value: "101", confidence: 0.8,
    });
    await identities.setExternalAlias(seriesId, {
      provider: "tvdb", namespace: "series", value: "202",
    });
    await identities.setExternalAlias(seriesId, {
      provider: "tmdb", namespace: "series", value: "303",
    });
    const source = {
      readTmdb: vi.fn(async () => {
        throw new Error("stale job reached the wrong provider catalog");
      }),
      readByTvdb: vi.fn(),
      authorize: vi.fn(),
    };

    await expect(loadSeriesSyncStructure(db, seriesId, "101", source)).rejects.toMatchObject({
      reasons: ["series-provider-identity-changed"],
    });
    expect(source.readTmdb).not.toHaveBeenCalled();
    expect(source.readByTvdb).not.toHaveBeenCalled();
    expect(source.authorize).not.toHaveBeenCalled();
  } finally {
    await context.cleanup();
  }
});

const seasonTitles = ["Mika in the Middle", "Down Goes Santa", "The Danger Force Awakens", "Villains' Night", "Say My Name", "Quaran-Kini"];

/** A weak series match whose files carry `titles`, against an entry TheTVDB is not linked to. */
async function unlinkedSeries(titles: string[]) {
  const context = await createSqliteTestDb();
  const db = context.handle.db;
  const repository = new SeriesRepository(db);
  const seriesId = await repository.create({ title: "Danger Force" });
  const identities = new IdentityRepository(db);
  await identities.setExternalAlias(seriesId, { provider: "tmdb", namespace: "series", value: "101", confidence: 0.8 });
  await identities.setExternalAlias(seriesId, { provider: "tvdb", namespace: "series", value: "202" });
  await repository.addSeason(seriesId, 1, true);
  const now = new Date().toISOString();
  for (const [index, title] of titles.entries()) {
    const episode = await repository.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: index + 1, title: `Episode ${index + 1}`, monitored: true });
    await db.insertInto("file_assets").values({
      id: `file-${index}`, path: `/series/Danger Force/Season 01/Danger Force - S01E0${index + 1} - ${title} WEBDL-1080p.mkv`,
      size_bytes: 1, discovered_at: now, created_at: now, updated_at: now, verified_at: now, mtime: null, media_info: null,
      missing_since: null, device_id: null, inode: null, link_count: null, quick_hash: null, import_quality: null,
      import_revision: null, post_processing_until: null,
    }).execute();
    await repository.mapFileToEpisodes(`file-${index}`, [episode]);
  }
  const structure = {
    tmdbId: "101", title: "Danger Force", year: 2020, status: null, type: null, inProduction: false,
    seasons: [{ seasonNumber: 1, name: null, episodeCount: seasonTitles.length, airDate: null }],
  };
  const source = {
    readTmdb: vi.fn(async () => structure),
    readByTvdb: vi.fn(async () => { throw new MetadataNoMatchError("tmdb"); }),
    readSeason: vi.fn(async () => seasonTitles.map((title, index) => ({
      tmdbId: String(9000 + index), seasonNumber: 1, episodeNumber: index + 1, title, airDate: null, overview: null, runtime: null,
    }))),
    authorize: vi.fn(async () => {}),
  };
  const confidence = async () => (await db.selectFrom("external_aliases").select("confidence")
    .where("identity_id", "=", seriesId).where("provider", "=", "tmdb").executeTakeFirstOrThrow()).confidence;
  return { context, db, seriesId, source, structure, confidence };
}

it("accepts an entry TMDB does not link to TheTVDB when the files carry its episode titles", async () => {
  const f = await unlinkedSeries(["Mika in the Middle", "Down Goes Santa", "The Danger Force Awakens", "Villains Night", "Say My Name", "TBA"]);
  try {
    await expect(loadSeriesSyncStructure(f.db, f.seriesId, "101", f.source)).resolves.toEqual(f.structure);
    expect(await f.confidence()).toBe(0.95);
    expect(f.source.authorize).toHaveBeenCalledOnce();
  } finally { await f.context.cleanup(); }
});

it("keeps an unlinked entry under review when the files carry other titles or prove too little", async () => {
  for (const titles of [
    ["Mika in the Middle", "Down Goes Santa", "Another Show", "Something Else", "Unrelated", "TBA", "Nothing Alike"],
    ["Mika in the Middle", "Down Goes Santa", "Say My Name"],
  ]) {
    const f = await unlinkedSeries(titles);
    try {
      await expect(loadSeriesSyncStructure(f.db, f.seriesId, "101", f.source)).rejects.toBeInstanceOf(MetadataNoMatchError);
      expect(await f.confidence()).toBe(0.8);
      expect(f.source.authorize).not.toHaveBeenCalled();
    } finally { await f.context.cleanup(); }
  }
});
