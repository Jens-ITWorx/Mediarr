import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, type CampaignsTable } from "@mediarr/database";
import { ComicRepository } from "@mediarr/comics";
import {
  SeriesRepository,
  EpisodeRepresentationRepository,
  RepresentationProfileRepository,
  MovieRepository,
  MovieRepresentationRepository,
} from "@mediarr/domain";
import { listHuntTargets } from "./services/huntTargets.js";
import { listWanted } from "./services/wanted.js";
import { ensureDefaultPolicies } from "./services/policy.js";
let ctx: TestDbContext;
afterEach(async () => ctx?.cleanup());
describe("Hunt representation policy eligibility", () => {
  it("hunts a linked comic only after reviewed Wanted and current recorded-missing evidence", async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    await ensureDefaultPolicies(db);
    const now = nowIso();
    const comics = new ComicRepository(db);
    const series = await comics.createSeries({ title: "Evidence comic" });
    const issue = await comics.upsertIssue(series, { issueIdentifier: "1" });
    const asset = randomUUID();
    await db
      .insertInto("file_assets")
      .values({
        id: asset,
        path: "/synthetic/comic.cbz",
        size_bytes: 100,
        mtime: null,
        media_info: null,
        discovered_at: now,
        verified_at: now,
        missing_since: null,
        created_at: now,
        updated_at: now,
        device_id: null,
        inode: null,
        link_count: null,
        quick_hash: null,
        import_quality: null,
        post_processing_until: null,
      })
      .execute();
    const campaign: CampaignsTable = {
      id: "comic-evidence",
      name: "Comic evidence",
      type: "missing",
      domain: "comics",
      state: "active",
      batch_size: 5,
      cooldown_hours: 24,
      max_queue_depth: 10,
      cursor: null,
      last_serviced_at: null,
      items_searched: 0,
      items_found: 0,
      created_at: now,
      updated_at: now,
    };
    const hunt = async () =>
      (await listHuntTargets(db, campaign, null, 5)).map((target) => target.resourceRef);
    expect(await hunt()).toEqual([`comic-issue:${issue}`]);
    await comics.linkIssueFile(issue, asset);
    expect(await hunt()).toEqual([]);
    await db
      .updateTable("file_assets")
      .set({ missing_since: now })
      .where("id", "=", asset)
      .execute();
    expect(await hunt()).toEqual([]);
    await db
      .updateTable("comic_issues")
      .set({ wanted: 1 })
      .where("identity_id", "=", issue)
      .execute();
    expect(await hunt()).toEqual([`comic-issue:${issue}`]);
    await db
      .updateTable("file_assets")
      .set({ missing_since: null })
      .where("id", "=", asset)
      .execute();
    expect(await hunt()).toEqual([]);
  });
  it("searches only the same aired monitored missing episodes shown by Wanted", async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    await ensureDefaultPolicies(db);
    const repo = new SeriesRepository(db);
    const id = await repo.create({ title: "Desired episodes" });
    await repo.addSeason(id, 1);
    await repo.addSeason(id, 2);
    const aired = await repo.addEpisode(id, {
      seasonNumber: 1,
      episodeNumber: 1,
      airDate: "2020-01-01",
    });
    await repo.addEpisode(id, { seasonNumber: 1, episodeNumber: 2, airDate: "2099-01-01" });
    await repo.addEpisode(id, { seasonNumber: 1, episodeNumber: 3 });
    await repo.addEpisode(id, {
      seasonNumber: 1,
      episodeNumber: 4,
      airDate: "2020-01-01",
      monitored: false,
    });
    await repo.addEpisode(id, { seasonNumber: 2, episodeNumber: 1, airDate: "2020-01-01" });
    await db
      .updateTable("seasons")
      .set({ monitored: 0 })
      .where("series_identity_id", "=", id)
      .where("season_number", "=", 2)
      .execute();
    const now = nowIso();
    const campaign: CampaignsTable = {
      id: "desired",
      name: "Desired",
      type: "missing",
      domain: "series",
      state: "active",
      batch_size: 5,
      cooldown_hours: 24,
      max_queue_depth: 10,
      cursor: null,
      last_serviced_at: null,
      items_searched: 0,
      items_found: 0,
      created_at: now,
      updated_at: now,
    };
    expect(
      (await listWanted(db, { state: "missing", domain: "series" })).items.map((item) => item.id)
    ).toEqual([aired]);
    expect(
      (await listHuntTargets(db, campaign, null, 20)).map((target) => target.resourceRef)
    ).toEqual([`episode:${aired}`]);
  });
  it.each(["movie", "series"] as const)(
    "does not let a legacy %s file mask a missing required sibling representation",
    async (domain) => {
      ctx = await createSqliteTestDb();
      const db = ctx.handle.db;
      await ensureDefaultPolicies(db);
      const now = nowIso();
      const profiles = new RepresentationProfileRepository(db);
      await profiles.create({
        name: "Required siblings",
        domain,
        isDefault: true,
        slots: [
          {
            key: "default",
            label: "HD",
            clientTag: "hd",
            qualityProfileId: null,
            rootFolderId: null,
            required: true,
          },
          {
            key: "uhd",
            label: "UHD",
            clientTag: "uhd",
            qualityProfileId: null,
            rootFolderId: null,
            required: true,
          },
        ],
      });
      const makeFile = async (name: string) => {
        const id = randomUUID();
        await db
          .insertInto("file_assets")
          .values({
            id,
            path: `/library/${name}.mkv`,
            size_bytes: 100,
            mtime: null,
            media_info: null,
            discovered_at: now,
            verified_at: now,
            missing_since: null,
            created_at: now,
            updated_at: now,
            device_id: null,
            inode: null,
            link_count: null,
            quick_hash: null,
            import_quality: "Bluray-1080p",
            post_processing_until: null,
          })
          .execute();
        return id;
      };
      const legacyFile = await makeFile("legacy-hd");
      let resourceRef: string;
      let attachSlot: (key: string, file: string) => Promise<void>;
      if (domain === "movie") {
        const movies = new MovieRepository(db);
        const id = await movies.create({ title: "Sibling fixture" });
        const edition = (await movies.get(id))!.editions[0]!;
        await movies.attachFile(edition.id, legacyFile);
        const reps = new MovieRepresentationRepository(db);
        attachSlot = async (key, file) => {
          await reps.attachFile(
            await reps.ensureSlot({ editionId: edition.id, slotKey: key, monitored: true }),
            file
          );
        };
        resourceRef = `movie:${id}`;
      } else {
        const series = new SeriesRepository(db);
        const id = await series.create({ title: "Sibling fixture" });
        await series.addSeason(id, 1);
        const episode = await series.addEpisode(id, {
          seasonNumber: 1,
          episodeNumber: 1,
          title: "Pilot",
          airDate: "2020-01-01",
        });
        await series.mapFileToEpisodes(legacyFile, [episode]);
        const reps = new EpisodeRepresentationRepository(db);
        attachSlot = async (key, file) => {
          await reps.attachFile(
            await reps.ensureSlot({ episodeIdentityId: episode, slotKey: key, monitored: true }),
            file
          );
        };
        resourceRef = `episode:${episode}`;
      }
      const campaign: CampaignsTable = {
        id: "siblings",
        name: "Siblings",
        type: "missing",
        domain,
        state: "active",
        batch_size: 5,
        cooldown_hours: 24,
        max_queue_depth: 10,
        cursor: null,
        last_serviced_at: null,
        items_searched: 0,
        items_found: 0,
        created_at: now,
        updated_at: now,
      };
      const missing = async () =>
        (await listHuntTargets(db, campaign, null, 5)).map(
          ({ resourceRef, representationSlot }) => ({
            resourceRef,
            representationSlot,
          })
        );
      // Even before slot materialization, the legacy file cannot satisfy the required UHD slot.
      expect(await missing()).toEqual([{ resourceRef, representationSlot: "uhd" }]);
      await attachSlot("default", legacyFile);
      expect(await missing()).toEqual([{ resourceRef, representationSlot: "uhd" }]);
      await attachSlot("uhd", await makeFile("uhd"));
      expect(await missing()).toEqual([]);
    }
  );
  it("re-evaluates live slots after cutoff changes, respecting monitoring, missing files and domains", async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    await ensureDefaultPolicies(db);
    const quality = await db.selectFrom("quality_profiles").selectAll().executeTakeFirstOrThrow();
    await db
      .updateTable("quality_profiles")
      .set({ cutoff: "Bluray-1080p", upgrades_allowed: 1 })
      .where("id", "=", quality.id)
      .execute();
    const profileId = await new RepresentationProfileRepository(db).create({
      name: "Dual",
      domain: "series",
      isDefault: true,
      slots: [
        {
          key: "hd",
          label: "HD",
          clientTag: "h",
          qualityProfileId: quality.id,
          rootFolderId: null,
          required: true,
        },
        {
          key: "uhd",
          label: "UHD",
          clientTag: "u",
          qualityProfileId: quality.id,
          rootFolderId: null,
          required: false,
        },
      ],
    });
    const seriesRepo = new SeriesRepository(db);
    const seriesId = await seriesRepo.create({ title: "Fixture" });
    await db
      .updateTable("series")
      .set({ representation_profile_id: profileId })
      .where("identity_id", "=", seriesId)
      .execute();
    await seriesRepo.addSeason(seriesId, 1);
    const episodeId = await seriesRepo.addEpisode(seriesId, {
      seasonNumber: 1,
      episodeNumber: 1,
      title: "Pilot",
      airDate: "2020-01-01",
    });
    const reps = new EpisodeRepresentationRepository(db);
    const repId = await reps.ensureSlot({
      episodeIdentityId: episodeId,
      slotKey: "hd",
      monitored: true,
    });
    const fileId = randomUUID();
    const now = nowIso();
    await db
      .insertInto("file_assets")
      .values({
        id: fileId,
        path: "/tv/pilot.mkv",
        size_bytes: 100,
        mtime: null,
        media_info: null,
        discovered_at: now,
        verified_at: now,
        missing_since: null,
        created_at: now,
        updated_at: now,
        device_id: null,
        inode: null,
        link_count: null,
        quick_hash: null,
        import_quality: "WEBDL-1080p",
        post_processing_until: null,
      })
      .execute();
    await reps.attachFile(repId, fileId);
    const campaign: CampaignsTable = {
      id: "test",
      name: "Fixture",
      type: "upgrade",
      domain: "series",
      state: "active",
      batch_size: 5,
      cooldown_hours: 24,
      max_queue_depth: 10,
      cursor: null,
      last_serviced_at: null,
      items_searched: 0,
      items_found: 0,
      created_at: now,
      updated_at: now,
    };
    const run = (
      type: CampaignsTable["type"],
      domain: string | null = "series",
      after: string | null = null
    ) => listHuntTargets(db, { ...campaign, type, domain }, after, 5);
    expect(await run("missing")).toHaveLength(0);
    expect(await run("upgrade")).toMatchObject([
      { resourceRef: `episode:${episodeId}`, representationSlot: "hd" },
    ]);
    expect(await run("cutoff")).toMatchObject([
      { resourceRef: `episode:${episodeId}`, representationSlot: "hd" },
    ]);
    expect(await run("upgrade", "movie")).toHaveLength(0);
    expect(await run("upgrade", "series", `e:${episodeId}`)).toHaveLength(0);
    await db
      .updateTable("quality_profiles")
      .set({ cutoff: "WEBDL-1080p" })
      .where("id", "=", quality.id)
      .execute();
    expect(await run("upgrade")).toHaveLength(0);
    await db
      .updateTable("quality_profiles")
      .set({ cutoff: "Bluray-1080p", upgrades_allowed: 0 })
      .where("id", "=", quality.id)
      .execute();
    expect(await run("cutoff")).toHaveLength(0);
    await db
      .updateTable("file_assets")
      .set({ missing_since: now })
      .where("id", "=", fileId)
      .execute();
    expect(await run("missing")).toHaveLength(1);
    await db
      .updateTable("episode_representations")
      .set({ monitored: 0 })
      .where("id", "=", repId)
      .execute();
    expect(await run("missing")).toHaveLength(0);
    await db
      .updateTable("episode_representations")
      .set({ monitored: 1 })
      .where("id", "=", repId)
      .execute();
    await db
      .updateTable("series")
      .set({ monitored: 0 })
      .where("identity_id", "=", seriesId)
      .execute();
    expect(await run("missing")).toHaveLength(0);
    await db
      .updateTable("series")
      .set({ monitored: 1 })
      .where("identity_id", "=", seriesId)
      .execute();
    const secondId = await seriesRepo.addEpisode(seriesId, {
      seasonNumber: 1,
      episodeNumber: 2,
      title: "Second",
      airDate: "2020-01-02",
    });
    const [firstId, laterId] = [episodeId, secondId].sort((a, b) => a.localeCompare(b));
    await db.deleteFrom("episodes").where("identity_id", "=", firstId!).execute();
    const resumed = await run("missing", "series", `e:${firstId}`);
    expect(resumed.map((target) => target.resourceRef)).toEqual([`episode:${laterId}`]);
    expect(await listHuntTargets(db, { ...campaign, type: "missing" }, null, 1)).toHaveLength(1);
  });
});
