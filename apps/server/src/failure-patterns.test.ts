import { afterEach, describe, expect, it } from "vitest";
import { createSqliteTestDb } from "@mediarr/database/testing";
import type { Db } from "@mediarr/database";
import { failurePatterns, isPattern } from "./services/failurePatterns.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

let n = 0;
async function grab(db: Db, indexer: string, status: string, resourceRef = "movie:1", hoursAgo = 1) {
  n += 1;
  await db
    .insertInto("grabs")
    .values({
      id: `g${n}`,
      release_title: `r${n}`,
      resource_ref: resourceRef,
      indexer_id: indexer,
      download_client_id: null,
      external_client_job_id: null,
      status: status as never,
      grabbed_at: new Date(Date.now() - hoursAgo * 3_600_000).toISOString(),
      completed_at: null,
      import_plan_id: null,
      correlation_id: `corr-${String(Math.random()).slice(2)}`,
      stall_strikes: 0,
      last_progress: null,
      last_progress_at: null,
      failure_reason: status === "failed" ? `reason ${n}` : null,
      output_path: null,
      representation_slot: null,
      representation_slot_id: null,
      representation_slot_key: null,
      idempotency_key: `g${n}`,
    } as never)
    .execute();
}

describe("failure patterns (OP078)", () => {
  it("needs enough failures and at least half of the grabs", () => {
    expect(isPattern(3, 6)).toBe(true);
    expect(isPattern(3, 7)).toBe(false);
    expect(isPattern(2, 2)).toBe(false);
  });

  it("flags a failing indexer, keeps a healthy one unflagged and ignores old and private grabs", async () => {
    const ctx = await createSqliteTestDb();
    cleanups.push(() => ctx.cleanup());
    const db = ctx.handle.db;
    for (let i = 0; i < 3; i++) await grab(db, "bad", "failed");
    await grab(db, "bad", "imported");
    await grab(db, "ok", "failed");
    for (let i = 0; i < 4; i++) await grab(db, "ok", "imported");
    await grab(db, "old", "failed", "movie:1", 24 * 30);
    for (let i = 0; i < 3; i++) await grab(db, "private", "failed", "adult-scene:1");
    const result = await failurePatterns(db, { hidePrivate: true });
    expect(result.patterns.map((p) => [p.id, p.failed, p.total, p.flagged])).toEqual([
      ["bad", 3, 4, true],
      ["ok", 1, 5, false],
    ]);
    expect(result.patterns[0]!.latestReason).toMatch(/^reason /);
  });
});
