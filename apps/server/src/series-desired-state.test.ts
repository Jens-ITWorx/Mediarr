import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  EpisodeRepresentationRepository,
  RepresentationProfileRepository,
  SeriesRepository,
  setSeriesSlotMonitoring,
} from "@mediarr/domain";
import {
  seriesCompletePredicate,
  seriesDesiredCounts,
  seriesMissingPredicate,
} from "./services/seriesDesiredState.js";

let context: TestDbContext;
afterEach(async () => context?.cleanup());

async function file(db: Db) {
  const id = randomUUID();
  const now = nowIso();
  await db
    .insertInto("file_assets")
    .values({
      id,
      path: `/fixture/${id}.mkv`,
      size_bytes: 1,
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
  return id;
}

const slot = (key: string, required = true) => ({
  key,
  label: key,
  clientTag: null,
  qualityProfileId: null,
  rootFolderId: null,
  required,
});

describe("Series desired-state completeness", () => {
  it("uses a persisted optional-slot wish for future episodes while explicit rows remain authoritative", async () => {
    context = await createSqliteTestDb();
    const db = context.handle.db,
      repo = new SeriesRepository(db);
    const profile = await new RepresentationProfileRepository(db).create({
      name: "Optional wishes",
      domain: "series",
      slots: [slot("hd", false), slot("uhd", false)],
    });
    const id = await repo.create({ title: "Requested before metadata" });
    await db
      .updateTable("series")
      .set({ representation_profile_id: profile })
      .where("identity_id", "=", id)
      .execute();
    await setSeriesSlotMonitoring(db, id, "hd", true, 0);
    await repo.addSeason(id, 1);
    const episode = await repo.addEpisode(id, {
      seasonNumber: 1,
      episodeNumber: 1,
      airDate: "2020-01-01",
    });
    expect((await seriesDesiredCounts(db, [id])).get(id)?.missingEpisodeCount).toBe(1);
    const reps = new EpisodeRepresentationRepository(db),
      rep = await reps.ensureSlot({ episodeIdentityId: episode, slotKey: "hd", monitored: false });
    expect((await seriesDesiredCounts(db, [id])).get(id)?.missingEpisodeCount).toBe(0);
    await db
      .updateTable("episode_representations")
      .set({ monitored: 1 })
      .where("id", "=", rep)
      .execute();
    await reps.attachFile(rep, await file(db));
    expect((await seriesDesiredCounts(db, [id])).get(id)?.missingEpisodeCount).toBe(0);
    await setSeriesSlotMonitoring(db, id, "uhd", true, 0);
    expect((await seriesDesiredCounts(db, [id])).get(id)?.missingEpisodeCount).toBe(1);
    await setSeriesSlotMonitoring(db, id, "uhd", false, 1);
    expect((await seriesDesiredCounts(db, [id])).get(id)?.missingEpisodeCount).toBe(0);
  });
  it("keeps a partly filled required representation series missing until every slot has current FileAsset evidence", async () => {
    context = await createSqliteTestDb();
    const db = context.handle.db;
    const profile = await new RepresentationProfileRepository(db).create({
      name: "Dual",
      domain: "series",
      slots: [slot("hd"), slot("uhd"), slot("extra", false)],
    });
    const repo = new SeriesRepository(db);
    const id = await repo.create({ title: "Dual series" });
    await db
      .updateTable("series")
      .set({ representation_profile_id: profile })
      .where("identity_id", "=", id)
      .execute();
    await repo.addSeason(id, 1);
    const episode = await repo.addEpisode(id, {
      seasonNumber: 1,
      episodeNumber: 1,
      airDate: "2020-01-01",
    });
    const reps = new EpisodeRepresentationRepository(db);
    await reps.attachFile(
      await reps.ensureSlot({ episodeIdentityId: episode, slotKey: "hd" }),
      await file(db)
    );
    const missing = async () =>
      (
        await db
          .selectFrom("series")
          .select("identity_id")
          .where(await seriesMissingPredicate(db))
          .execute()
      ).map((row) => row.identity_id);
    const complete = async () =>
      (
        await db
          .selectFrom("series")
          .select("identity_id")
          .where(await seriesCompletePredicate(db))
          .execute()
      ).map((row) => row.identity_id);
    expect(await missing()).toEqual([id]);
    expect(await complete()).toEqual([]);
    expect((await seriesDesiredCounts(db, [id])).get(id)).toEqual({
      desiredEpisodeCount: 1,
      completeEpisodeCount: 0,
      missingEpisodeCount: 1,
    });
    const uhdAsset = await file(db);
    await reps.attachFile(
      await reps.ensureSlot({ episodeIdentityId: episode, slotKey: "uhd" }),
      uhdAsset
    );
    expect(await missing()).toEqual([]);
    expect(await complete()).toEqual([id]);
    await db
      .updateTable("file_assets")
      .set({ missing_since: nowIso() })
      .where("id", "=", uhdAsset)
      .execute();
    expect(await missing()).toEqual([id]);
  });

  it("fails closed when an assigned representation profile no longer exists", async () => {
    context = await createSqliteTestDb();
    const db = context.handle.db;
    const repo = new SeriesRepository(db);
    const id = await repo.create({ title: "Broken profile" });
    await repo.addSeason(id, 1);
    await repo.addEpisode(id, { seasonNumber: 1, episodeNumber: 1, airDate: "2020-01-01" });
    await db
      .updateTable("series")
      .set({ representation_profile_id: "deleted-profile" })
      .where("identity_id", "=", id)
      .execute();
    expect((await seriesDesiredCounts(db, [id])).get(id)).toEqual({
      desiredEpisodeCount: 1,
      completeEpisodeCount: 0,
      missingEpisodeCount: 1,
    });
  });
});
