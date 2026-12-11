import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { EventLog } from "@mediarr/jobs";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import {
  HELD_BACK_DEFAULT_WINDOW_MS,
  HELD_BACK_MAX_WINDOW_MS,
  heldBackSince,
  summarizeHeldBackActions,
} from "./services/heldBackActions.js";
import { registerPrivateCorrelation } from "./services/adultScope.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

/** Inserts an event row with an exact timestamp (EventLog.append always stamps "now"). */
async function insertEvent(
  type: string,
  occurredAt: string,
  payload: Record<string, unknown>,
  extra: { resourceRef?: string; correlationId?: string } = {}
): Promise<void> {
  await dbCtx.handle.db
    .insertInto("events")
    .values({
      id: crypto.randomUUID(),
      type,
      occurred_at: occurredAt,
      correlation_id: extra.correlationId ?? null,
      resource_ref: extra.resourceRef ?? null,
      job_id: null,
      payload: JSON.stringify(payload),
    })
    .execute();
}

const ago = (ms: number) => new Date(Date.now() - ms).toISOString();
const HOUR = 60 * 60 * 1000;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-heldback-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25 });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "held-back-test-password" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;

  // Within the last 24 hours
  await insertEvent("job.suppressed", ago(3 * HOUR), { type: "library.scan", effectClass: "FILESYSTEM_WRITE", reason: "observe: older reason", mode: "deny-all" });
  await insertEvent("job.suppressed", ago(1 * HOUR), { type: "library.scan", effectClass: "FILESYSTEM_WRITE", reason: "observe: newest reason", mode: "deny-all" });
  await insertEvent("job.admission_denied", ago(2 * HOUR), { type: "library.scan", effectClass: "FILESYSTEM_WRITE", tier: "background", reason: "admission reason", mode: "deny-all" });
  await insertEvent("job.admission_denied", ago(2 * HOUR), { type: "search.wanted", effectClass: "ACQUISITION", reason: "safe mode", mode: "safe" });
  await insertEvent("acquire.suppressed", ago(4 * HOUR), { reason: "acquisition blocked by exclusion x (owner)" }, { resourceRef: "movie:1" });
  await insertEvent("import.suppressed", ago(5 * HOUR), { reason: "observe", mode: "deny-all" }, { resourceRef: "grab:1" });
  // An unrelated event type is never counted
  await insertEvent("job.failed", ago(1 * HOUR), { type: "library.scan" });
  // Older than the default window
  await insertEvent("job.suppressed", ago(30 * HOUR), { type: "library.scan", effectClass: "FILESYSTEM_WRITE", reason: "old", mode: "deny-all" });
  // Private: an adult resource, an adult job type and a private correlation
  await insertEvent("acquire.suppressed", ago(1 * HOUR), { reason: "adult" }, { resourceRef: "adult-movie:9" });
  await insertEvent("job.suppressed", ago(1 * HOUR), { type: "adult.scan", effectClass: "FILESYSTEM_WRITE", reason: "adult", mode: "deny-all" });
  await registerPrivateCorrelation(dbCtx.handle.db, "private-corr");
  await insertEvent("import.suppressed", ago(1 * HOUR), { reason: "private", mode: "deny-all" }, { correlationId: "private-corr" });
});

afterAll(async () => {
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("heldBackSince", () => {
  const now = new Date("2026-11-09T12:00:00.000Z");
  it("defaults to the last 24 hours for a missing or unparseable value", () => {
    const expected = new Date(now.getTime() - HELD_BACK_DEFAULT_WINDOW_MS).toISOString();
    expect(heldBackSince(undefined, now)).toBe(expected);
    expect(heldBackSince("not a date", now)).toBe(expected);
  });
  it("clamps to the maximum window and never into the future", () => {
    expect(heldBackSince("2000-01-01T00:00:00Z", now)).toBe(
      new Date(now.getTime() - HELD_BACK_MAX_WINDOW_MS).toISOString()
    );
    expect(heldBackSince("2030-01-01T00:00:00Z", now)).toBe(now.toISOString());
    expect(heldBackSince("2026-11-09T06:00:00Z", now)).toBe("2026-11-09T06:00:00.000Z");
  });
});

describe("summarizeHeldBackActions", () => {
  it("groups by job type and effect class with the latest reason and hides private events", async () => {
    const summary = await summarizeHeldBackActions(dbCtx.handle.db, { since: ago(24 * HOUR), hidePrivate: true });
    expect(summary.total).toBe(6);
    expect(summary.truncated).toBe(false);
    const scan = summary.groups.find((g) => g.jobType === "library.scan");
    // job.suppressed and job.admission_denied of one job type are one group
    expect(scan).toMatchObject({ kind: "job", effectClass: "FILESYSTEM_WRITE", count: 3, latestReason: "observe: newest reason", latestMode: "deny-all" });
    expect(summary.groups[0]?.jobType).toBe("library.scan");
    expect(summary.groups.find((g) => g.jobType === "search.wanted")).toMatchObject({ count: 1, effectClass: "ACQUISITION", latestMode: "safe" });
    expect(summary.groups.find((g) => g.kind === "acquire")).toMatchObject({ jobType: null, effectClass: "ACQUISITION", count: 1, latestReason: "acquisition blocked by exclusion x (owner)" });
    expect(summary.groups.find((g) => g.kind === "import")).toMatchObject({ jobType: "import.grab", count: 1 });
    expect(JSON.stringify(summary)).not.toContain("adult");
    expect(JSON.stringify(summary)).not.toContain("private");
  });

  it("counts private events only inside the privacy scope", async () => {
    const summary = await summarizeHeldBackActions(dbCtx.handle.db, { since: ago(24 * HOUR), hidePrivate: false });
    expect(summary.total).toBe(9);
    expect(summary.groups.find((g) => g.jobType === "adult.scan")?.count).toBe(1);
  });

  it("honours an older since", async () => {
    const summary = await summarizeHeldBackActions(dbCtx.handle.db, { since: ago(48 * HOUR), hidePrivate: true });
    expect(summary.groups.find((g) => g.jobType === "library.scan")?.count).toBe(4);
  });
});

describe("GET /events/held-back", () => {
  it("answers the default 24-hour window with the GET /events privacy scope", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/events/held-back", headers: { cookie } });
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as { since: string; total: number; groups: { jobType: string | null }[] };
    // the admin has no enabled adult scope, so private events stay hidden exactly as on GET /events
    expect(body.total).toBe(6);
    expect(Date.now() - Date.parse(body.since)).toBeGreaterThanOrEqual(HELD_BACK_DEFAULT_WINDOW_MS - 1000);
    expect(body.groups.some((g) => g.jobType === "adult.scan")).toBe(false);
    // what GET /events hides from this actor (adult refs, private correlations) is hidden here too
    for (const type of ["acquire.suppressed", "import.suppressed"]) {
      const events = await app.inject({ method: "GET", url: `/api/v1/events?type=${type}`, headers: { cookie } });
      const listed = (events.json() as { events: unknown[] }).events.length;
      const counted = body.groups
        .filter((g) => (type === "acquire.suppressed" ? g.jobType === null : g.jobType === "import.grab"))
        .reduce((sum, g) => sum + (g as unknown as { count: number }).count, 0);
      expect(counted, type).toBe(listed);
    }
  });

  it("accepts an explicit since", async () => {
    const res = await app.inject({
      method: "GET",
      url: `/api/v1/events/held-back?since=${encodeURIComponent(ago(48 * HOUR))}`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().total).toBe(7);
  });

  it("requires a session", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/events/held-back" });
    expect(res.statusCode).toBe(401);
  });

  it("counts an event appended through the event log", async () => {
    await new EventLog(dbCtx.handle.db).append("acquire.suppressed", { payload: { reason: "live append" } });
    const res = await app.inject({ method: "GET", url: "/api/v1/events/held-back", headers: { cookie } });
    expect(res.json().groups.find((g: { kind: string }) => g.kind === "acquire")).toMatchObject({ count: 2, latestReason: "live append" });
  });
});
