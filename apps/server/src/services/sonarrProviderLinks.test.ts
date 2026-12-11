import { afterEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, IdentityRepository, SeriesRepository } from "@mediarr/domain";
import type { TmdbEpisodeIdentity } from "@mediarr/metadata";
import type { DonorFile, DonorFileSnapshot, StatResult } from "@mediarr/migration";
import {
  applySonarrProviderRebinds,
  planSonarrProviderLinks,
  resolveSonarrProviderSelection,
  type SonarrProviderRefusal,
  type SonarrProviderSelection,
} from "./sonarrProviderLinks.js";

/** A refused review holds its files with the reason and leaves no correction to apply. */
async function expectHeld(
  prepared: Promise<Awaited<ReturnType<typeof planSonarrProviderLinks>>>,
  detail?: string
) {
  const { plan, reviewed } = await prepared;
  expect(plan.held.length).toBeGreaterThan(0);
  expect(plan.held.every((row) => row.reason === "provider-review-refused")).toBe(true);
  expect(reviewed.filter((row) => row.previousEpisodeId !== undefined)).toEqual([]);
  if (detail) expect(plan.held.map((row) => row.detail).join(" ")).toContain(detail);
  return plan.held;
}

const root = "/Series-Provider-Rebind";
const firstPath = root + "/A.mkv";
const secondPath = root + "/B.mkv";
const thirdPath = root + "/Unselected.mkv";
const mtime = "2026-11-01T08:00:00.000Z";
const physical = (inode: string): StatResult => ({
  sizeBytes: 320,
  mtime,
  deviceId: "17",
  inode,
  linkCount: 1,
});
const firstEvidence = physical("801");
const secondEvidence = physical("802");
const catalogue = [
  { number: 1, title: "Unexpected Arrival", airDate: "2026-10-01", tmdb: "630001", tvdb: 530001 },
  { number: 2, title: "A Difficult Return", airDate: "2026-10-02", tmdb: "630002", tvdb: 530002 },
  { number: 3, title: "A Separate Story", airDate: "2026-10-03", tmdb: "630003", tvdb: 530003 },
] as const;

function donorFile(
  filePath: string,
  fileId: number,
  nativeCoordinate: number,
  identity: (typeof catalogue)[number]
): DonorFile {
  return {
    domain: "episode",
    provider: "tvdb",
    externalId: "530000",
    itemTitle: "Rebind fixture",
    donorPath: filePath,
    sonarrFileId: fileId,
    sizeBytes: firstEvidence.sizeBytes,
    season: 1,
    episodes: [nativeCoordinate],
    dateAdded: null,
    quality: "WEBDL-1080p",
    resolution: 1080,
    languages: [],
    mediaInfo: null,
    sonarrEpisodeLinks: [
      {
        season: 1,
        episode: nativeCoordinate,
        tvdbId: identity.tvdb,
        title: identity.title.toUpperCase() + "!",
        airDate: identity.airDate,
        monitored: true,
      },
    ],
  };
}

let context: TestDbContext | undefined;
afterEach(async () => {
  await context?.cleanup();
  context = undefined;
});

async function fixture(pathA = firstPath) {
  context = await createSqliteTestDb();
  const db = context.handle.db;
  const series = new SeriesRepository(db);
  const aliases = new IdentityRepository(db);
  const inventory = new FileAssetRepository(db);
  const seriesId = await series.create({ title: "Rebind fixture" });
  await aliases.setExternalAlias(seriesId, {
    provider: "tvdb",
    namespace: "series",
    value: "530000",
  });
  await aliases.setExternalAlias(seriesId, {
    provider: "tmdb",
    namespace: "series",
    value: "630000",
  });
  await series.addSeason(seriesId, 1);
  const episodes = [];
  for (const row of catalogue) {
    const identityId = await series.addEpisode(seriesId, {
      seasonNumber: 1,
      episodeNumber: row.number,
      title: row.title,
      airDate: row.airDate,
    });
    episodes.push(identityId);
    await aliases.setExternalAlias(identityId, {
      provider: "tmdb",
      namespace: "episode",
      value: row.tmdb,
    });
  }
  const [episodeA, episodeB, episodeC] = episodes as [string, string, string];
  await db
    .insertInto("root_folders")
    .values({
      id: "provider-rebind-root",
      path: root,
      domain: "series",
      label: "Fixture",
      created_at: mtime,
    })
    .execute();
  const a = await inventory.upsertByPath({ path: pathA, ...firstEvidence, quickHash: "before-A" });
  const b = await inventory.upsertByPath({
    path: secondPath,
    ...secondEvidence,
    quickHash: "before-B",
  });
  const c = await inventory.upsertByPath({
    path: thirdPath,
    ...physical("803"),
    quickHash: "before-C",
  });
  await series.mapFileToEpisodes(a.id, [episodeA]);
  await series.mapFileToEpisodes(b.id, [episodeB]);
  await series.mapFileToEpisodes(c.id, [episodeC]);
  const source: DonorFileSnapshot = {
    source: { app: "sonarr", location: "http://sonarr.fixture", version: "4" },
    files: [donorFile(pathA, 4101, 1, catalogue[1]), donorFile(secondPath, 4102, 2, catalogue[0])],
    items: [],
    rootFolders: [root],
  };
  const disk = new Map([
    [pathA, firstEvidence],
    [secondPath, secondEvidence],
  ]);
  const probe = async (filePath: string) => disk.get(filePath) ?? null;
  const lookup = async (tvdb: string): Promise<TmdbEpisodeIdentity> => {
    const row = catalogue.find((candidate) => String(candidate.tvdb) === tvdb);
    if (!row) throw new Error("Unexpected fixture lookup");
    return { tmdbEpisodeId: row.tmdb, tmdbSeriesId: "630000", season: 1, episode: row.number };
  };
  const selection: SonarrProviderSelection[] = [
    { path: pathA, disposition: "rebind" },
    { path: secondPath, disposition: "rebind" },
  ];
  async function prepare(selected = selection) {
    const refused: SonarrProviderRefusal[] = [];
    return planSonarrProviderLinks(
      db,
      await resolveSonarrProviderSelection(source, selected, lookup, refused),
      probe,
      refused
    );
  }
  const links = () =>
    db
      .selectFrom("episode_file_mappings")
      .selectAll()
      .orderBy("file_asset_id")
      .orderBy("episode_identity_id")
      .execute();
  const assets = () => db.selectFrom("file_assets").selectAll().orderBy("id").execute();
  const currentOwner = (fileId: string, episodeId: string) => ({
    file_asset_id: fileId,
    episode_identity_id: episodeId,
  });
  return {
    db,
    series,
    source,
    disk,
    prepare,
    selection,
    links,
    assets,
    currentOwner,
    a,
    b,
    c,
    episodeA,
    episodeB,
    episodeC,
  };
}

describe("verified Sonarr owner rebind", () => {
  it("swaps a complete closed cycle and preserves the exact asset rows and unrelated links", async () => {
    const f = await fixture();
    const originalAssets = await f.assets();
    const originalLinks = await f.links();
    const prepared = await f.prepare();
    expect(prepared.plan.files).toEqual([]);
    expect(prepared.plan.held).toEqual([]);
    expect(prepared.reviewed).toMatchObject([
      { path: firstPath, disposition: "rebind", assetId: f.a.id, episodeIds: [f.episodeB] },
      { path: secondPath, disposition: "rebind", assetId: f.b.id, episodeIds: [f.episodeA] },
    ]);
    expect(await f.links()).toEqual(originalLinks);

    await f.db.transaction().execute((trx) => applySonarrProviderRebinds(trx, prepared.reviewed));

    expect(await f.assets()).toEqual(originalAssets);
    expect(await f.links()).toHaveLength(3);
    expect(await f.links()).toEqual(
      expect.arrayContaining([
        f.currentOwner(f.a.id, f.episodeB),
        f.currentOwner(f.b.id, f.episodeA),
        f.currentOwner(f.c.id, f.episodeC),
      ])
    );
  });

  it("accepts independently verified coverage by an already correct file in the same selection", async () => {
    const f = await fixture();
    await f.db
      .updateTable("episode_file_mappings")
      .set({ episode_identity_id: f.episodeA })
      .where("file_asset_id", "=", f.b.id)
      .execute();
    const before = await f.assets();
    const reviewed = await f.prepare([
      { path: firstPath, disposition: "rebind" },
      { path: secondPath, disposition: "retain" },
    ]);
    await f.db.transaction().execute((trx) => applySonarrProviderRebinds(trx, reviewed.reviewed));
    expect(await f.assets()).toEqual(before);
    expect(await f.links()).toHaveLength(3);
    expect(await f.links()).toEqual(
      expect.arrayContaining([
        f.currentOwner(f.a.id, f.episodeB),
        f.currentOwner(f.b.id, f.episodeA),
        f.currentOwner(f.c.id, f.episodeC),
      ])
    );
  });

  it("refuses an incomplete selection even if the new target episode is unoccupied", async () => {
    const f = await fixture();
    await f.db.deleteFrom("episode_file_mappings").where("file_asset_id", "=", f.b.id).execute();
    const before = await f.links();
    await expectHeld(f.prepare(f.selection.slice(0, 1)), "every episode that would lose");
    expect(await f.links()).toEqual(before);
  });

  it("refuses a complete cycle if an active file outside the selection already owns a target", async () => {
    const f = await fixture();
    await f.series.mapFileToEpisodes(f.c.id, [f.episodeB]);
    const before = await f.links();
    await expectHeld(f.prepare());
    expect(await f.links()).toEqual(before);
  });

  it("rejects a registered, otherwise valid file in a sibling whose name shares the root prefix", async () => {
    const f = await fixture(root + "-Elsewhere/A.mkv");
    await expectHeld(f.prepare(), "outside the canonical series roots");
  });

  it("refuses to move a direct link when the same source has a representation owner", async () => {
    const f = await fixture();
    const representationId = "fixture-episode-representation";
    await f.db
      .insertInto("episode_representations")
      .values({
        id: representationId,
        episode_identity_id: f.episodeA,
        slot_key: "fixture",
        quality_profile_id: null,
        root_folder_id: null,
        monitored: 1,
        status: "filled",
        created_at: mtime,
        updated_at: mtime,
      })
      .execute();
    await f.db
      .insertInto("episode_representation_files")
      .values({
        representation_id: representationId,
        file_asset_id: f.a.id,
      })
      .execute();
    const original = await f.links();
    await expectHeld(f.prepare());
    expect(await f.links()).toEqual(original);
    expect(await f.db.selectFrom("episode_representation_files").selectAll().execute()).toEqual([
      { representation_id: representationId, file_asset_id: f.a.id },
    ]);
  });

  it("requires matching title/date and an unchanged stored physical identity", async () => {
    const f = await fixture();
    const native = f.source.files[0]!.sonarrEpisodeLinks![0]!;
    const initialDate = native.airDate;
    native.airDate = "2026-10-03";
    await expectHeld(f.prepare());
    native.airDate = initialDate;
    f.disk.set(firstPath, { ...firstEvidence, inode: "999" });
    await expectHeld(f.prepare());
  });

  it("refuses a changed old owner during Apply and rolls back the earlier side of the swap", async () => {
    const f = await fixture();
    const prepared = await f.prepare();
    await f.db
      .updateTable("episode_file_mappings")
      .set({ episode_identity_id: f.episodeC })
      .where("file_asset_id", "=", f.b.id)
      .execute();
    const beforeApplyLinks = await f.links();
    const beforeApplyAssets = await f.assets();
    await expect(
      f.db.transaction().execute((trx) => applySonarrProviderRebinds(trx, prepared.reviewed))
    ).rejects.toThrow();
    expect(await f.links()).toEqual(beforeApplyLinks);
    expect(await f.assets()).toEqual(beforeApplyAssets);
  });

  it("holds an unverifiable file and still reviews the verified cycle in the same batch", async () => {
    const f = await fixture();
    const prepared = await f.prepare([
      ...f.selection,
      { path: thirdPath, disposition: "rebind" },
    ]);
    expect(prepared.plan.held).toEqual([{
      path: thirdPath,
      reason: "provider-review-refused",
      detail: "A selected file has no unique native Sonarr episode evidence.",
    }]);
    expect(prepared.reviewed.map((row) => row.path)).toEqual([firstPath, secondPath]);
  });

  it("unravels a correction chain whose vacated episode is no longer covered", async () => {
    const f = await fixture();
    // B's file cannot be verified any more, so A may not take B's episode while B still holds it.
    f.disk.set(secondPath, { ...secondEvidence, sizeBytes: 999 });
    const held = await expectHeld(f.prepare());
    expect(held.map((row) => row.path)).toEqual([firstPath, secondPath]);
  });
});
