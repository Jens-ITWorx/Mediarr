import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { CreatorRepository } from "@mediarr/creator";
import { FileAssetRepository } from "@mediarr/domain";
import { sweepCreatorRetention } from "./creatorRetention.js";

/** Master TODO 334 — creator retention keeps the newest/recent items, never another source's. */
async function source(db: Db, policy: Record<string, unknown>) {
  const id = randomUUID();
  const now = nowIso();
  await db
    .insertInto("monitorable_sources")
    .values({
      id,
      kind: "youtube-channel",
      provider: "creator-extractor",
      locator: `https://example.org/${id}`,
      label: "fixture",
      identity_ref: null,
      mode: "auto_future",
      filter: "{}",
      policy: JSON.stringify(policy),
      cursor: null,
      backfill_state: null,
      paused: 0,
      poll_interval_seconds: 3600,
      next_check_at: now,
      last_check_at: null,
      last_success_at: null,
      last_change_at: null,
      last_error: null,
      check_generation: 0,
      backfill_generation: 0,
      created_at: now,
      updated_at: now,
    })
    .execute();
  return id;
}

async function item(db: Db, sourceIds: string[], daysAgo: number, title: string) {
  const repo = new CreatorRepository(db);
  const { id } = await repo.upsertMedia({
    providerMediaId: randomUUID().slice(0, 11),
    title,
    url: `https://www.youtube.com/watch?v=${title}`,
    contentKind: "video",
    publishedAt: new Date(Date.now() - daysAgo * 86_400_000).toISOString(),
  });
  const file = await new FileAssetRepository(db).upsertByPath({
    path: `/web/${id}.mkv`,
    sizeBytes: 10,
    mtime: nowIso(),
  });
  await repo.linkMediaFile(id, file.id);
  for (const sourceId of sourceIds) await repo.addMembership(id, sourceId, "channel");
  return id;
}

for (const dialect of await testDialects()) {
  describe(`creator retention [${dialect.name}]`, () => {
    it("releases items beyond the newest N or past the age only when every holder agrees", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const keepTwo = await source(db, { retention: { keepLatest: 2, maxAgeDays: null } });
        const keepAll = await source(db, {});
        const young = await source(db, { retention: { keepLatest: null, maxAgeDays: 30 } });
        const newest = await item(db, [keepTwo], 1, "newest");
        const second = await item(db, [keepTwo], 2, "second");
        const third = await item(db, [keepTwo], 3, "third");
        const shared = await item(db, [keepTwo, keepAll], 4, "shared");
        const old = await item(db, [young], 90, "old");
        const recent = await item(db, [young], 5, "recent");

        const removed: string[] = [];
        const report = await sweepCreatorRetention({
          db,
          recycleStopMonitoring: async (mediaId) => {
            removed.push(mediaId);
            return { status: "removed", filesRecycled: 1, stillOnDisk: [], reason: null };
          },
        });
        expect(removed.sort()).toEqual([third, old].sort());
        expect(report).toEqual({ candidates: 2, removed: 2, reconciliation: 0 });
        for (const kept of [newest, second, shared, recent]) expect(removed).not.toContain(kept);
      } finally {
        await ctx.cleanup();
      }
    });

    it("does nothing without a retention rule and counts a refused recycle", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const plain = await source(db, { upgrades: "on" });
        await item(db, [plain], 400, "ancient");
        const calls: string[] = [];
        const recycle = async (mediaId: string) => {
          calls.push(mediaId);
          return {
            status: "reconciliation_required" as const,
            filesRecycled: 0,
            stillOnDisk: [],
            reason: "changed",
          };
        };
        expect(await sweepCreatorRetention({ db, recycleStopMonitoring: recycle })).toEqual({
          candidates: 0,
          removed: 0,
          reconciliation: 0,
        });
        const strict = await source(db, { retention: { keepLatest: 1, maxAgeDays: null } });
        await item(db, [strict], 1, "a");
        await item(db, [strict], 2, "b");
        const report = await sweepCreatorRetention({ db, recycleStopMonitoring: recycle });
        expect(report).toEqual({ candidates: 1, removed: 0, reconciliation: 1 });
        expect(calls).toHaveLength(1);
      } finally {
        await ctx.cleanup();
      }
    });
  });
}
