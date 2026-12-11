import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";
import { issueToken } from "./services/tokens.js";
import { JobEngine } from "@mediarr/jobs";

describe("Seerr owns consumer requests; Mediarr retains operator accounts and calendar", () => {
  let context: Awaited<ReturnType<typeof createSqliteTestDb>>;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let runtime: ReturnType<typeof createRuntime>;
  let directory: string;
  let cookie: string;
  let userId: string;
  beforeAll(async () => {
    directory = mkdtempSync(path.join(tmpdir(), "mediarr-scope-"));
    context = await createSqliteTestDb();
    runtime = createRuntime(context.handle.db, { pollMs: 10_000, dataDir: directory });
    app = await buildApp({
      config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_LOG_LEVEL: "error" }),
      dbHandle: context.handle, runtime, webDistDir: path.join(directory, "no-dist"),
    });
    const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" } });
    expect(setup.statusCode, setup.body).toBe(200);
    cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
    userId = (await context.handle.db.selectFrom("users").select("id").executeTakeFirstOrThrow()).id;
  });
  afterAll(async () => {
    await app?.close();
    await runtime?.stop();
    await context?.cleanup();
    if (directory) rmSync(directory, { recursive: true, force: true });
  });

  it.each([
    ["GET", "/api/v1/requests"], ["POST", "/api/v1/requests"],
    ["GET", "/api/v1/requests/search"], ["POST", "/api/v1/requests/unknown/approve"],
    ["POST", "/api/v1/requests/unknown/decline"],
    ["POST", "/api/v1/calendar/personal-feed-token"],
    ["POST", "/api/v1/calendar/personal-feed-token/revoke"],
  ] as const)("does not expose %s %s", async (method, url) => {
    const response = await app.inject({ method, url, headers: { cookie } });
    expect(response.statusCode, response.body).toBe(404);
  });

  it("keeps admin accounts without request policies", async () => {
    const response = await app.inject({ url: "/api/v1/admin/users", headers: { cookie } });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain("admin");
    expect(response.body).not.toContain("requestPolicies");
  });

  it("accepts normal calendar tokens and rejects household-only tokens", async () => {
    const normal = await issueToken(context.handle.db, { userId, name: "normal", scopes: ["calendar-feed"] });
    const personal = await issueToken(context.handle.db, { userId, name: "legacy-personal", scopes: ["calendar-feed"] });
    await context.handle.db.updateTable("api_tokens").set({ scopes: JSON.stringify(["calendar-feed:personal"]) })
      .where("id", "=", personal.id).execute();
    const response = await app.inject({ url: `/feeds/calendar.ics?token=${normal.raw}` });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.body).toContain("BEGIN:VCALENDAR");
    expect((await app.inject({ url: `/feeds/calendar.ics?token=${personal.raw}` })).statusCode).toBe(401);
    const retired = await app.inject({ url: `/feeds/calendar.ics?token=${normal.raw}&mine=1` });
    expect(retired.statusCode).toBe(400);
    expect(retired.json().code).toBe("VALIDATION_FAILED");
  });

  it("retires branch-era household work at startup without sending it or deleting history", async () => {
    await runtime.scheduler.define("requests-sweep", "requests.sweep", { kind: "interval", everyMs: 600_000 });
    const fixtureEngine = new JobEngine(context.handle.db);
    const job = await fixtureEngine.enqueue("requests.sweep", null);
    const outbox = await runtime.outbox.enqueue("request-ready", { requestId: "legacy" });
    await runtime.start();
    await runtime.stop();
    const schedule = await context.handle.db.selectFrom("job_schedules").selectAll().where("name", "=", "requests-sweep").executeTakeFirstOrThrow();
    expect(schedule.enabled).toBe(0);
    expect((await runtime.engine.get(job))?.status).toBe("cancelled");
    const notification = await context.handle.db.selectFrom("outbox").selectAll().where("id", "=", outbox).executeTakeFirstOrThrow();
    expect(notification.status).toBe("dead");
    expect(notification.attempt).toBe(0);
    expect(notification.delivered_at).toBeNull();
  });
});
