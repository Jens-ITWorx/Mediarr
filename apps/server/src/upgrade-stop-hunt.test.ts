import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { FileAssetRepository, MovieRepository } from "@mediarr/domain";
import { ensureDefaultPolicies, loadDefaultPolicy } from "./services/policy.js";
import { collectHuntTargets } from "./services/huntDomainScanners.js";
import { UPGRADE_STOP_SETTING } from "./services/acquisitionOptIns.js";

/** FE014: the opt-in stop rule removes only automatic upgrade/cutoff Hunt targets, never missing ones. */
async function occupiedMovie(db: Db, created: string) {
  const movies = new MovieRepository(db);
  const movieId = await movies.create({ title: `Owned ${randomUUID()}`, status: "released" });
  await db.updateTable("movies").set({ minimum_availability: "legacy_status" }).where("identity_id", "=", movieId).execute();
  const edition = (await movies.get(movieId))!.editions[0]!.id;
  const asset = await new FileAssetRepository(db).upsertByPath({ path: `/synthetic/${randomUUID()}.mkv`, sizeBytes: 1024, deviceId: "1", inode: randomUUID(), importQuality: "WEBDL-720p" });
  await db.updateTable("file_assets").set({ created_at: created }).where("id", "=", asset.id).execute();
  await movies.attachFile(edition, asset.id);
  return `movie:${movieId}`;
}

describe.each(await testDialects())("FE014 upgrade stop in Hunt [$name]", ({ create }) => {
  it("is a no-op by default and skips long-owned items only for the configured profile", async () => {
    const context = await create();
    try {
      const db = context.handle.db;
      await ensureDefaultPolicies(db);
      const old = await occupiedMovie(db, "2010-01-01T00:00:00.000Z");
      const recent = await occupiedMovie(db, nowIso());
      const missing = `movie:${await new MovieRepository(db).create({ title: "Missing one", status: "released" })}`;
      await db.updateTable("movies").set({ minimum_availability: "legacy_status" }).execute();
      const refs = async (type: "cutoff" | "upgrade" | "missing") => (await collectHuntTargets(db, { domain: "movie", type }, null, 50)).targets.map((t) => t.resourceRef);
      for (const type of ["cutoff", "upgrade"] as const) {
        expect(await refs(type)).toEqual(expect.arrayContaining([old, recent]));
      }
      const profileId = (await loadDefaultPolicy(db)).profileId;
      // a rule for another profile changes nothing
      await db.insertInto("app_settings").values({ key: UPGRADE_STOP_SETTING, value: JSON.stringify({ "other-profile": { watched: false, afterYears: 1 } }), updated_at: nowIso() }).execute();
      expect(await refs("cutoff")).toEqual(expect.arrayContaining([old, recent]));
      await db.updateTable("app_settings").set({ value: JSON.stringify({ [profileId]: { watched: true, afterYears: 5 } }) }).where("key", "=", UPGRADE_STOP_SETTING).execute();
      for (const type of ["cutoff", "upgrade"] as const) {
        const after = await refs(type);
        expect(after).toContain(recent); // owned briefly and never reported watched
        expect(after).not.toContain(old); // owned 5+ years
      }
      expect(await refs("missing")).toContain(missing); // missing searches are never affected
    } finally {
      await context.cleanup();
    }
  });
});
