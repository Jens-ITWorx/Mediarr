import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let baseUrl: string;

async function waitFor(cond: () => Promise<boolean>, timeoutMs = 8000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await cond()) return;
    await sleep(25);
  }
  throw new Error("condition not met in time");
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-obs-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25 });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await runtime.start();
  await app.listen({ host: "127.0.0.1", port: 0 });
  const address = app.server.address();
  baseUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;

  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "observability-test" },
  });
  const c = setup.cookies.find((c) => c.name === "mediarr_session")!;
  cookie = `mediarr_session=${c.value}`;
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("jobs API", () => {
  it("lists, fetches and cancels jobs with the API contract", async () => {
    const jobId = await runtime.engine.enqueue("no-handler-yet", { a: 1 }, {
      resourceRef: "movie:test",
    });

    const list = await app.inject({
      method: "GET",
      url: "/api/v1/jobs?status=queued",
      headers: { cookie },
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().jobs.some((j: { id: string }) => j.id === jobId)).toBe(true);

    const one = await app.inject({ method: "GET", url: `/api/v1/jobs/${jobId}`, headers: { cookie } });
    expect(one.statusCode).toBe(200);
    expect(one.json().resourceRef).toBe("movie:test");

    const cancel = await app.inject({
      method: "POST",
      url: `/api/v1/jobs/${jobId}/cancel`,
      headers: { cookie },
    });
    expect(cancel.statusCode).toBe(200);
    const after = await app.inject({ method: "GET", url: `/api/v1/jobs/${jobId}`, headers: { cookie } });
    expect(after.json().status).toBe("cancelled");

    const missing = await app.inject({ method: "GET", url: "/api/v1/jobs/nope", headers: { cookie } });
    expect(missing.statusCode).toBe(404);
  });

  it("requires auth for jobs and events", async () => {
    expect((await app.inject({ method: "GET", url: "/api/v1/jobs" })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/v1/events" })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: "/api/v1/system/metrics" })).statusCode).toBe(401);
  });
});

describe("sessions-cleanup vertical slice", () => {
  it("runs the real scheduled workflow end to end: expired session removed + event emitted", async () => {
    // plant an expired session directly
    await dbCtx.handle.db
      .insertInto("sessions")
      .values({
        token_hash: "e".repeat(64),
        user_id: (await dbCtx.handle.db.selectFrom("users").select("id").executeTakeFirstOrThrow()).id,
        created_at: "2020-01-01T00:00:00.000Z",
        expires_at: "2020-01-02T00:00:00.000Z",
        last_seen_at: "2020-01-01T00:00:00.000Z",
        mfa_verified_at: null,
        ip: null,
        user_agent: null,
      })
      .execute();

    const jobId = await runtime.engine.enqueue("sessions.cleanup", null);
    await waitFor(async () => (await runtime.engine.get(jobId))?.status === "succeeded");

    const job = (await runtime.engine.get(jobId))!;
    expect(JSON.parse(job.result!)).toEqual({ removed: 1 });

    const gone = await dbCtx.handle.db
      .selectFrom("sessions")
      .selectAll()
      .where("token_hash", "=", "e".repeat(64))
      .executeTakeFirst();
    expect(gone).toBeUndefined();

    // the event trace links back to the job via correlation id — no log archaeology
    const events = await app.inject({
      method: "GET",
      url: `/api/v1/events?correlationId=${job.correlation_id}`,
      headers: { cookie },
    });
    expect(events.json().events).toHaveLength(1);
    expect(events.json().events[0].type).toBe("sessions.cleaned");
    expect(events.json().events[0].jobId).toBe(jobId);
  });

  it("registered the durable schedule", async () => {
    const schedule = await dbCtx.handle.db
      .selectFrom("job_schedules")
      .selectAll()
      .where("name", "=", "sessions-cleanup")
      .executeTakeFirstOrThrow();
    expect(schedule.enabled).toBe(1);
    expect(schedule.next_run_at > nowIso()).toBe(true); // no boot storm
  });
});

describe("SSE stream", () => {
  it("streams live job changes to a connected client", async () => {
    const controller = new AbortController();
    const res = await fetch(`${baseUrl}/api/v1/events/stream`, {
      headers: { cookie },
      signal: controller.signal,
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    // ALWAYS abort the live SSE connection, even if an assertion/enqueue throws mid-test: a leaked
    // event-stream keeps the server's response open, which stalls app.close() and leaves the booted
    // runtime's poller churning the shared DB — degrading create/drop for other files in the lane.
    try {
      const jobId = await runtime.engine.enqueue("sse-test-job", null);
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && !buffer.includes(jobId)) {
        const race = await Promise.race([reader.read(), sleep(500).then(() => null)]);
        if (race && !race.done && race.value) buffer += decoder.decode(race.value, { stream: true });
      }
      expect(buffer).toContain("event: job");
      expect(buffer).toContain(jobId);
    } finally {
      await reader.cancel().catch(() => undefined);
      controller.abort();
    }
  });
});

describe("metrics", () => {
  it("serves Prometheus metrics with job transitions and http histograms", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/system/metrics", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("mediarr_http_request_duration_seconds");
    expect(res.body).toContain("mediarr_job_transitions_total");
    expect(res.body).toContain("process_cpu_user_seconds_total");
  });

  it("D5: is admin-only and folds every adult job type, event type and route into one label", async () => {
    await runtime.engine.enqueue("adult.metrics-fixture", null, {
      runAt: new Date(Date.now() + 3_600_000).toISOString(),
    });
    await runtime.events.append("adult.metrics_fixture_event", { payload: {} });
    await app.inject({ method: "GET", url: "/api/v1/adult/studios", headers: { cookie } });
    await app.inject({ method: "GET", url: "/api/v1/adult/settings", headers: { cookie } });

    const res = await app.inject({ method: "GET", url: "/api/v1/system/metrics", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    expect(res.body).not.toMatch(/adult/i);
    expect(res.body).toMatch(/mediarr_job_transitions_total\{type="private"/);
    expect(res.body).toMatch(/mediarr_events_total\{type="private"\}/);

    await createUser(dbCtx.handle.db, { username: "metrics-viewer", password: "observability-viewer", role: "user" });
    await createUser(dbCtx.handle.db, { username: "metrics-operator", password: "observability-viewer", role: "operator" });
    for (const username of ["metrics-viewer", "metrics-operator"]) {
      const login = await app.inject({
        method: "POST",
        url: "/api/v1/auth/login",
        payload: { username, password: "observability-viewer" },
      });
      expect(login.statusCode).toBe(200);
      const other = `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`;
      const denied = await app.inject({ method: "GET", url: "/api/v1/system/metrics", headers: { cookie: other } });
      expect(denied.statusCode).toBe(403);
      expect(denied.body).not.toContain("mediarr_job_transitions_total");
    }
  });
});
