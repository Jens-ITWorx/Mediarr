import { afterEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, IdentityRepository, SeriesRepository } from "@mediarr/domain";
import type { TmdbEpisodeIdentity } from "@mediarr/metadata";
import type { DonorFile, DonorFileSnapshot, StatResult } from "@mediarr/migration";
import {
  applySonarrProviderAliases,
  applySonarrProviderRebinds,
  looseEpisodeTitleKey,
  sonarrTitleVerifiedLookup,
  planSonarrProviderLinks,
  recordSonarrLinkDecisions,
  resolveSonarrProviderSelection,
  type SonarrProviderRefusal,
  type SonarrProviderSelection,
} from "./sonarrProviderLinks.js";
import { applySonarrLinks, planSonarrLinks } from "./sonarrReviewedLinks.js";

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

  it("requires a unique matching title and an unchanged stored physical identity", async () => {
    const f = await fixture();
    const native = f.source.files[0]!.sonarrEpisodeLinks![0]!;
    const initialTitle = native.title;
    native.title = "Something else entirely";
    await expectHeld(f.prepare());
    native.title = initialTitle;
    f.disk.set(firstPath, { ...firstEvidence, inode: "999" });
    await expectHeld(f.prepare());
  });

  it("corrects by unique title when TVDB and TMDB date the episode differently", async () => {
    const f = await fixture();
    f.source.files[0]!.sonarrEpisodeLinks![0]!.airDate = "2001-01-01";
    f.source.files[1]!.sonarrEpisodeLinks![0]!.airDate = "2001-01-08";
    const prepared = await f.prepare();
    expect(prepared.plan.held).toEqual([]);
    await f.db.transaction().execute((trx) => applySonarrProviderRebinds(trx, prepared.reviewed));
    expect(await f.links()).toEqual(expect.arrayContaining([
      f.currentOwner(f.a.id, f.episodeB),
      f.currentOwner(f.b.id, f.episodeA),
    ]));
  });

  it("releases a vacated episode whose title no donor file claims", async () => {
    const f = await fixture();
    // B is gone from the donor: nobody claims "Unexpected Arrival", so A may leave it.
    f.source.files.splice(1, 1);
    await f.db.deleteFrom("episode_file_mappings").where("file_asset_id", "=", f.b.id).execute();
    const prepared = await f.prepare([{ path: firstPath, disposition: "rebind" }]);
    expect(prepared.plan.held).toEqual([]);
    expect(prepared.reviewed[0]).toMatchObject({
      previousEpisodeIds: [f.episodeA], releasedEpisodeIds: [f.episodeA], episodeIds: [f.episodeB],
    });
    await f.db.transaction().execute((trx) => applySonarrProviderRebinds(trx, prepared.reviewed));
    expect(await f.links()).toEqual(expect.arrayContaining([f.currentOwner(f.a.id, f.episodeB)]));
    expect((await f.links()).some((row) => row.episode_identity_id === f.episodeA)).toBe(false);
  });

  it("merges a TVDB-only duplicate into its TMDB twin and moves its TVDB claim", async () => {
    const f = await fixture();
    f.source.files.splice(1, 1);
    await f.db.deleteFrom("episode_file_mappings").where("file_asset_id", "in", [f.a.id, f.b.id]).execute();
    const duplicate = await f.series.addEpisode((await f.db.selectFrom("series").select("identity_id")
      .executeTakeFirstOrThrow()).identity_id, {
      seasonNumber: 1, episodeNumber: 7, title: catalogue[1].title, airDate: "1990-01-01",
    });
    await new IdentityRepository(f.db).setExternalAlias(duplicate, {
      provider: "tvdb", namespace: "episode", value: String(catalogue[1].tvdb),
    });
    await f.series.mapFileToEpisodes(f.a.id, [duplicate]);
    await f.db.updateTable("episodes").set({ monitored: 1 }).where("identity_id", "=", duplicate).execute();
    await f.db.updateTable("episodes").set({ monitored: 0 }).where("identity_id", "=", f.episodeB).execute();
    const prepared = await f.prepare([{ path: firstPath, disposition: "rebind" }]);
    expect(prepared.plan.held).toEqual([]);
    expect(prepared.reviewed[0]).toMatchObject({
      episodeIds: [f.episodeB], previousEpisodeIds: [duplicate], duplicateEpisodeIds: [duplicate],
    });
    await f.db.transaction().execute(async (trx) => {
      await applySonarrProviderRebinds(trx, prepared.reviewed);
      await applySonarrProviderAliases(trx, prepared.reviewed);
    });
    expect(await f.links()).toEqual(expect.arrayContaining([f.currentOwner(f.a.id, f.episodeB)]));
    expect((await f.links()).some((row) => row.episode_identity_id === duplicate)).toBe(false);
    const monitoring = await f.db.selectFrom("episodes").select(["identity_id", "monitored"])
      .where("identity_id", "in", [duplicate, f.episodeB]).execute();
    expect(Object.fromEntries(monitoring.map((row) => [row.identity_id, row.monitored])))
      .toEqual({ [duplicate]: 0, [f.episodeB]: 1 });
    expect(await f.db.selectFrom("external_aliases").select("identity_id")
      .where("provider", "=", "tvdb").where("namespace", "=", "episode")
      .where("value", "=", String(catalogue[1].tvdb)).execute()).toEqual([{ identity_id: f.episodeB }]);
  });

  it("corrects a two-episode file onto both title-matched episodes", async () => {
    const f = await fixture();
    // A holds "Unexpected Arrival" + "A Separate Story" but carries "A Difficult Return" + "A Separate Story".
    f.source.files.splice(1, 1);
    await f.db.deleteFrom("episode_file_mappings").where("file_asset_id", "in", [f.b.id, f.c.id]).execute();
    await f.series.mapFileToEpisodes(f.a.id, [f.episodeC]);
    const file = f.source.files[0]!;
    file.episodes = [1, 2];
    file.sonarrEpisodeLinks!.push({ season: 1, episode: 2, tvdbId: catalogue[2].tvdb,
      title: catalogue[2].title, airDate: "1999-01-01", monitored: true });
    const prepared = await f.prepare([{ path: firstPath, disposition: "rebind" }]);
    expect(prepared.plan.held).toEqual([]);
    expect(prepared.reviewed[0]).toMatchObject({ previousEpisodeIds: [f.episodeA] });
    await f.db.transaction().execute((trx) => applySonarrProviderRebinds(trx, prepared.reviewed));
    expect(await f.links()).toEqual([f.currentOwner(f.a.id, f.episodeB), f.currentOwner(f.a.id, f.episodeC)]
      .sort((x, y) => x.episode_identity_id.localeCompare(y.episode_identity_id)));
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

/** C's file belongs to the donor too; its title is what the donor says it holds. */
function addThirdFile(f: Awaited<ReturnType<typeof fixture>>, title: string, tvdbId = 530009) {
  const file = donorFile(thirdPath, 4103, 3, catalogue[2]);
  file.sonarrEpisodeLinks![0] = { ...file.sonarrEpisodeLinks![0]!, title, tvdbId };
  f.source.files.push(file);
  f.disk.set(thirdPath, physical("803"));
}

describe("shifted series", () => {
  it("frees the first link of a chain when the vacated episode still has its own file", async () => {
    const f = await fixture();
    // B is right on episode 1, where A sits as well; A belongs on episode 2.
    await f.db.updateTable("episode_file_mappings").set({ episode_identity_id: f.episodeA })
      .where("file_asset_id", "=", f.b.id).execute();
    const prepared = await f.prepare([{ path: firstPath, disposition: "rebind" }]);
    expect(prepared.plan.held).toEqual([]);
    await f.db.transaction().execute((trx) => applySonarrProviderRebinds(trx, prepared.reviewed));
    expect(await f.links()).toEqual(expect.arrayContaining([
      f.currentOwner(f.a.id, f.episodeB), f.currentOwner(f.b.id, f.episodeA),
    ]));
  });

  it("does not count another wrong file as the vacated episode's own", async () => {
    const f = await fixture();
    await f.db.updateTable("episode_file_mappings").set({ episode_identity_id: f.episodeA })
      .where("file_asset_id", "=", f.c.id).execute();
    await f.db.deleteFrom("episode_file_mappings").where("file_asset_id", "=", f.b.id).execute();
    addThirdFile(f, "Something Else");
    await expectHeld(f.prepare([{ path: firstPath, disposition: "rebind" }]), "every episode that would lose");
  });

  it("releases a file whose content TMDB does not list from the episode another file proves to be", async () => {
    const f = await fixture();
    // A carries "A Separate Story", but C (a pilot film TMDB does not list) sits on that episode.
    f.source.files.splice(1, 1);
    f.source.files[0] = donorFile(firstPath, 4101, 1, catalogue[2]);
    await f.db.deleteFrom("episode_file_mappings").where("file_asset_id", "=", f.b.id).execute();
    addThirdFile(f, "The Pilot Film");
    await expectHeld(f.prepare([{ path: firstPath, disposition: "rebind" }]), "outside the correction");
    const before = await f.assets();
    const prepared = await f.prepare([
      { path: firstPath, disposition: "rebind" }, { path: thirdPath, disposition: "release" },
    ]);
    expect(prepared.plan.held).toEqual([]);
    expect(prepared.reviewed.find((row) => row.path === thirdPath)).toMatchObject({
      disposition: "release", episodeIds: [], previousEpisodeIds: [f.episodeC], keptEpisodeIds: [],
    });
    await f.db.transaction().execute((trx) => applySonarrProviderRebinds(trx, prepared.reviewed));
    expect(await f.links()).toEqual([f.currentOwner(f.a.id, f.episodeC)]);
    expect(await f.assets()).toEqual(before);
  });

  it("releases only the claimed episode and never without a file that proves to be it", async () => {
    const f = await fixture();
    f.source.files.splice(1, 1);
    await f.db.deleteFrom("episode_file_mappings").where("file_asset_id", "=", f.b.id).execute();
    f.source.files[0] = donorFile(firstPath, 4101, 1, catalogue[2]);
    addThirdFile(f, "The Pilot Film");
    await f.series.mapFileToEpisodes(f.c.id, [f.episodeB]);
    const prepared = await f.prepare([
      { path: firstPath, disposition: "rebind" }, { path: thirdPath, disposition: "release" },
    ]);
    expect(prepared.plan.held).toEqual([]);
    await f.db.transaction().execute((trx) => applySonarrProviderRebinds(trx, prepared.reviewed));
    expect(await f.links()).toEqual(expect.arrayContaining([
      f.currentOwner(f.a.id, f.episodeC), f.currentOwner(f.c.id, f.episodeB),
    ]));
    expect(await f.links()).toHaveLength(2);
    // Nothing in this review claims episode 2, so C keeps it.
    const kept = await expectHeld(f.prepare([{ path: thirdPath, disposition: "release" }]), "No reviewed file proves");
    expect(kept.map((row) => row.path)).toEqual([thirdPath]);
  });

  it("matches a title only one TMDB episode has in another spelling, and never another part", async () => {
    const f = await fixture();
    f.source.files[0]!.sonarrEpisodeLinks![0]!.title = "Difficult Return";
    expect((await f.prepare()).plan.held).toEqual([]);
    f.source.files[0]!.sonarrEpisodeLinks![0]!.title = "A Difficult Return (2)";
    const lookup = sonarrTitleVerifiedLookup(f.db, async () => { throw new Error("no match"); });
    await expect(lookup("530002", {
      seriesTvdbId: "530000", native: f.source.files[0]!.sonarrEpisodeLinks![0]!, titleShared: false, looseTitleShared: false,
    })).rejects.toThrow("no match");
  });

  it("normalizes articles, accents and part spellings but keeps the part number", () => {
    expect(looseEpisodeTitleKey("The Bermuda Triangle")).toBe(looseEpisodeTitleKey("Bermuda Triangle"));
    expect(looseEpisodeTitleKey("Live & Dangerous (1)")).toBe(looseEpisodeTitleKey("Live and Dangerous: Part One"));
    expect(looseEpisodeTitleKey("Platypus Café")).toBe(looseEpisodeTitleKey("Platypus Cafe"));
    expect(looseEpisodeTitleKey("Haunter vs. Kadabra")).toBe(looseEpisodeTitleKey("Haunter Versus Kadabra"));
    expect(looseEpisodeTitleKey("Finale (1)")).not.toBe(looseEpisodeTitleKey("Finale (2)"));
    expect(looseEpisodeTitleKey("Finale (1)")).not.toBe(looseEpisodeTitleKey("Finale"));
    expect(looseEpisodeTitleKey("Part 1")).toBeNull();
  });
});

describe("decisions without provider proof", () => {
  /** Applies a review the way the route does and returns what a file check then says. */
  async function decide(f: Awaited<ReturnType<typeof fixture>>, selection: SonarrProviderSelection[]) {
    const prepared = await f.prepare(selection);
    expect(prepared.plan.held).toEqual([]);
    const probe = async (filePath: string) => f.disk.get(filePath) ?? null;
    await f.db.transaction().execute(async (trx) => {
      await applySonarrLinks(trx, prepared.plan, probe);
      await applySonarrProviderRebinds(trx, prepared.reviewed);
      await applySonarrProviderAliases(trx, prepared.reviewed);
      await recordSonarrLinkDecisions(trx, prepared.reviewed, "administrator");
    });
    return prepared;
  }
  const check = async (f: Awaited<ReturnType<typeof fixture>>) => {
    const plan = await planSonarrLinks(f.db, f.source, async (filePath) => f.disk.get(filePath) ?? null, [], true);
    return { retained: [...plan.retained!], held: plan.held.map((row) => row.path) };
  };
  /** Only C stays with the donor, with a title the catalogue does not have. */
  async function onlyThird(title: string) {
    const f = await fixture();
    f.source.files.length = 0;
    addThirdFile(f, title);
    // The donor numbers it elsewhere, so its position does not confirm the current link either.
    Object.assign(f.source.files[0]!.sonarrEpisodeLinks![0]!, { episode: 4, airDate: "2026-12-01" });
    return f;
  }

  it("keeps an accepted link settled until the source, the file or the link changes", async () => {
    const f = await onlyThird("The Other Half");
    expect(await check(f)).toEqual({ retained: [], held: [thirdPath] });
    await decide(f, [{ path: thirdPath, disposition: "accept" }]);
    expect(await check(f)).toEqual({ retained: [thirdPath], held: [] });
    expect(await f.links()).toContainEqual(f.currentOwner(f.c.id, f.episodeC));

    const native = f.source.files[0]!.sonarrEpisodeLinks![0]!;
    native.tvdbId = 530010;
    expect((await check(f)).held).toEqual([thirdPath]);
    native.tvdbId = 530009;
    f.disk.set(thirdPath, { ...physical("803"), sizeBytes: 321 });
    expect((await check(f)).held).toEqual([thirdPath]);
    f.disk.set(thirdPath, physical("803"));
    await f.series.mapFileToEpisodes(f.c.id, [f.episodeB]);
    expect((await check(f)).held).toEqual([thirdPath]);
  });

  it("refuses to accept a link the title contradicts", async () => {
    const f = await onlyThird("A Difficult Return (2)");
    const held = await expectHeld(f.prepare([{ path: thirdPath, disposition: "accept" }]), "another TMDB episode");
    expect(held).toHaveLength(1);
  });

  it("takes a file off a wrong episode and then links it to the episode that contains it", async () => {
    const f = await onlyThird("A Difficult Return (2)");
    f.source.files.push(donorFile(secondPath, 4102, 2, catalogue[1]));
    const detached = await decide(f, [{ path: thirdPath, disposition: "detach" }]);
    expect(detached.reviewed[0]).toMatchObject({ episodeIds: [], previousEpisodeIds: [f.episodeC] });
    expect((await check(f)).retained).toContain(thirdPath);
    expect(await f.links()).not.toContainEqual(f.currentOwner(f.c.id, f.episodeC));

    // Episode 2 already has a file of the same story, so part two may join it.
    await decide(f, [{ path: thirdPath, disposition: "accept" }]);
    expect(await f.links()).toContainEqual(f.currentOwner(f.c.id, f.episodeB));
    expect((await check(f)).retained).toContain(thirdPath);
  });

  it("never joins an episode that holds a file with another story", async () => {
    const f = await onlyThird("A Difficult Return (2)");
    f.source.files.push(donorFile(secondPath, 4102, 2, catalogue[0]));
    await f.db.deleteFrom("episode_file_mappings").where("file_asset_id", "=", f.c.id).execute();
    await expectHeld(f.prepare([{ path: thirdPath, disposition: "accept" }]), "Another file is linked");
  });

  it("does not detach a file whose own title proves its link", async () => {
    const f = await onlyThird(catalogue[2].title);
    await expectHeld(f.prepare([{ path: thirdPath, disposition: "detach" }]), "proves its current episode link");
  });

  it("settles a file the source gave no episode, and provider proof replaces the decision", async () => {
    const f = await onlyThird("The Other Half");
    f.source.files[0]!.sonarrEpisodeLinks = [];
    await f.db.deleteFrom("episode_file_mappings").where("file_asset_id", "=", f.c.id).execute();
    await decide(f, [{ path: thirdPath, disposition: "accept" }]);
    expect(await check(f)).toEqual({ retained: [thirdPath], held: [] });
    expect(await f.links()).not.toContainEqual(expect.objectContaining({ file_asset_id: f.c.id }));

    await f.series.mapFileToEpisodes(f.c.id, [f.episodeC]);
    f.source.files[0] = donorFile(thirdPath, 4103, 3, catalogue[2]);
    await decide(f, [{ path: thirdPath, disposition: "retain" }]);
    expect(await f.db.selectFrom("source_link_decisions").selectAll().execute()).toEqual([]);
    expect(await check(f)).toEqual({ retained: [thirdPath], held: [] });
  });
});

describe("title-verified TMDB lookup", () => {
  const context = (title: string, titleShared = false) => ({
    seriesTvdbId: "530000",
    native: { season: 1, episode: 9, tvdbId: 9999, title, airDate: "1990-01-01", monitored: true },
    titleShared,
  });

  it("falls back to the unique catalogue title when TMDB has no cross-reference", async () => {
    const f = await fixture();
    const lookup = sonarrTitleVerifiedLookup(f.db, async () => { throw new Error("no match"); });
    await expect(lookup("9999", context("a difficult RETURN"))).resolves.toEqual({
      tmdbEpisodeId: "630002", tmdbSeriesId: "630000", season: 1, episode: 2,
    });
    await expect(lookup("9999", context("Episode 2"))).rejects.toThrow("no match");
    await expect(lookup("9999", context("A Difficult Return", true))).rejects.toThrow("no match");
  });

  it("prefers the unique title over a cross-reference that lands on a different title", async () => {
    const f = await fixture();
    const lookup = sonarrTitleVerifiedLookup(f.db, async () =>
      ({ tmdbEpisodeId: "630001", tmdbSeriesId: "630000", season: 1, episode: 1 }));
    await expect(lookup("9999", context("A Separate Story"))).resolves.toMatchObject({ episode: 3 });
    await expect(lookup("9999", context("Unexpected Arrival"))).resolves.toMatchObject({ episode: 1 });
    await expect(lookup("9999", context("Not in the catalogue"))).resolves.toMatchObject({ episode: 1 });
  });
});
