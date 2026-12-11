import { afterAll, beforeAll, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, IdentityRepository, SeriesRepository } from "@mediarr/domain";
import type { DonorFile, DonorFileSnapshot } from "@mediarr/migration";
import { planSonarrLinks, applySonarrLinks } from "./sonarrReviewedLinks.js";

let ctx: TestDbContext;
let owner: string;
let existingEpisode: string;
const root = "/Series";
const video = {
  sizeBytes: 18,
  mtime: "2026-11-01T09:00:00.000Z",
  deviceId: "1",
  inode: "2",
  linkCount: 1,
};
const file = (episode: number, path: string): DonorFile => ({
  domain: "episode",
  provider: "tvdb",
  externalId: "1100",
  itemTitle: "Reviewed Sonarr series",
  donorPath: root + "/" + path,
  sizeBytes: video.sizeBytes,
  season: 1,
  episodes: [episode],
  dateAdded: null,
  quality: "WEBDL-1080p",
  resolution: 1080,
  languages: [],
  mediaInfo: null,
  sonarrEpisodeLinks: [
    {
      season: 1,
      episode,
      tvdbId: 9000 + episode,
      title: "Episode " + episode,
      airDate: "2026-11-01",
      monitored: false,
    },
  ],
});
const snapshot = (...files: DonorFile[]): DonorFileSnapshot => ({
  source: { app: "sonarr", location: "http://sonarr.test", version: "4" },
  files,
  items: [],
  rootFolders: [root],
});

beforeAll(async () => {
  ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  const series = new SeriesRepository(db);
  owner = await series.create({ title: "Reviewed Sonarr series" });
  await new IdentityRepository(db).setExternalAlias(owner, {
    provider: "tvdb",
    namespace: "series",
    value: "1100",
  });
  await series.addSeason(owner, 1);
  existingEpisode = await series.addEpisode(owner, { seasonNumber: 1, episodeNumber: 1 });
  await db
    .insertInto("root_folders")
    .values({
      id: "series-root",
      path: root,
      domain: "series",
      label: "Series",
      created_at: video.mtime,
    })
    .execute();
});

afterAll(async () => ctx?.cleanup());

it("resolves a different episode number only using unique title and air-date evidence", async () => {
  const db = ctx.handle.db;
  const series = new SeriesRepository(db);
  await series.addEpisode(owner, {
    seasonNumber: 1,
    episodeNumber: 6,
    title: "Different episode",
    airDate: "2026-11-07",
  });
  const intended = await series.addEpisode(owner, {
    seasonNumber: 1,
    episodeNumber: 7,
    title: "The title & the subtitle (1)",
    airDate: "2026-11-01",
  });
  const shifted = file(6, "shifted.mkv");
  shifted.sonarrEpisodeLinks![0]!.title = "The Title and the Subtitle (1)";
  const result = await planSonarrLinks(db, snapshot(shifted), async () => video);
  expect(result.files[0]?.targets[0]).toMatchObject({
    identityId: intended,
    local: { season: 1, episode: 7 },
  });
  shifted.sonarrEpisodeLinks![0]!.airDate = "2026-11-02";
  expect((await planSonarrLinks(db, snapshot(shifted), async () => video)).held).toEqual([
    { path: shifted.donorPath, reason: "episode-identity-unverified" },
  ]);
});

it("plans existing links and missing catalog episodes without guessing orphan or unreadable files", async () => {
  const db = ctx.handle.db;
  const known = file(1, "known.mkv");
  const absent = file(2, "new-episode.mkv");
  const orphan = { ...file(3, "orphan.mkv"), sonarrEpisodeLinks: [] };
  const unavailable = file(4, "unavailable.mkv");
  const source = snapshot(known, absent, orphan, unavailable);
  const probe = async (path: string) => (path === unavailable.donorPath ? null : video);
  const plan = await planSonarrLinks(db, source, probe);
  expect(plan.files.map((f) => f.file.donorPath)).toEqual([known.donorPath, absent.donorPath]);
  expect(plan.held.map((f) => f.reason).sort()).toEqual([
    "donor-episode-unassigned",
    "file-unavailable",
  ]);
  expect(plan.files[0]?.targets[0]?.identityId).toBe(existingEpisode);
  expect(plan.files[1]?.targets[0]?.identityId).toBeNull();
  expect(await db.selectFrom("file_assets").select("id").execute()).toHaveLength(0);

  await expect(
    db.transaction().execute((trx) => applySonarrLinks(trx, plan, probe))
  ).resolves.toEqual({ assets: 2, links: 2, episodes: 1, assetsRefreshed: 0 });
  const stored = await db
    .selectFrom("episodes")
    .selectAll()
    .where("series_identity_id", "=", owner)
    .where("episode_number", "=", 2)
    .executeTakeFirstOrThrow();
  expect(stored).toMatchObject({ title: "Episode 2", monitored: 0 });
  expect(await new IdentityRepository(db).findByExternalAlias("tvdb", "episode", "9002")).toEqual([
    stored.identity_id,
  ]);
  expect((await planSonarrLinks(db, source, probe)).files).toHaveLength(0);
});

it("refreshes only an explicitly selected, already linked Sonarr file whose exact episode and replacement are proved", async () => {
  const db = ctx.handle.db;
  const episode = await new SeriesRepository(db).addEpisode(owner, {
    seasonNumber: 1, episodeNumber: 23, title: "An exact title", airDate: "2026-11-01",
  });
  const donor = file(23, "owned-replacement.mkv");
  donor.sonarrEpisodeLinks![0]!.title = "An exact title";
  const asset = await new FileAssetRepository(db).upsertByPath({
    path: donor.donorPath, ...video, sizeBytes: 12, inode: "3", mediaInfo: { old: true }, quickHash: "previous",
  });
  await new SeriesRepository(db).mapFileToEpisodes(asset.id, [episode]);
  const conflicting = file(24, "unselected.mkv");
  const source = snapshot(donor, conflicting);
  const probe = async () => ({ ...video, inode: "27" });
  const links = () => db.selectFrom("episode_file_mappings").selectAll().where("file_asset_id", "=", asset.id).execute();
  const before = await links();
  expect((await planSonarrLinks(db, source, probe)).files.map((item) => item.file.donorPath)).toEqual([conflicting.donorPath]);

  const review = () => planSonarrLinks(db, source, probe, [donor.donorPath]);
  const preview = await review();
  expect(preview.files).toEqual([]);
  expect(preview.held).toEqual([]);
  expect(preview.metadataRefreshes).toHaveLength(1);
  await expect(db.transaction().execute((trx) =>
    applySonarrLinks(trx, preview, async () => ({ ...video, inode: "28" }))
  )).rejects.toThrow("changed during Apply");
  await db.updateTable("file_assets").set({ quick_hash: "concurrent" }).where("id", "=", asset.id).execute();
  await expect(db.transaction().execute((trx) => applySonarrLinks(trx, preview, probe)))
    .rejects.toThrow("file record changed");
  await db.updateTable("file_assets").set({ quick_hash: "previous" }).where("id", "=", asset.id).execute();
  expect(await db.transaction().execute((trx) => applySonarrLinks(trx, preview, probe)))
    .toMatchObject({ assets: 0, links: 0, episodes: 0, assetsRefreshed: 1 });
  expect(await links()).toEqual(before);
  expect(await new FileAssetRepository(db).get(asset.id)).toMatchObject({
    size_bytes: 18, inode: "27", quick_hash: null, media_info: null,
  });
  expect((await review()).metadataRefreshes).toEqual([]);
});

it("holds a path with an unproved episode, device change, or competing native owner", async () => {
  const db = ctx.handle.db;
  const series = new SeriesRepository(db);
  const episode = await series.addEpisode(owner, {
    seasonNumber: 1, episodeNumber: 25, title: "Episode title on disk", airDate: "2026-11-01",
  });
  const donor = file(25, "held-replacement.mkv");
  const asset = await new FileAssetRepository(db).upsertByPath({
    ...video, path: donor.donorPath, sizeBytes: 12, inode: "35",
  });
  await series.mapFileToEpisodes(asset.id, [episode]);
  const selected = [donor.donorPath];
  const probe = async () => ({ ...video, inode: "36" });
  expect(await planSonarrLinks(db, snapshot(donor), probe, selected)).toMatchObject({
    metadataRefreshes: [], held: [{ reason: "metadata-existing-owner-unverified" }],
  });
  donor.sonarrEpisodeLinks![0]!.title = "Episode title on disk";
  expect(await planSonarrLinks(db, snapshot(donor), async () => ({ ...await probe(), deviceId: "42" }), selected)).toMatchObject({
    metadataRefreshes: [], held: [{ reason: "metadata-file-evidence-unverified" }],
  });
  expect(await planSonarrLinks(db, snapshot(donor, { ...donor, donorPath: "/Series/other.mkv" }), probe, selected)).toMatchObject({
    metadataRefreshes: [], held: [{ reason: "episode-identity-unverified" }],
  });
});
