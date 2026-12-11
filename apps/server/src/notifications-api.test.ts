import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

/**
 * Notification Intelligence at the API boundary (§5/§7).
 *
 * The properties worth protecting here are not "the CRUD works": they are that a new target still
 * receives events (the silent-stop failure mode), that a secret webhook URL never leaves the server,
 * that a non-admin cannot read or reshape routing, and that the external test delivery is denied by
 * the SERVER under Observe rather than merely greyed out in the UI.
 */

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let viewerCookie: string;
let targetId: string;

const SECRET_URL = "https://hooks.example.test/services/SUPER-SECRET-PATH";

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-notifications-api-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, {
    pollMs: 25,
    dataDir: tmp,
    masterKey: "notification-api-master-key-32-ch!",
  });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();

  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;

  await createUser(dbCtx.handle.db, {
    username: "viewer",
    password: "correct-horse-viewer",
    role: "user",
  });
  const login = await app.inject({
    method: "POST",
    url: "/api/v1/auth/login",
    payload: { username: "viewer", password: "correct-horse-viewer" },
  });
  viewerCookie = `mediarr_session=${login.cookies.find((c) => c.name === "mediarr_session")!.value}`;

  const created = await app.inject({
    method: "POST",
    url: "/api/v1/notifications/targets",
    headers: { cookie },
    payload: {
      kind: "webhook",
      name: "Ops webhook",
      settings: { url: SECRET_URL },
      events: ["*"],
    },
  });
  expect(created.statusCode).toBe(201);
  targetId = created.json<{ id: string }>().id;
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("notification routing API", () => {
  it("gives a brand-new target a default rule so it is never silently unreachable", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/notifications/rules",
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    const mine = res
      .json<{ rules: { targetId: string; eventClasses: string[]; enabled: boolean }[] }>()
      .rules.filter((r) => r.targetId === targetId);
    expect(mine).toHaveLength(1);
    // permissive by default: an operator narrows it, they do not have to discover it
    expect(mine[0]!.enabled).toBe(true);
    expect(mine[0]!.eventClasses).toEqual([]);
  });

  it("publishes the event taxonomy so the UI never hardcodes the class list", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/notifications/event-classes",
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json<{ classes: { id: string; severity: string; meaning: string }[] }>();
    expect(body.classes.length).toBeGreaterThan(10);
    const suspicious = body.classes.find((c) => c.id === "SUSPICIOUS_PAYLOAD");
    expect(suspicious?.severity).toBe("critical");
    // every class carries a human explanation — an event list nobody can interpret is not a control
    expect(body.classes.every((c) => c.meaning.length > 0)).toBe(true);
  });

  it("round-trips a narrowed rule", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/v1/notifications/rules",
      headers: { cookie },
      payload: {
        targetId,
        name: "Only the bad news",
        eventClasses: ["SUSPICIOUS_PAYLOAD", "IMPORT_FAILED"],
        minSeverity: "warning",
        domains: ["series"],
        quietHours: "23:00-07:00",
        groupWindowSeconds: 900,
      },
    });
    expect(created.statusCode).toBe(201);
    const id = created.json<{ id: string }>().id;

    const patched = await app.inject({
      method: "PUT",
      url: `/api/v1/notifications/rules/${id}`,
      headers: { cookie },
      payload: { minSeverity: "critical", digest: true },
    });
    expect(patched.statusCode).toBe(200);

    const list = await app.inject({
      method: "GET",
      url: "/api/v1/notifications/rules",
      headers: { cookie },
    });
    const rules = list.json<{
      rules: {
        id: string;
        minSeverity: string;
        digest: boolean;
        domains: string[];
        quietHours: string | null;
        groupWindowSeconds: number;
      }[];
    }>().rules;
    const found = rules.find((r) => r.id === id)!;
    expect(found.minSeverity).toBe("critical");
    expect(found.digest).toBe(true);
    // the untouched fields survive a partial update
    expect(found.domains).toEqual(["series"]);
    expect(found.quietHours).toBe("23:00-07:00");
    expect(found.groupWindowSeconds).toBe(900);

    const removed = await app.inject({
      method: "DELETE",
      url: `/api/v1/notifications/rules/${id}`,
      headers: { cookie },
    });
    expect(removed.statusCode).toBe(200);
  });

  it("refuses a rule pointed at a target that does not exist", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/notifications/rules",
      headers: { cookie },
      payload: { targetId: "no-such-target", name: "orphan" },
    });
    expect(res.statusCode).toBe(404);
  });

  it("rejects a malformed quiet-hours window instead of storing an unenforceable one", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/notifications/rules",
      headers: { cookie },
      payload: { targetId, name: "bad window", quietHours: "at night" },
    });
    expect(res.statusCode).toBe(400);
  });

  it("never returns the webhook secret to any client", async () => {
    await dbCtx.handle.db
      .updateTable("notification_targets")
      .set({
        last_error:
          "failed https://legacy:NOTIFICATION_ERROR_PASSWORD@example.invalid/?token=NOTIFICATION_ERROR_TOKEN",
      })
      .where("id", "=", targetId)
      .execute();
    const targets = await app.inject({
      method: "GET",
      url: "/api/v1/notifications/targets",
      headers: { cookie },
    });
    expect(targets.body).not.toContain("SUPER-SECRET-PATH");
    expect(targets.body).not.toContain("NOTIFICATION_ERROR_PASSWORD");
    expect(targets.body).not.toContain("NOTIFICATION_ERROR_TOKEN");
    const rules = await app.inject({
      method: "GET",
      url: "/api/v1/notifications/rules",
      headers: { cookie },
    });
    expect(rules.body).not.toContain("SUPER-SECRET-PATH");
    const incidents = await app.inject({
      method: "GET",
      url: "/api/v1/notifications/incidents",
      headers: { cookie },
    });
    expect(incidents.body).not.toContain("SUPER-SECRET-PATH");
  });

  it("reports delivery health so a dead channel is visible without waiting for silence", async () => {
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/notifications/targets",
      headers: { cookie },
    });
    const body = res.json<{
      targets: {
        id: string;
        health: string;
        consecutiveFailures: number;
        lastSuccessAt: string | null;
      }[];
    }>();
    const found = body.targets.find((t) => t.id === targetId)!;
    expect(found.health).toBe("unknown");
    expect(found.consecutiveFailures).toBe(0);
    expect(found.lastSuccessAt).toBeNull();
  });

  it("ST087: pauses a target after five failures in a row and resumes it on request", async () => {
    for (let i = 0; i < 5; i++)
      await runtime.notificationRouter.recordDelivery(targetId, { ok: false, error: "down" });
    const list = async () =>
      (
        await app.inject({ method: "GET", url: "/api/v1/notifications/targets", headers: { cookie } })
      )
        .json<{ targets: { id: string; pausedAt: string | null; pauseAfterFailures: number; consecutiveFailures: number }[] }>()
        .targets.find((t) => t.id === targetId)!;
    const paused = await list();
    expect(paused.pauseAfterFailures).toBe(5);
    expect(paused.pausedAt).not.toBeNull();
    // a sixth failure keeps the original pause moment
    const sixth = await runtime.notificationRouter.recordDelivery(targetId, { ok: false, error: "down" });
    expect(sixth.pausedNow).toBeUndefined();
    expect((await list()).pausedAt).toBe(paused.pausedAt);

    const viewer = await app.inject({
      method: "POST",
      url: `/api/v1/notifications/targets/${targetId}/resume`,
      headers: { cookie: viewerCookie },
    });
    expect(viewer.statusCode).toBe(403);
    const resumed = await app.inject({
      method: "POST",
      url: `/api/v1/notifications/targets/${targetId}/resume`,
      headers: { cookie },
    });
    expect(resumed.statusCode).toBe(200);
    const after = await list();
    expect(after.pausedAt).toBeNull();
    expect(after.consecutiveFailures).toBe(0);
    const missing = await app.inject({
      method: "POST",
      url: "/api/v1/notifications/targets/00000000-0000-4000-8000-000000000000/resume",
      headers: { cookie },
    });
    expect(missing.statusCode).toBe(404);
  });

  it("ST084: says honestly when there is no real event to replay", async () => {
    const res = await app.inject({
      method: "POST",
      url: `/api/v1/notifications/targets/${targetId}/test?source=latest`,
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ ok: false, noRealEvent: true });
  });

  it("keeps routing configuration admin-only", async () => {
    for (const [method, url, payload] of [
      ["GET", "/api/v1/notifications/rules", undefined],
      ["GET", "/api/v1/notifications/event-classes", undefined],
      ["GET", "/api/v1/notifications/incidents", undefined],
      ["POST", "/api/v1/notifications/rules", { targetId, name: "sneaky" }],
    ] as const) {
      const res = await app.inject({
        method,
        url,
        headers: { cookie: viewerCookie },
        ...(payload ? { payload } : {}),
      });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
    }
  });

  it("denies external test delivery server-side under SHADOW_OBSERVE", async () => {
    await app.inject({
      method: "PUT",
      url: "/api/v1/operations/observe",
      headers: { cookie },
      payload: { enabled: true },
    });
    try {
      const res = await app.inject({
        method: "POST",
        url: `/api/v1/notifications/targets/${targetId}/test`,
        headers: { cookie },
      });
      // The UI disables the button, but the guarantee lives here: the server refuses regardless.
      expect(res.statusCode).toBeGreaterThanOrEqual(400);
      expect(res.body).not.toContain("SUPER-SECRET-PATH");
    } finally {
      await app.inject({
        method: "PUT",
        url: "/api/v1/operations/observe",
        headers: { cookie },
        payload: { enabled: false },
      });
    }
  });
  it("lists outbound deliveries and gates retry/resend on the runtime mode", async () => {
    const id = await runtime.outbox.enqueue("delivery-history-test", { title: "History item" });
    await dbCtx.handle.db
      .updateTable("outbox")
      .set({ status: "dead", attempt: 5, last_error: "endpoint down" })
      .where("id", "=", id)
      .execute();
    const listed = await app.inject({
      url: "/api/v1/notifications/deliveries?status=dead",
      headers: { cookie },
    });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json().deliveries).toEqual(
      expect.arrayContaining([expect.objectContaining({ id, summary: "History item" })])
    );
    const viewer = await app.inject({
      url: "/api/v1/notifications/deliveries",
      headers: { cookie: viewerCookie },
    });
    expect(viewer.statusCode).toBe(403);

    await runtime.mode.setObserve(true);
    const denied = await app.inject({
      method: "POST",
      url: `/api/v1/notifications/deliveries/${id}/retry`,
      headers: { cookie },
    });
    expect(denied.statusCode).toBe(503);
    await runtime.mode.setObserve(false);
    const retried = await app.inject({
      method: "POST",
      url: `/api/v1/notifications/deliveries/${id}/retry`,
      headers: { cookie },
    });
    expect(retried.statusCode, retried.body).toBe(200);
    const again = await app.inject({
      method: "POST",
      url: `/api/v1/notifications/deliveries/${id}/retry`,
      headers: { cookie },
    });
    expect(again.statusCode).toBe(409);
    const resend = await app.inject({
      method: "POST",
      url: `/api/v1/notifications/deliveries/${id}/resend`,
      headers: { cookie },
    });
    expect(resend.statusCode).toBe(409); // pending again, not yet delivered or dead
  });
});
