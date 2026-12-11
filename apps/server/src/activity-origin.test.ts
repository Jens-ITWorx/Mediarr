import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import type { Db } from "@mediarr/database";
import { ActivityProjection, grabOrigin } from "./services/activity-projection.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let ctx: TestDbContext;
let db: Db;
let runtime: Runtime;
let activity: ActivityProjection;

beforeEach(async () => {
  ctx = await createSqliteTestDb();
  db = ctx.handle.db;
  runtime = createRuntime(db);
  activity = new ActivityProjection(db, runtime);
});

afterEach(async () => {
  await runtime.stop();
  await ctx.cleanup();
});

async function insertGrab(id: string, correlation: string) {
  await db
    .insertInto("grabs")
    .values({
      id,
      release_title: `Release.${id}`,
      resource_ref: "movie:movie-1",
      indexer_id: null,
      download_client_id: null,
      external_client_job_id: null,
      status: "downloading",
      grabbed_at: "2026-11-06T10:00:00.000Z",
      completed_at: null,
      import_plan_id: null,
      correlation_id: correlation,
      stall_strikes: 0,
      last_progress: null,
      last_progress_at: null,
      failure_reason: null,
      output_path: null,
      representation_slot: null,
      representation_slot_id: null,
      representation_slot_key: null,
      idempotency_key: id,
    })
    .execute();
}

async function insertAttempt(correlation: string, trigger: "interactive" | "campaign" | "rss" | "auto", intent: object) {
  await db
    .insertInto("search_attempts")
    .values({
      id: `attempt-${correlation}`,
      intent: JSON.stringify(intent),
      intent_hash: correlation,
      trigger,
      resource_ref: "movie:movie-1",
      representation_slot: null,
      plan: "{}",
      dispatched_count: 1,
      skipped_count: 0,
      result_count: 1,
      group_count: 1,
      duration_ms: 10,
      outcome: "completed",
      started_at: "2026-11-06T09:59:00.000Z",
      correlation_id: correlation,
    })
    .execute();
}

describe("OP017 grab origin", () => {
  it("exposes unknown replacement history for an imported legacy video grab instead of guessing from its title", async () => {
    await insertGrab("g-legacy-import", "c-legacy-import");
    await db.updateTable("grabs").set({ status: "imported" }).where("id", "=", "g-legacy-import").execute();
    const detail = await activity.detail("grab:g-legacy-import");
    expect(detail?.item.replacementHistory).toEqual({ status: "unknown" });
  });
  it("derives manual, upgrade and automatic from the recorded search", () => {
    expect(grabOrigin("interactive", "{}")).toBe("manual");
    expect(grabOrigin("campaign", JSON.stringify({ currentQuality: "HDTV-720p" }))).toBe("upgrade");
    expect(grabOrigin("rss", JSON.stringify({ title: "Dune" }))).toBe("automatic");
    expect(grabOrigin("auto", "not json")).toBe("automatic");
  });

  it("puts the origin on each grab row and never guesses one without evidence", async () => {
    await insertGrab("g-manual", "c-manual");
    await insertAttempt("c-manual", "interactive", {});
    await insertGrab("g-upgrade", "c-upgrade");
    await insertAttempt("c-upgrade", "campaign", { currentQuality: "HDTV-720p" });
    await insertGrab("g-adopted", "c-adopted");
    const list = await activity.list("ACTIVE", { limit: 50, order: "desc" });
    const byId = new Map(list.items.map((item) => [item.id, item.origin]));
    expect(byId.get("grab:g-manual")).toBe("manual");
    expect(byId.get("grab:g-upgrade")).toBe("upgrade");
    expect(byId.get("grab:g-adopted")).toBe("recovery");
  });
});
