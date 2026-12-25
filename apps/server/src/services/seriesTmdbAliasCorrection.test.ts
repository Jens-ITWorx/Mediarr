import { createSqliteTestDb } from "@mediarr/database/testing";
import { IdentityRepository, SeriesRepository } from "@mediarr/domain";
import { JobEngine } from "@mediarr/jobs";
import { expect, it, vi } from "vitest";
import { applySeriesTmdbAliasCorrection, previewSeriesTmdbAliasCorrection } from "./seriesTmdbAliasCorrection.js";

it("holds linked episodes and corrects only an unlinked exact weak alias and stops searching episodes only the wrong entry had", async () => {
  const context = await createSqliteTestDb();
  try {
    const db = context.handle.db;
    const repository = new SeriesRepository(db);
    const seriesId = await repository.create({ title: "Review series" });
    await repository.addSeason(seriesId, 1, true);
    await repository.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 1, title: "Keep this row", monitored: true });
    // The replacement entry has one episode in season 1, so this linked episode is not covered.
    const episodeId = await repository.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 2, title: "Keep this link", monitored: true });
    const identities = new IdentityRepository(db);
    await identities.setExternalAlias(seriesId, { provider: "tmdb", namespace: "series", value: "101", confidence: 0.8 });
    await identities.setExternalAlias(seriesId, { provider: "tvdb", namespace: "series", value: "202" });
    const now = new Date().toISOString();
    await db.insertInto("file_assets").values({
      id: "file", path: "/fixture/episode.mkv", size_bytes: 1, discovered_at: now,
      created_at: now, updated_at: now, verified_at: now, mtime: null, media_info: null, missing_since: null,
      device_id: null, inode: null, link_count: null, quick_hash: null, import_quality: null,
      import_revision: null, post_processing_until: null,
    }).execute();
    await db.insertInto("episode_file_mappings").values({ episode_identity_id: episodeId, file_asset_id: "file" }).execute();
    const jobId = await new JobEngine(db).enqueue("series.sync-episodes", { seriesId, tmdbId: "101" });
    const provider = { seriesStructureByTvdb: vi.fn(async () => ({
      tmdbId: "303", title: "Review series", year: null, status: null, type: null, inProduction: false,
      seasons: [{ seasonNumber: 1, name: null, episodeCount: 1, airDate: null }],
    })) };
    const episodes = await db.selectFrom("episodes").selectAll().execute();
    const fileLinks = await db.selectFrom("episode_file_mappings").selectAll().execute();
    const jobs = await db.selectFrom("jobs").selectAll().execute();
    const authorize = vi.fn(async () => {});
    const actor = "fixture-admin";

    const review = await previewSeriesTmdbAliasCorrection(db, seriesId, actor, provider);
    expect(review).toMatchObject({
      currentTmdbId: "101", proposedTmdbId: "303", tvdbId: "202", fileLinkCount: 1, linkedOutsideProviderCount: 1,
      queuedJobCount: 1, canApply: false, blockedReason: "file-linked-episode-review-required",
    });
    expect(review.seasonDifferences).toEqual([{ season: 1, local: 2, provider: 1, localBeyondProviderCount: 1 }]);
    await expect(applySeriesTmdbAliasCorrection(db, seriesId, "other-admin", review.evidenceRevision, provider, authorize)).rejects.toThrow(/review/i);
    await expect(applySeriesTmdbAliasCorrection(db, seriesId, actor, review.evidenceRevision, provider, async () => {
      throw new Error("fixture denied");
    })).rejects.toThrow("fixture denied");
    expect(await identities.findByExternalAlias("tmdb", "series", "101")).toEqual([seriesId]);

    const other = await repository.create({ title: "Other owner" });
    await identities.setExternalAlias(other, { provider: "tmdb", namespace: "series", value: "303" });
    await expect(applySeriesTmdbAliasCorrection(db, seriesId, actor, review.evidenceRevision, provider, authorize)).rejects.toThrow(/ownership/);
    await db.deleteFrom("external_aliases").where("identity_id", "=", other).execute();
    await db.updateTable("jobs").set({ status: "running" }).where("id", "=", jobId).execute();
    await expect(applySeriesTmdbAliasCorrection(db, seriesId, actor, review.evidenceRevision, provider, authorize)).rejects.toThrow(/running/);
    await db.updateTable("jobs").set({ status: "queued" }).where("id", "=", jobId).execute();

    await expect(applySeriesTmdbAliasCorrection(db, seriesId, actor, review.evidenceRevision, provider, authorize)).rejects.toThrow(/file-linked/);
    expect(await identities.findByExternalAlias("tmdb", "series", "101")).toEqual([seriesId]);
    expect(await db.selectFrom("episode_file_mappings").selectAll().execute()).toEqual(fileLinks);
    expect(await db.selectFrom("events").select("type").where("resource_ref", "=", `series:${seriesId}`).execute()).toEqual([]);

    await db.deleteFrom("episode_file_mappings").where("episode_identity_id", "=", episodeId).execute();
    await db.insertInto("episode_representations").values({
      id: "episode-representation", episode_identity_id: episodeId, slot_key: "default",
      quality_profile_id: null, root_folder_id: null, monitored: 1, status: "filled", created_at: now, updated_at: now,
    }).execute();
    await db.insertInto("episode_representation_files").values({
      representation_id: "episode-representation", file_asset_id: "file",
    }).execute();
    const represented = await previewSeriesTmdbAliasCorrection(db, seriesId, actor, provider);
    expect(represented).toMatchObject({ canApply: false, fileLinkCount: 1 });
    await expect(applySeriesTmdbAliasCorrection(db, seriesId, actor, represented.evidenceRevision, provider, authorize)).rejects.toThrow(/file-linked/);
    await db.deleteFrom("episode_representation_files").where("representation_id", "=", "episode-representation").execute();
    await expect(applySeriesTmdbAliasCorrection(db, seriesId, actor, review.evidenceRevision, provider, authorize)).rejects.toThrow(/review/i);
    const unlinked = await previewSeriesTmdbAliasCorrection(db, seriesId, actor, provider);
    expect(unlinked).toMatchObject({ canApply: true, blockedReason: null, fileLinkCount: 0 });
    await expect(applySeriesTmdbAliasCorrection(db, seriesId, actor, unlinked.evidenceRevision, provider, authorize)).resolves.toEqual(unlinked);
    expect(await identities.findByExternalAlias("tmdb", "series", "303")).toEqual([seriesId]);
    expect(await identities.findByExternalAlias("tmdb", "series", "101")).toEqual([]);
    // Episode 2 has no file, no TheTVDB id and is not in the replacement entry.
    expect(unlinked.strayEpisodeCount).toBe(1);
    expect(await db.selectFrom("episodes").selectAll().execute()).toEqual(episodes.map((row) =>
      row.identity_id === episodeId ? { ...row, monitored: 0, updated_at: expect.any(String) } : row));
    expect(await db.selectFrom("jobs").selectAll().execute()).toEqual(jobs);
    expect(await db.selectFrom("events").select("type").where("resource_ref", "=", `series:${seriesId}`).execute()).toEqual([{ type: "series.tmdb-alias.corrected" }]);
    await expect(applySeriesTmdbAliasCorrection(db, seriesId, actor, review.evidenceRevision, provider, authorize)).rejects.toThrow(/weak/);
  } finally {
    await context.cleanup();
  }
});

it("corrects a weak alias when every file-linked episode is covered by the replacement entry", async () => {
  const context = await createSqliteTestDb();
  try {
    const db = context.handle.db;
    const repository = new SeriesRepository(db);
    const seriesId = await repository.create({ title: "Covered series" });
    await repository.addSeason(seriesId, 1, true);
    const linked = await repository.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 1, title: "Linked", monitored: true });
    const beyond = await repository.addEpisode(seriesId, { seasonNumber: 1, episodeNumber: 2, title: "Unlinked beyond", monitored: true });
    const identities = new IdentityRepository(db);
    await identities.setExternalAlias(beyond, { provider: "tvdb", namespace: "episode", value: "2020" });
    await identities.setExternalAlias(seriesId, { provider: "tmdb", namespace: "series", value: "101", confidence: 0.8 });
    await identities.setExternalAlias(seriesId, { provider: "tvdb", namespace: "series", value: "202" });
    const now = new Date().toISOString();
    await db.insertInto("file_assets").values({
      id: "file", path: "/fixture/episode.mkv", size_bytes: 1, discovered_at: now,
      created_at: now, updated_at: now, verified_at: now, mtime: null, media_info: null, missing_since: null,
      device_id: null, inode: null, link_count: null, quick_hash: null, import_quality: null,
      import_revision: null, post_processing_until: null,
    }).execute();
    await db.insertInto("episode_file_mappings").values({ episode_identity_id: linked, file_asset_id: "file" }).execute();
    const provider = { seriesStructureByTvdb: vi.fn(async () => ({
      tmdbId: "303", title: "Covered series", year: null, status: null, type: null, inProduction: false,
      seasons: [{ seasonNumber: 1, name: null, episodeCount: 1, airDate: null }],
    })) };
    const review = await previewSeriesTmdbAliasCorrection(db, seriesId, "admin", provider);
    // The source app knows episode 2 by its TheTVDB id, so it stays monitored.
    expect(review).toMatchObject({
      fileLinkCount: 1, linkedOutsideProviderCount: 0, strayEpisodeCount: 0, canApply: true, blockedReason: null,
    });
    await expect(applySeriesTmdbAliasCorrection(db, seriesId, "admin", review.evidenceRevision, provider, async () => {}))
      .resolves.toEqual(review);
    expect(await identities.findByExternalAlias("tmdb", "series", "303")).toEqual([seriesId]);
    expect(await db.selectFrom("episode_file_mappings").selectAll().execute())
      .toEqual([{ episode_identity_id: linked, file_asset_id: "file" }]);
    expect(await db.selectFrom("episodes").select("monitored").execute()).toEqual([{ monitored: 1 }, { monitored: 1 }]);
  } finally {
    await context.cleanup();
  }
});
