import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { currentActorId, runAsActor, type Db } from "@mediarr/database";
import { JobEngine, Outbox, Scheduler } from "@mediarr/jobs";
import { ActivityProjection } from "./services/activity-projection.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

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

const query = { limit: 50, order: "desc" as const };
const asAdmin = { adult: false, actors: true };

async function insertGrab(id: string, correlation: string, actor: string | null = null) {
  await db
    .insertInto("grabs")
    .values({
      id,
      release_title: "Dune.Part.Two.2024.2160p",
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
      actor_user_id: actor,
    })
    .execute();
}

describe("SN098 who did it", () => {
  it("records the signed-in person on a job enqueued in their context, and the system otherwise", async () => {
    const jens = await createUser(db, { username: "jens", password: "a-long-password", role: "admin" });
    const manual = await runAsActor(jens.id, () =>
      runtime.engine.enqueue("test.manual", {}, { resourceRef: "movie:movie-1" })
    );
    const automatic = await runtime.engine.enqueue("test.auto", {}, { resourceRef: "movie:movie-2" });
    const rows = await db.selectFrom("jobs").select(["id", "actor_user_id"]).execute();
    expect(rows.find((r) => r.id === manual)?.actor_user_id).toBe(jens.id);
    expect(rows.find((r) => r.id === automatic)?.actor_user_id).toBeNull();

    const list = await activity.list("ACTIVE", query, asAdmin);
    const byId = new Map(list.items.map((item) => [item.id, item]));
    expect(byId.get(`job:${manual}`)?.actor).toEqual({ kind: "user", name: "jens" });
    expect(byId.get(`job:${automatic}`)?.actor).toEqual({ kind: "system", name: null });
  });

  it("a grab inherits the person who started the job it shares a correlation with", async () => {
    const mira = await createUser(db, { username: "mira", password: "a-long-password", role: "operator" });
    await runAsActor(mira.id, () =>
      runtime.engine.enqueue("test.search", {}, { correlationId: "corr-mira" })
    );
    await insertGrab("grab-mira", "corr-mira");
    await insertGrab("grab-rss", "corr-rss");
    const list = await activity.list("ACTIVE", query, asAdmin);
    const byId = new Map(list.items.map((item) => [item.id, item]));
    expect(byId.get("grab:grab-mira")?.actor).toEqual({ kind: "user", name: "mira" });
    expect(byId.get("grab:grab-rss")?.actor).toEqual({ kind: "system", name: null });
  });

  it("runs a handler in the job's own actor context, never in the context that woke the engine", async () => {
    const jens = await createUser(db, { username: "jens2", password: "a-long-password", role: "admin" });
    const seen: (string | null)[] = [];
    const engine = new JobEngine(db, { pollMs: 20 });
    engine.registerHandler("test.capture", async () => {
      seen.push(currentActorId());
      return null;
    });
    await engine.enqueue("test.capture", {});
    await runAsActor(jens.id, () => engine.enqueue("test.capture", {}));
    try {
      await runAsActor(jens.id, () => engine.start());
      const deadline = Date.now() + 5_000;
      while (seen.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    } finally {
      await engine.stop();
    }
    expect(seen.sort()).toEqual([jens.id, null].sort());
  });

  it("shows who did it to administrators only; others get no actor at all", async () => {
    const jens = await createUser(db, { username: "jens3", password: "a-long-password", role: "admin" });
    const job = await runAsActor(jens.id, () => runtime.engine.enqueue("test.private", {}));
    const viewer = await activity.list("ACTIVE", query, { adult: false });
    const item = viewer.items.find((entry) => entry.id === `job:${job}`);
    expect(item).toBeDefined();
    expect(item).not.toHaveProperty("actor");
    expect(JSON.stringify(viewer)).not.toContain("jens3");
    const detail = await activity.detail(`job:${job}`, { adult: false });
    expect(detail?.item).not.toHaveProperty("actor");
    const admin = await activity.detail(`job:${job}`, asAdmin);
    expect(admin?.item.actor).toEqual({ kind: "user", name: "jens3" });
  });

  it("runs scheduler and outbox ticks as the system, even when started from a signed-in context", async () => {
    const jens = await createUser(db, { username: "jens4", password: "a-long-password", role: "admin" });
    const engine = new JobEngine(db, { pollMs: 10_000 });
    const scheduler = new Scheduler(db, engine, 10_000);
    await scheduler.define("test-schedule", "test.scheduled", { kind: "interval", everyMs: 60_000 }, null, {
      runImmediately: true,
    });
    const outbox = new Outbox(db, { pollMs: 10_000 });
    const delivered: (string | null)[] = [];
    outbox.registerDeliverer("test-kind", async () => {
      delivered.push(currentActorId());
    });
    await outbox.enqueue("test-kind", { title: "x" });
    try {
      await runAsActor(jens.id, () => scheduler.start());
      await runAsActor(jens.id, () => outbox.start());
    } finally {
      await scheduler.stop();
      await outbox.stop();
    }
    const scheduled = await db
      .selectFrom("jobs")
      .select("actor_user_id")
      .where("type", "=", "test.scheduled")
      .execute();
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]!.actor_user_id).toBeNull();
    expect(delivered).toEqual([null]);
  });
});
