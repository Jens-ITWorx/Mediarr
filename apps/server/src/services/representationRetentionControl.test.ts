import { afterEach, describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, RepresentationProfileRepository } from "@mediarr/domain";
import {
  clearRetentionHold,
  retentionControlState,
  retentionHoldForAsset,
  setRetentionHold,
} from "./representationRetentionControl.js";

let ctx: TestDbContext | null = null;
afterEach(async () => {
  await ctx?.cleanup();
  ctx = null;
});

async function setupProfile(
  gracePeriodDays = 0,
  requireWatched = false,
  requireStoragePressure = false
) {
  ctx = await createSqliteTestDb();
  const profileId = await new RepresentationProfileRepository(ctx.handle.db).create({
    name: "Managed HD",
    domain: "movie",
    slots: [
      {
        key: "1080p",
        label: "HD",
        qualityProfileId: null,
        rootFolderId: null,
        clientTag: "hd",
        required: true,
        lifecycle: {
          subtitlesEnabled: true,
          subtitleProfileId: null,
          publishToMediaServer: true,
          publishToTdarr: true,
          retention: {
            mode: "managed",
            minimumAgeDays: 30,
            gracePeriodDays,
            requireWatched,
            requireStoragePressure,
          },
        },
      },
    ],
  });
  return { db: ctx.handle.db, profileId };
}

describe("representation retention operator controls", () => {
  it("keeps a copy until an enabled media server reports it watched (TODO 334)", async () => {
    const { db, profileId } = await setupProfile(0, true);
    const asset = await new FileAssetRepository(db).upsertByPath({
      path: "/media/Films/Watched/watched.mkv",
      sizeBytes: 1,
      mtime: nowIso(),
    });
    const input = {
      profileId,
      slotKey: "1080p",
      fileAssetId: asset.id,
      eligibleSince: "2026-09-10T00:00:00.000Z",
    };
    const now = new Date("2026-09-18T00:00:00.000Z");
    const unwatched = await retentionControlState(db, input, now);
    expect(unwatched.actionable).toBe(false);
    expect(unwatched.reason).toMatch(/watched/);

    const current = await db
      .selectFrom("file_assets")
      .select(["size_bytes", "mtime"])
      .where("id", "=", asset.id)
      .executeTakeFirstOrThrow();
    const integrationId = "plex-1";
    await db
      .insertInto("integrations")
      .values({
        id: integrationId,
        kind: "plex",
        name: "Plex",
        settings: "{}",
        enabled: 1,
        last_health: null,
        last_health_at: null,
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    await db
      .insertInto("media_server_play_states")
      .values({
        integration_id: integrationId,
        file_asset_id: asset.id,
        played: 1,
        last_played_at: "2026-09-12T20:00:00.000Z",
        observed_at: nowIso(),
        file_size_bytes: current.size_bytes,
        file_mtime: current.mtime,
      })
      .execute();
    expect((await retentionControlState(db, input, now)).actionable).toBe(true);
    // new bytes at the same record (an upgrade in place) void the evidence
    await db.updateTable("file_assets").set({ size_bytes: 2 }).where("id", "=", asset.id).execute();
    expect((await retentionControlState(db, input, now)).actionable).toBe(false);
    await db.updateTable("file_assets").set({ size_bytes: 1 }).where("id", "=", asset.id).execute();
    // a hold still wins over watched evidence
    await setRetentionHold(db, asset.id, { mode: "protect", reason: null, createdBy: null }, now);
    expect((await retentionControlState(db, input, now)).actionable).toBe(false);
  });

  it("offers a copy only while its storage pool is below its reserve when asked (TODO 334)", async () => {
    const { db, profileId } = await setupProfile(0, false, true);
    const asset = await new FileAssetRepository(db).upsertByPath({
      path: "/media/Films/Pressure/pressure.mkv",
      sizeBytes: 1,
      mtime: nowIso(),
    });
    const input = {
      profileId,
      slotKey: "1080p",
      fileAssetId: asset.id,
      eligibleSince: "2026-09-10T00:00:00.000Z",
    };
    const now = new Date("2026-09-18T00:00:00.000Z");
    const seen: string[] = [];
    const relaxed = await retentionControlState(db, input, now, async (filePath) => {
      seen.push(filePath);
      return false;
    });
    expect(relaxed.actionable).toBe(false);
    expect(relaxed.reason).toMatch(/storage pressure/);
    expect(seen).toEqual(["/media/Films/Pressure/pressure.mkv"]);
    expect((await retentionControlState(db, input, now, async () => true)).actionable).toBe(true);
    // a hold still wins over storage pressure
    await setRetentionHold(db, asset.id, { mode: "protect", reason: null, createdBy: null }, now);
    expect((await retentionControlState(db, input, now, async () => true)).actionable).toBe(false);
    await clearRetentionHold(db, asset.id);
    // a missing file is never offered
    await db
      .updateTable("file_assets")
      .set({ missing_since: nowIso() })
      .where("id", "=", asset.id)
      .execute();
    expect((await retentionControlState(db, input, now, async () => true)).actionable).toBe(false);
  });

  it("does not require watched state when the policy leaves it off", async () => {
    const { db, profileId } = await setupProfile();
    const state = await retentionControlState(
      db,
      {
        profileId,
        slotKey: "1080p",
        fileAssetId: "asset-no-watch-rule",
        eligibleSince: "2026-09-10T00:00:00.000Z",
      },
      new Date("2026-09-18T00:00:00.000Z")
    );
    expect(state.actionable).toBe(true);
  });

  it("enforces an additional grace window after minimum age", async () => {
    const { db, profileId } = await setupProfile(7);
    const eligibleSince = "2026-09-10T00:00:00.000Z";
    const during = await retentionControlState(
      db,
      { profileId, slotKey: "1080p", fileAssetId: "asset-grace", eligibleSince },
      new Date("2026-09-15T00:00:00.000Z")
    );
    expect(during).toMatchObject({
      actionable: false,
      graceUntil: "2026-09-17T00:00:00.000Z",
      hold: null,
    });
    expect(during.reason).toMatch(/grace period/i);

    const after = await retentionControlState(
      db,
      { profileId, slotKey: "1080p", fileAssetId: "asset-grace", eligibleSince },
      new Date("2026-09-18T00:00:00.000Z")
    );
    expect(after).toEqual({
      actionable: true,
      hold: null,
      graceUntil: "2026-09-17T00:00:00.000Z",
      reason: null,
    });
  });

  it("persists an indefinite protection until an administrator clears it", async () => {
    const { db, profileId } = await setupProfile();
    const now = new Date("2026-09-15T12:00:00.000Z");
    const hold = await setRetentionHold(
      db,
      "asset-protected",
      { mode: "protect", reason: "Keep director cut", createdBy: "admin-1" },
      now
    );
    expect(hold).toMatchObject({
      mode: "protect",
      until: null,
      reason: "Keep director cut",
      createdBy: "admin-1",
    });
    expect(await retentionHoldForAsset(db, "asset-protected", now)).toMatchObject({
      mode: "protect",
    });
    const state = await retentionControlState(
      db,
      {
        profileId,
        slotKey: "1080p",
        fileAssetId: "asset-protected",
        eligibleSince: "2026-08-01T00:00:00.000Z",
      },
      now
    );
    expect(state.actionable).toBe(false);
    expect(state.reason).toBe("Keep director cut");

    expect(await clearRetentionHold(db, "asset-protected")).toBe(true);
    expect(await retentionHoldForAsset(db, "asset-protected", now)).toBeNull();
  });

  it("expires postpone automatically and validates its deadline", async () => {
    const { db, profileId } = await setupProfile();
    const now = new Date("2026-09-15T12:00:00.000Z");
    await expect(
      setRetentionHold(
        db,
        "asset-postpone",
        { mode: "postpone", until: "2026-09-15T11:59:59Z" },
        now
      )
    ).rejects.toThrow(/future deadline/i);

    await setRetentionHold(
      db,
      "asset-postpone",
      { mode: "postpone", until: "2026-09-22T12:00:00Z", reason: "Watch this week" },
      now
    );
    const held = await retentionControlState(
      db,
      {
        profileId,
        slotKey: "1080p",
        fileAssetId: "asset-postpone",
        eligibleSince: "2026-08-01T00:00:00.000Z",
      },
      new Date("2026-09-20T00:00:00Z")
    );
    expect(held.actionable).toBe(false);
    expect(held.hold).toMatchObject({ mode: "postpone", until: "2026-09-22T12:00:00.000Z" });

    const expired = await retentionControlState(
      db,
      {
        profileId,
        slotKey: "1080p",
        fileAssetId: "asset-postpone",
        eligibleSince: "2026-08-01T00:00:00.000Z",
      },
      new Date("2026-09-23T00:00:00Z")
    );
    expect(expired.actionable).toBe(true);
    expect(expired.hold).toBeNull();
  });

  it("fails closed when durable hold data is malformed", async () => {
    const { db, profileId } = await setupProfile();
    await db
      .insertInto("app_settings")
      .values({
        key: "representation.retention.hold.asset-bad",
        value: "{not-json",
        updated_at: "2026-09-15T00:00:00.000Z",
      })
      .execute();
    const state = await retentionControlState(
      db,
      {
        profileId,
        slotKey: "1080p",
        fileAssetId: "asset-bad",
        eligibleSince: "2026-08-01T00:00:00.000Z",
      },
      new Date("2026-09-15T00:00:00Z")
    );
    expect(state.actionable).toBe(false);
    expect(state.hold).toMatchObject({ mode: "protect", until: null });
    expect(state.reason).toMatch(/malformed durable retention hold/i);
  });
});
