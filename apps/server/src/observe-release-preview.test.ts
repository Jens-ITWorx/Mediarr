import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { registerPrivateCorrelation } from "./services/adultScope.js";
import { createUser } from "./services/users.js";
import {
  RELEASE_PREVIEW_MAX_GROUPS,
  observeReleasePreview,
  type HuntPreviewer,
} from "./services/observeReleasePreview.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let viewerCookie: string;

const HOUR = 60 * 60 * 1000;
const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const ahead = (ms: number) => new Date(Date.now() + ms).toISOString();

async function insertJob(id: string, type: string, status: string, runAt: string, extra: { resourceRef?: string; correlationId?: string } = {}) {
  await dbCtx.handle.db
    .insertInto("jobs")
    .values({
      id,
      type,
      status: status as "queued",
      priority: 0,
      resource_ref: extra.resourceRef ?? null,
      payload: "{}",
      idempotency_key: null,
      attempt: 0,
      max_attempts: 3,
      backoff_base_ms: 1000,
      run_at: runAt,
      timeout_ms: null,
      queued_at: runAt,
      started_at: null,
      finished_at: null,
      lease_expires_at: null,
      heartbeat_at: null,
      worker_id: null,
      cancel_requested: 0,
      parent_job_id: null,
      progress_current: null,
      progress_total: null,
      progress_unit: null,
      phase: null,
      result: null,
      error: null,
      correlation_id: extra.correlationId ?? `corr-${id}`,
      workload: null,
      waiting_reason: null,
      execution_generation: 0,
    })
    .execute();
}

async function insertSchedule(name: string, jobType: string, enabled: number, nextRunAt: string) {
  const now = new Date().toISOString();
  await dbCtx.handle.db
    .insertInto("job_schedules")
    .values({
      name,
      job_type: jobType,
      schedule: JSON.stringify({ kind: "interval", everyMs: HOUR }),
      payload: "null",
      enabled,
      next_run_at: nextRunAt,
      last_enqueued_at: null,
      created_at: now,
      updated_at: now,
    })
    .execute();
}

async function insertGrab(id: string, status: string, completedAt: string | null, extra: { resourceRef?: string; correlationId?: string } = {}) {
  await dbCtx.handle.db
    .insertInto("grabs")
    .values({
      id,
      release_title: `Release ${id}`,
      resource_ref: extra.resourceRef ?? null,
      indexer_id: null,
      download_client_id: null,
      external_client_job_id: null,
      status: status as "completed",
      grabbed_at: ago(5 * HOUR),
      completed_at: completedAt,
      import_plan_id: null,
      correlation_id: extra.correlationId ?? `grab-${id}`,
      stall_strikes: null,
      last_progress: null,
      last_progress_at: null,
      failure_reason: null,
      output_path: null,
      representation_slot: null,
      representation_slot_id: null,
    } as never)
    .execute();
}

async function insertEvent(type: string, occurredAt: string, payload: Record<string, unknown>, resourceRef: string | null = null) {
  await dbCtx.handle.db
    .insertInto("events")
    .values({ id: crypto.randomUUID(), type, occurred_at: occurredAt, correlation_id: null, resource_ref: resourceRef, job_id: null, payload: JSON.stringify(payload) })
    .execute();
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-release-preview-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25 });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "release-preview-password" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  await createUser(dbCtx.handle.db, { username: "viewer", password: "viewer-long-password", role: "user" });
  const login = await app.inject({ method: "POST", url: "/api/v1/auth/login", payload: { username: "viewer", password: "viewer-long-password" } });
  viewerCookie = `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`;

  // Start from a known queue: the runtime may seed schedules of its own.
  await dbCtx.handle.db.deleteFrom("job_schedules").execute();
  await dbCtx.handle.db.deleteFrom("jobs").execute();

  await insertJob("j1", "library.scan", "queued", ago(2 * HOUR));
  await insertJob("j2", "library.scan", "queued", ahead(HOUR));
  await insertJob("j3", "import.grab", "queued", ago(HOUR));
  await insertJob("j4", "library.scan", "running", ago(HOUR));
  await insertJob("j5", "library.scan", "succeeded", ago(HOUR));
  await insertJob("j6", "adult.scan", "queued", ago(HOUR));
  await insertJob("j7", "library.enrich", "queued", ago(HOUR), { resourceRef: "adult-movie:1" });
  await registerPrivateCorrelation(dbCtx.handle.db, "private-job");
  await insertJob("j8", "library.enrich", "queued", ago(HOUR), { correlationId: "private-job" });

  await insertSchedule("rss", "rss.sync", 1, ahead(10 * 60 * 1000));
  await insertSchedule("hunt", "hunt.tick", 1, ahead(5 * 60 * 1000));
  await insertSchedule("scan-again", "library.scan", 1, ago(3 * HOUR));
  await insertSchedule("off", "lists.sync", 0, ahead(HOUR));
  await insertSchedule("adult", "adult.sync", 1, ahead(HOUR));

  await insertGrab("g1", "completed", ago(4 * HOUR));
  await insertGrab("g2", "completed", ago(HOUR));
  await insertGrab("g3", "downloading", null);
  await insertGrab("g4", "imported", ago(HOUR));
  await insertGrab("g5", "completed", ago(6 * HOUR), { resourceRef: "adult-movie:2" });

  await insertEvent("job.suppressed", ago(HOUR), { type: "rss.sync", effectClass: "ACQUISITION", reason: "observe", mode: "deny-all" });
  await insertEvent("import.suppressed", ago(HOUR), { reason: "observe", mode: "deny-all" }, "grab:g1");
  await insertEvent("job.suppressed", ago(30 * HOUR), { type: "library.scan", effectClass: "FILESYSTEM_WRITE", reason: "old" });
});

afterAll(async () => {
  await app.close();
  await runtime.stop();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

const noHunt: HuntPreviewer = { preview: async () => null };

describe("observeReleasePreview", () => {
  it("counts queued and scheduled jobs per type with the next due time, outside the privacy scope", async () => {
    const preview = await observeReleasePreview(dbCtx.handle.db, noHunt, { since: ago(24 * HOUR), hidePrivate: true });
    if (!preview.jobs.available) throw new Error("jobs unavailable");
    // running/succeeded jobs, adult job types, adult refs and private correlations are not counted
    expect(preview.jobs.queued).toBe(3);
    expect(preview.jobs.schedules).toBe(3);
    expect(preview.jobs.truncated).toBe(false);
    const scan = preview.jobs.groups.find((g) => g.jobType === "library.scan");
    expect(scan).toMatchObject({ queued: 2, schedules: 1 });
    // the earliest of the queued run times and the schedule's next run
    expect(Date.parse(scan!.nextDueAt!)).toBeLessThan(Date.now() - 2.5 * HOUR);
    expect(preview.jobs.groups[0]?.jobType).toBe("library.scan");
    expect(preview.jobs.groups.find((g) => g.jobType === "rss.sync")).toMatchObject({ queued: 0, schedules: 1 });
    expect(preview.jobs.groups.some((g) => g.jobType === "lists.sync")).toBe(false);
    expect(preview.jobs.groups.some((g) => g.jobType.startsWith("adult."))).toBe(false);
    expect(preview.jobs.groups.some((g) => g.jobType === "library.enrich")).toBe(false);
  });

  it("includes private work only inside the privacy scope", async () => {
    const preview = await observeReleasePreview(dbCtx.handle.db, noHunt, { since: ago(24 * HOUR), hidePrivate: false });
    if (!preview.jobs.available || !preview.imports.available) throw new Error("unavailable");
    expect(preview.jobs.queued).toBe(6);
    expect(preview.jobs.schedules).toBe(4);
    expect(preview.imports.waiting).toBe(3);
  });

  it("counts finished downloads waiting for import with the oldest", async () => {
    const preview = await observeReleasePreview(dbCtx.handle.db, noHunt, { since: ago(24 * HOUR), hidePrivate: true });
    if (!preview.imports.available) throw new Error("imports unavailable");
    expect(preview.imports.waiting).toBe(2);
    expect(preview.imports.truncated).toBe(false);
    expect(Date.parse(preview.imports.oldestCompletedAt!)).toBeLessThan(Date.now() - 3.5 * HOUR);
  });

  it("reuses the held-back count since the window start", async () => {
    const preview = await observeReleasePreview(dbCtx.handle.db, noHunt, { since: ago(24 * HOUR), hidePrivate: true });
    if (!preview.heldBack.available) throw new Error("held-back unavailable");
    expect(preview.heldBack.total).toBe(2);
    expect(preview.heldBack.groups.find((g) => g.kind === "import")?.count).toBe(1);
    const wider = await observeReleasePreview(dbCtx.handle.db, noHunt, { since: ago(48 * HOUR), hidePrivate: true });
    expect(wider.heldBack.available && wider.heldBack.total).toBe(3);
  });

  it("sums due wanted searches from the read-only Hunt simulation and flags truncation", async () => {
    const empty = await observeReleasePreview(dbCtx.handle.db, noHunt, { since: ago(HOUR), hidePrivate: true });
    expect(empty.wanted).toEqual({ available: true, dueNow: 0, activeCampaigns: 0, campaigns: [], truncated: false });

    const missing = await runtime.hunt.createCampaign({ name: "Missing movies", type: "missing", domain: "movie" });
    const cutoff = await runtime.hunt.createCampaign({ name: "Cutoff", type: "cutoff" });
    const calls: { id: string; limit: number | undefined }[] = [];
    const fake: HuntPreviewer = {
      preview: async (id, limit) => {
        calls.push({ id, limit });
        return {
          campaignId: id,
          campaign: { name: id === missing ? "Missing movies" : "Cutoff", type: id === missing ? "missing" : "cutoff", domain: id === missing ? "movie" : null, state: "active", batchSize: 5, cooldownHours: 24, maxQueueDepth: 10 },
          cursorAfter: null,
          wrapped: false,
          queueDepth: 0,
          queueBlocked: false,
          items: [],
          selected: [],
          counts: { inspected: 10, eligibleNow: id === missing ? 7 : 2, coolingDown: 3, selected: 2 },
          truncated: id === missing,
          reason: null,
        };
      },
    };
    const preview = await observeReleasePreview(dbCtx.handle.db, fake, { since: ago(HOUR), hidePrivate: true });
    if (!preview.wanted.available) throw new Error("wanted unavailable");
    expect(preview.wanted.dueNow).toBe(9);
    expect(preview.wanted.activeCampaigns).toBe(2);
    expect(preview.wanted.truncated).toBe(true);
    expect(preview.wanted.campaigns.map((c) => c.id).sort()).toEqual([missing, cutoff].sort());
    expect(calls.every((c) => typeof c.limit === "number" && c.limit <= 200)).toBe(true);

    // the real simulation needs a complete policy; without one the section is unavailable (never
    // 0), and either way nothing is searched
    const real = await observeReleasePreview(dbCtx.handle.db, runtime.hunt, { since: ago(HOUR), hidePrivate: true });
    expect(real.wanted).toEqual({ available: false });
    const attempts = await dbCtx.handle.db.selectFrom("search_attempts").select("id").execute();
    expect(attempts).toHaveLength(0);
    await dbCtx.handle.db.deleteFrom("campaigns").execute();
  });

  it("reports a section that cannot be read as unavailable, never as 0", async () => {
    const broken: HuntPreviewer = { preview: async () => { throw new Error("boom"); } };
    await runtime.hunt.createCampaign({ name: "One", type: "missing" });
    const preview = await observeReleasePreview(dbCtx.handle.db, broken, { since: ago(HOUR), hidePrivate: true });
    expect(preview.wanted).toEqual({ available: false });
    // the other sections still answer
    expect(preview.jobs.available).toBe(true);
    expect(preview.imports.available).toBe(true);
    await dbCtx.handle.db.deleteFrom("campaigns").execute();
  });

  it("lists at most the group bound and says so", async () => {
    for (let i = 0; i <= RELEASE_PREVIEW_MAX_GROUPS; i++) await insertJob(`bulk-${i}`, `bulk.type-${String(i).padStart(3, "0")}`, "queued", ago(HOUR));
    const preview = await observeReleasePreview(dbCtx.handle.db, noHunt, { since: ago(HOUR), hidePrivate: true });
    if (!preview.jobs.available) throw new Error("jobs unavailable");
    expect(preview.jobs.groups.length).toBeLessThanOrEqual(RELEASE_PREVIEW_MAX_GROUPS);
    expect(preview.jobs.truncated).toBe(true);
    // the total still counts every queued job
    expect(preview.jobs.queued).toBe(3 + RELEASE_PREVIEW_MAX_GROUPS + 1);
    await dbCtx.handle.db.deleteFrom("jobs").where("id", "like", "bulk-%").execute();
  });
});

describe("GET /operations/observe/release-preview", () => {
  it("answers an admin with every section", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/operations/observe/release-preview", headers: { cookie } });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body.jobs).toMatchObject({ available: true, queued: 3 });
    expect(body.imports).toMatchObject({ available: true, waiting: 2 });
    expect(body.heldBack).toMatchObject({ available: true, total: 2 });
    expect(body.wanted).toMatchObject({ available: true });
    expect(JSON.stringify(body)).not.toContain("adult");
  });

  it("accepts an explicit since", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/v1/operations/observe/release-preview?since=${encodeURIComponent(ago(48 * HOUR))}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().heldBack.total).toBe(3);
  });

  it("is admin-only", async () => {
    expect((await app.inject({ method: "GET", url: "/api/v1/operations/observe/release-preview" })).statusCode).toBe(401);
    expect(
      (await app.inject({ method: "GET", url: "/api/v1/operations/observe/release-preview", headers: { cookie: viewerCookie } })).statusCode
    ).toBe(403);
  });

  it("changes nothing", async () => {
    const before = await dbCtx.handle.db.selectFrom("jobs").select(["id", "status"]).orderBy("id").execute();
    const res = await app.inject({ method: "GET", url: "/api/v1/operations/observe/release-preview", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(await dbCtx.handle.db.selectFrom("jobs").select(["id", "status"]).orderBy("id").execute()).toEqual(before);
    const observe = await app.inject({ method: "GET", url: "/api/v1/operations/observe", headers: { cookie } });
    expect(observe.statusCode).toBe(200);
  });
});
