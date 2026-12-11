import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, type Db } from "@mediarr/database";
import { DownloadProgressThrottle } from "./services/downloadProgressEvents.js";
import {
  MEDIA_ANALYZE_CURSOR_KEY,
  mediaAnalysisBackoffMs,
  nextMediaAnalysisBatch,
  recordMediaAnalysisFailure,
} from "./services/mediaAnalysisSweep.js";

let ctx: TestDbContext;
afterEach(async () => ctx?.cleanup());

async function asset(db: Db, id: string, overrides: { media_info?: string | null } = {}) {
  const now = nowIso();
  await db
    .insertInto("file_assets")
    .values({
      id,
      path: `/library/${id}.mkv`,
      size_bytes: 1,
      mtime: null,
      media_info: overrides.media_info ?? null,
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
}

describe("A14 media.analyze sweep", () => {
  it("walks unanalysed files by id with a cursor and backs off files that keep failing", async () => {
    ctx = await createSqliteTestDb();
    const db = ctx.handle.db;
    const ids = Array.from(
      { length: 25 },
      (_, i) => `a${String(i).padStart(3, "0")}-${randomUUID()}`
    );
    for (const id of ids) await asset(db, id);
    await asset(db, `a999-${randomUUID()}`, { media_info: "{}" }); // already analysed

    // The first ten files are unreadable: before A14 every sweep picked exactly these again.
    const first = await nextMediaAnalysisBatch(db, 10);
    expect(first.map((row) => row.id)).toEqual(ids.slice(0, 10));
    for (const row of first)
      await recordMediaAnalysisFailure(db, row.id, new Error("ffprobe: bad"));

    const second = await nextMediaAnalysisBatch(db, 10);
    expect(second.map((row) => row.id)).toEqual(ids.slice(10, 20));
    const third = await nextMediaAnalysisBatch(db, 10);
    expect(third.map((row) => row.id)).toEqual(ids.slice(20));
    // End of the walk: the cursor restarts, and the failed files stay in backoff.
    const cursor = await db
      .selectFrom("app_settings")
      .select("value")
      .where("key", "=", MEDIA_ANALYZE_CURSOR_KEY)
      .executeTakeFirstOrThrow();
    expect(cursor.value).toBe("");
    expect((await nextMediaAnalysisBatch(db, 10)).map((row) => row.id)).toEqual(ids.slice(10, 20));

    // Once the backoff elapses a failed file is offered again; attempts keep growing the wait.
    const later = new Date(Date.now() + mediaAnalysisBackoffMs(1) + 1_000).toISOString();
    await db
      .updateTable("app_settings")
      .set({ value: "" })
      .where("key", "=", MEDIA_ANALYZE_CURSOR_KEY)
      .execute();
    expect((await nextMediaAnalysisBatch(db, 10, later)).map((row) => row.id)).toEqual(
      ids.slice(0, 10)
    );
    await recordMediaAnalysisFailure(db, ids[0]!, new Error("again"));
    const failure = await db
      .selectFrom("media_analysis_failures")
      .selectAll()
      .where("file_asset_id", "=", ids[0]!)
      .executeTakeFirstOrThrow();
    expect(failure.attempts).toBe(2);
    expect(failure.last_error).toBe("again");
    expect(
      new Date(failure.next_attempt_at).getTime() - new Date(failure.failed_at).getTime()
    ).toBe(mediaAnalysisBackoffMs(2));
    expect([1, 2, 3, 20].map(mediaAnalysisBackoffMs)).toEqual([
      3_600_000,
      7_200_000,
      14_400_000,
      7 * 24 * 3_600_000,
    ]);
    // A deleted file takes its failure bookkeeping with it.
    await db.deleteFrom("file_assets").where("id", "=", ids[0]!).execute();
    expect(
      await db
        .selectFrom("media_analysis_failures")
        .select("file_asset_id")
        .where("file_asset_id", "=", ids[0]!)
        .execute()
    ).toEqual([]);
  });
});

describe("A16 download progress persistence throttle", () => {
  it("persists the first observation, each new 10% step and at most every 10 minutes", () => {
    const throttle = new DownloadProgressThrottle();
    const t0 = 1_000_000;
    expect(throttle.shouldPersist("g", 0.01, t0)).toBe(true);
    expect(throttle.shouldPersist("g", 0.05, t0 + 60_000)).toBe(false);
    expect(throttle.shouldPersist("g", 0.09, t0 + 120_000)).toBe(false);
    expect(throttle.shouldPersist("g", 0.1, t0 + 180_000)).toBe(true); // crossed into 10%
    expect(throttle.shouldPersist("g", 0.11, t0 + 240_000)).toBe(false);
    expect(throttle.shouldPersist("g", 0.12, t0 + 180_000 + 10 * 60_000)).toBe(true); // 10 min
    expect(throttle.shouldPersist("other", 0.5, t0)).toBe(true); // per grab
    throttle.forget("g");
    expect(throttle.shouldPersist("g", 0.12, t0 + 11 * 60_000 + 1)).toBe(true);
    // Sixty one-minute polls of a slow download persist a handful of rows, not sixty.
    const slow = new DownloadProgressThrottle();
    let persisted = 0;
    for (let minute = 0; minute < 60; minute++)
      if (slow.shouldPersist("slow", minute / 200, t0 + minute * 60_000)) persisted++;
    expect(persisted).toBeLessThanOrEqual(7);
  });

  it("bounds the number of tracked grabs", () => {
    const throttle = new DownloadProgressThrottle(10 * 60_000, 0.1, 3);
    for (let i = 0; i < 10; i++) throttle.shouldPersist(`g${i}`, 0.5, 1_000 + i);
    expect(throttle.tracked).toBeLessThanOrEqual(3);
  });
});
