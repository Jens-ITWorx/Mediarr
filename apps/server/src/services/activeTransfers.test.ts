import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { Db, GrabsTable } from "@mediarr/database";
import { activeTransfersByRef, episodeActiveTransfers } from "./activeTransfers.js";

let ctx: TestDbContext;
let db: Db;

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  db = ctx.handle.db;
});
afterEach(async () => {
  await ctx.cleanup();
});

let n = 0;
async function grab(over: Partial<GrabsTable>): Promise<void> {
  n += 1;
  await db
    .insertInto("grabs")
    .values({
      id: `grab-${n}`,
      release_title: `Release ${n}`,
      resource_ref: over.resource_ref ?? "movie:m1",
      indexer_id: null,
      download_client_id: null,
      external_client_job_id: null,
      status: over.status ?? "downloading",
      grabbed_at: over.grabbed_at ?? "2026-11-01T10:00:00.000Z",
      completed_at: null,
      import_plan_id: null,
      correlation_id: `corr-${n}`,
      stall_strikes: 0,
      last_progress: over.last_progress ?? null,
      last_progress_at: null,
      failure_reason: null,
      output_path: null,
      representation_slot: null,
      representation_slot_id: null,
      representation_slot_key: null,
      idempotency_key: `key-${n}`,
    })
    .execute();
}

describe("active transfers", () => {
  it("returns the newest still-moving grab per ref and ignores finished ones", async () => {
    await grab({ resource_ref: "movie:m1", status: "sent", grabbed_at: "2026-11-01T10:00:00.000Z" });
    await grab({
      resource_ref: "movie:m1",
      status: "downloading",
      last_progress: 0.45,
      grabbed_at: "2026-11-02T10:00:00.000Z",
    });
    await grab({ resource_ref: "movie:m2", status: "imported" });
    await grab({ resource_ref: "movie:m3", status: "failed" });
    const map = await activeTransfersByRef(db, ["movie:m1", "movie:m2", "movie:m3"]);
    expect(map.get("movie:m1")).toEqual({ status: "downloading", progress: 0.45 });
    expect(map.has("movie:m2")).toBe(false);
    expect(map.has("movie:m3")).toBe(false);
  });

  it("covers a season's episodes with a pack grab unless the episode has its own", async () => {
    await grab({ resource_ref: "season:s1:1", status: "sent" });
    await grab({ resource_ref: "episode:e2", status: "downloading", last_progress: 0.5 });
    const map = await episodeActiveTransfers(db, "s1", [
      { seasonNumber: 1, episodes: [{ identityId: "e1" }, { identityId: "e2" }] },
      { seasonNumber: 2, episodes: [{ identityId: "e3" }] },
    ]);
    expect(map.get("e1")).toEqual({ status: "sent", progress: null });
    expect(map.get("e2")).toEqual({ status: "downloading", progress: 0.5 });
    expect(map.has("e3")).toBe(false);
  });
});
