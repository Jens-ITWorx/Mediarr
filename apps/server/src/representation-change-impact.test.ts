import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import {
  EpisodeRepresentationRepository,
  RepresentationProfileRepository,
  SeriesRepository,
} from "@mediarr/domain";
import { ensureDefaultPolicies } from "./services/policy.js";
import { planRepresentationChange } from "./services/representationChangeImpact.js";

/** Change Planner: draft representation slots against the realized representations and files. */
let ctx: TestDbContext;
afterEach(async () => ctx?.cleanup());

const slot = (key: string, required = true) => ({
  key,
  label: key.toUpperCase(),
  qualityProfileId: null,
  rootFolderId: null,
  clientTag: null,
  required,
});

async function fixture() {
  ctx = await createSqliteTestDb();
  const db = ctx.handle.db;
  await ensureDefaultPolicies(db);
  const profileId = await new RepresentationProfileRepository(db).create({
    name: "Dual",
    domain: "series",
    isDefault: false,
    slots: [slot("hd"), slot("uhd", false)],
  });
  const series = new SeriesRepository(db);
  const seriesId = await series.create({ title: "Impact" });
  await db
    .updateTable("series")
    .set({ representation_profile_id: profileId })
    .where("identity_id", "=", seriesId)
    .execute();
  await series.addSeason(seriesId, 1);
  const reps = new EpisodeRepresentationRepository(db);
  const now = nowIso();
  for (const episodeNumber of [1, 2]) {
    const episodeId = await series.addEpisode(seriesId, {
      seasonNumber: 1,
      episodeNumber,
      airDate: "2020-01-01",
    });
    for (const key of ["hd", "uhd"]) {
      const repId = await reps.ensureSlot({
        episodeIdentityId: episodeId,
        slotKey: key,
        monitored: true,
      });
      if (key === "uhd" && episodeNumber === 2) continue; // one UHD slot without a file
      const fileId = randomUUID();
      await db
        .insertInto("file_assets")
        .values({
          id: fileId,
          path: `/tv/${key}-${episodeNumber}.mkv`,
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
      await reps.attachFile(repId, fileId);
    }
  }
  return { db, profileId };
}

describe("representation change impact", () => {
  it("reports removed, added and changed slots with their representations and files", async () => {
    const { db, profileId } = await fixture();
    const impact = await planRepresentationChange(db, {
      profileId,
      slots: [{ ...slot("hd"), label: "Full HD" }, slot("4k")],
    });
    expect(impact.area).toBe("representation");
    const bySlot = Object.fromEntries(impact.representation!.slots.map((s) => [s.key, s]));
    expect(bySlot.hd).toMatchObject({
      change: "changed",
      changedFields: ["label"],
      representations: 2,
      withFiles: 2,
    });
    expect(bySlot.uhd).toMatchObject({ change: "removed", representations: 2, withFiles: 1 });
    expect(bySlot["4k"]).toMatchObject({ change: "added", representations: 0, newlyWanted: 2 });
    expect(impact.representation).toMatchObject({
      governedItems: 1,
      newlyWanted: 2,
      filesInRemovedSlots: 1,
    });
    expect(impact.rollback.note).toMatch(/1 present file\(s\) belong to removed slots/);
    // The label-only rename of hd impacts no files; only the removed uhd file counts.
    expect(impact.existingFiles.value).toBe(1);
    // Read-only: the stored profile is unchanged.
    const stored = await new RepresentationProfileRepository(db).get(profileId);
    expect(stored!.slots.map((s) => s.key)).toEqual(["hd", "uhd"]);
  });

  it("refuses duplicate slots and non-video profiles", async () => {
    const { db, profileId } = await fixture();
    await expect(
      planRepresentationChange(db, { profileId, slots: [slot("hd"), slot("hd")] })
    ).rejects.toThrow(/unique/);
    await expect(
      planRepresentationChange(db, { profileId: randomUUID(), slots: [slot("hd")] })
    ).rejects.toThrow(/not found/);
  });
});
