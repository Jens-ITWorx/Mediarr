import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { unpackFailures } from "./routes/recovery.js";

describe("OP107 unpack failures", () => {
  let ctx: TestDbContext;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  const grab = (id: string, status: "completed" | "imported") =>
    ctx.handle.db
      .insertInto("grabs")
      .values({
        id, release_title: `Release.${id}`, resource_ref: "movie:m", indexer_id: null, download_client_id: null,
        external_client_job_id: null, status, grabbed_at: "2026-11-01T09:00:00.000Z", completed_at: null,
        import_plan_id: null, correlation_id: `c-${id}`, stall_strikes: 0, last_progress: null,
        last_progress_at: null, failure_reason: null, output_path: null, representation_slot: null,
        representation_slot_id: null, representation_slot_key: null, idempotency_key: id,
      })
      .execute();
  const unpack = (id: string, grabId: string, status: "failed" | "needs_review" | "imported", updatedAt: string) =>
    ctx.handle.db
      .insertInto("unpack_operations")
      .values({
        id, grab_id: grabId, source_path: `/downloads/${grabId}`, source_identity: "x", staging_path: null, status,
        device_id: null, volume_root: null, reserved_bytes: 0, archive_count: 3, entry_count: 0, extracted_bytes: 0,
        manifest: null, error: status === "imported" ? null : "CRC error", created_at: updatedAt, updated_at: updatedAt,
        completed_at: updatedAt, released_at: updatedAt,
      })
      .execute();

  it("lists the latest failed or review-bound unpack of each download that is not imported", async () => {
    await grab("g-failed", "completed");
    await unpack("u1", "g-failed", "failed", "2026-11-02T10:00:00.000Z");
    await grab("g-review", "completed");
    await unpack("u2", "g-review", "needs_review", "2026-11-02T11:00:00.000Z");
    await grab("g-recovered", "completed");
    // one operation per download; a later successful retry leaves it imported
    await unpack("u4", "g-recovered", "imported", "2026-11-02T12:00:00.000Z");
    await grab("g-imported", "imported");
    await unpack("u5", "g-imported", "failed", "2026-11-02T13:00:00.000Z");
    const rows = await unpackFailures(ctx.handle.db);
    expect(rows.map((row) => [row.grab_id, row.status])).toEqual([
      ["g-review", "needs_review"],
      ["g-failed", "failed"],
    ]);
    expect((await unpackFailures(ctx.handle.db, "g-failed")).map((row) => row.id)).toEqual(["u1"]);
  });
});
