import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { sql, type Db } from "@mediarr/database";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { detailActivity } from "./detailActivity.js";

const NOW = new Date("2026-10-29T12:00:00.000Z");

async function addJob(db: Db, resourceRef: string, status: string, runAt = "2026-10-29T11:59:00.000Z") {
  await sql`insert into jobs (id, type, payload, status, priority, attempt, max_attempts,
    backoff_base_ms, run_at, queued_at, cancel_requested, correlation_id, resource_ref)
    values (${randomUUID()}, ${"test.job"}, ${"{}"}, ${status}, 0, 0, 3,
      1000, ${runAt}, ${runAt}, 0, ${randomUUID()}, ${resourceRef})`.execute(db);
}

async function addGrab(db: Db, resourceRef: string, status: string) {
  await db
    .insertInto("grabs")
    .values({
      id: randomUUID(),
      release_title: "Synthetic release",
      resource_ref: resourceRef,
      status,
      grabbed_at: NOW.toISOString(),
      correlation_id: randomUUID(),
    } as never)
    .execute();
}

async function addShowWithEpisode(db: Db, showId: string, episodeId: string) {
  const now = NOW.toISOString();
  await db
    .insertInto("media_identities")
    .values([
      { id: showId, kind: "podcast-show", created_at: now, updated_at: now },
      { id: episodeId, kind: "podcast-episode", created_at: now, updated_at: now },
    ] as never)
    .execute();
  await db
    .insertInto("podcast_shows")
    .values({ identity_id: showId, title: showId, feed_url: `https://example.invalid/${showId}`, monitored: 1, created_at: now, updated_at: now } as never)
    .execute();
  await db
    .insertInto("podcast_episodes")
    .values({ identity_id: episodeId, show_identity_id: showId, guid: episodeId, title: episodeId, monitored: 1, wanted: 1, created_at: now, updated_at: now } as never)
    .execute();
}

for (const dialect of await testDialects()) {
  describe(`detail activity (W11) [${dialect.name}]`, () => {
    let ctx: TestDbContext;
    let db: Db;
    beforeEach(async () => {
      ctx = await dialect.create();
      db = ctx.handle.db;
    });
    afterEach(async () => {
      await ctx.cleanup();
    });

    it("is idle without live work, and ignores terminal and future-scheduled rows", async () => {
      await addJob(db, "artist:a1", "succeeded");
      await addJob(db, "artist:a1", "failed");
      await addJob(db, "artist:a1", "queued", "2026-11-01T00:00:00.000Z");
      await addGrab(db, "artist:a1", "imported");
      await addGrab(db, "artist:a1", "failed");
      await addGrab(db, "artist:a1", "reconciliation_required");
      await addJob(db, "artist:other", "running");
      expect(await detailActivity(db, ["artist:a1"], { now: NOW })).toEqual({
        active: false,
        jobs: 0,
        downloads: 0,
      });
      expect(await detailActivity(db, [], { now: NOW })).toEqual({ active: false, jobs: 0, downloads: 0 });
    });

    it("reports running and due jobs and moving grabs across the ref list", async () => {
      await addJob(db, "artist:a1", "running");
      await addJob(db, "album:b1", "queued");
      await addGrab(db, "album:b2", "downloading");
      await addGrab(db, "album:b2", "completed");
      expect(await detailActivity(db, ["artist:a1", "album:b1", "album:b2"], { now: NOW })).toEqual({
        active: true,
        jobs: 2,
        downloads: 2,
      });
    });

    it("joins per-episode jobs back to their show only", async () => {
      await addShowWithEpisode(db, "show-1", "ep-1");
      await addShowWithEpisode(db, "show-2", "ep-2");
      await addJob(db, "podcast-episode:ep-2", "running");
      const join = {
        prefix: "podcast-episode:",
        table: "podcast_episodes" as const,
        childIdColumn: "identity_id" as const,
        parentColumn: "show_identity_id" as const,
      };
      expect(
        (await detailActivity(db, ["podcast:show-1"], { now: NOW, prefixJoin: { ...join, parentId: "show-1" } })).active
      ).toBe(false);
      expect(
        await detailActivity(db, ["podcast:show-2"], { now: NOW, prefixJoin: { ...join, parentId: "show-2" } })
      ).toEqual({ active: true, jobs: 1, downloads: 0 });
    });

    it("probes long ref lists in chunks", async () => {
      const refs = Array.from({ length: 900 }, (_, index) => `movie:m${index}`);
      await addGrab(db, "movie:m850", "sent");
      expect((await detailActivity(db, refs, { now: NOW })).downloads).toBe(1);
    });
  });
}
