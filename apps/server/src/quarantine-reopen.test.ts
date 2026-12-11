import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { Quarantine } from "@mediarr/storage";
import { importedGrabs } from "./routes/recovery.js";

describe("OP122 take back a quarantine decision", () => {
  let ctx: TestDbContext;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  const item = (id: string, grabId: string | null) =>
    ctx.handle.db
      .insertInto("quarantine_items")
      .values({
        id, grab_id: grabId, original_path: `/downloads/${id}.mkv`, quarantine_path: `/q/${id}.mkv`, size_bytes: 1,
        device_id: "1", inode: id, reason: "denied-payload", classification: "SUSPICIOUS",
        evidence: "{}", quarantined_at: "2026-11-01T10:00:00.000Z", released_at: null, released_reason: null,
      })
      .execute();
  const grab = (id: string, status: "failed" | "imported", importPlanId: string | null = null) =>
    ctx.handle.db
      .insertInto("grabs")
      .values({
        id, release_title: id, resource_ref: "movie:m", indexer_id: null, download_client_id: null,
        external_client_job_id: null, status, grabbed_at: "2026-11-01T09:00:00.000Z", completed_at: null,
        import_plan_id: importPlanId, correlation_id: `c-${id}`, stall_strikes: 0, last_progress: null,
        last_progress_at: null, failure_reason: null, output_path: null, representation_slot: null,
        representation_slot_id: null, representation_slot_key: null, idempotency_key: id,
      })
      .execute();

  it("lists the decision and makes the item wait for a decision again", async () => {
    const quarantine = new Quarantine(ctx.handle.db, "/q");
    await item("q1", null);
    await quarantine.resolve("q1", "released", "operator decision");
    expect(await quarantine.list()).toHaveLength(0);
    const resolved = await quarantine.listResolved();
    expect(resolved.map((r) => [r.id, r.resolution])).toEqual([["q1", "released: operator decision"]]);
    expect(await quarantine.reopen("q1")).toBe(true);
    expect((await quarantine.list()).map((r) => r.id)).toEqual(["q1"]);
    // nothing left to take back
    expect(await quarantine.reopen("q1")).toBe(false);
  });

  it("treats an imported download, or one with an import plan, as final", async () => {
    await grab("g-failed", "failed");
    await grab("g-imported", "imported");
    expect([...(await importedGrabs(ctx.handle.db, ["g-failed", "g-imported", null]))]).toEqual(["g-imported"]);
  });
});
