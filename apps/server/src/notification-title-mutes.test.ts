import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { buildApp } from "./app.js";
import { muteUntil } from "./routes/notificationRules.js";

describe("SN089 title mutes and SN090 digest preview", () => {
  let dir: string;
  let ctx: TestDbContext;
  let runtime: Runtime | undefined;
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  beforeEach(async () => {
    dir = mkdtempSync(path.join(tmpdir(), "mediarr-mutes-"));
    ctx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await runtime?.stop();
    runtime = undefined;
    await app?.close();
    app = undefined;
    await ctx.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });

  it("computes the end of a timed mute and keeps a permanent one open", () => {
    expect(muteUntil(30, new Date("2026-11-10T00:00:00.000Z"))).toBe("2026-12-10T00:00:00.000Z");
    expect(muteUntil(null, new Date())).toBeNull();
  });

  async function boot() {
    const loaded = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: path.join(dir, "config") });
    runtime = createRuntime(ctx.handle.db, { appConfig: loaded, dataDir: loaded.dataDir });
    app = await buildApp({ config: loaded, dbHandle: ctx.handle, runtime, webDistDir: path.join(dir, "no-dist") });
    await app.ready();
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "mute-admin", password: "synthetic-correct-horse-battery" },
    });
    expect(setup.statusCode, setup.body).toBe(200);
    const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
    return (method: "GET" | "POST" | "DELETE", url: string, payload?: unknown) =>
      app!.inject({ method, url: `/api/v1${url}`, headers: { cookie }, ...(payload ? { payload } : {}) });
  }

  async function seed() {
    const db = ctx.handle.db;
    const targetId = randomUUID();
    await db
      .insertInto("notification_targets")
      .values({
        id: targetId, kind: "webhook", name: "Hook", settings: "{}", events: JSON.stringify(["*"]), enabled: 1,
        created_at: nowIso(), updated_at: nowIso(), health: "unknown", last_success_at: null, last_failure_at: null,
        last_error: null, consecutive_failures: 0,
      } as never)
      .execute();
    const ruleId = randomUUID();
    await db
      .insertInto("notification_rules")
      .values({
        id: ruleId, target_id: targetId, name: "Daily", enabled: 1, priority: 1, event_classes: "[]", min_severity: "info",
        domains: "[]", user_id: null, quiet_hours: null, quiet_hours_bypass_critical: 1, group_window_seconds: 0, digest: 1,
        created_at: nowIso(), updated_at: nowIso(),
      })
      .execute();
    const incident = (ref: string, title: string, privacy: string | null, at = nowIso()) => ({
      id: randomUUID(), fingerprint: randomUUID(), rule_id: ruleId, target_id: targetId, event_class: "IMPORT_COMPLETED",
      severity: "info", domain: "series", resource_ref: ref, title, detail: null, occurrences: 2, first_seen_at: at,
      last_seen_at: at, delivered_at: null, digest_pending: 1, deferred_until: null, correlation_id: null, privacy_scope: privacy,
    });
    const open = incident("series:s1", "Severance", null);
    const hidden = incident("adult-scene:x1", "Private", "adult");
    const old = incident("movie:m1", "Old news", null, "2026-01-01T00:00:00.000Z");
    await db.insertInto("notification_incidents").values([open, hidden, old]).execute();
    return { ruleId, open, hidden };
  }

  it("mutes a visible incident's title, stays blocked in Observe and can be lifted", async () => {
    const call = await boot();
    const { open, hidden } = await seed();

    await runtime!.mode.setObserve(true);
    const denied = await call("POST", "/notifications/mutes", { incidentId: open.id, days: 30 });
    expect(denied.statusCode, denied.body).not.toBe(201);
    expect(await ctx.handle.db.selectFrom("notification_title_mutes").selectAll().execute()).toEqual([]);
    await runtime!.mode.setObserve(false);

    // a privacy-scoped incident is not visible outside the adult scope, so it cannot be muted
    expect((await call("POST", "/notifications/mutes", { incidentId: hidden.id, days: null })).statusCode).toBe(404);

    const created = await call("POST", "/notifications/mutes", { incidentId: open.id, days: 30 });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json().resourceRef).toBe("series:s1");
    const forever = await call("POST", "/notifications/mutes", { incidentId: open.id, days: null });
    expect(forever.statusCode).toBe(200);
    expect(forever.json().id).toBe(created.json().id);

    const listed = (await call("GET", "/notifications/mutes")).json().mutes;
    expect(listed).toEqual([expect.objectContaining({ resourceRef: "series:s1", title: "Severance", mutedUntil: null })]);

    const lifted = await call("DELETE", `/notifications/mutes/${created.json().id}`);
    expect(lifted.statusCode, lifted.body).toBe(200);
    expect((await call("GET", "/notifications/mutes")).json().mutes).toEqual([]);
  });

  it("previews the last day's digest from the rule's real, visible incidents", async () => {
    const call = await boot();
    const { ruleId } = await seed();
    const response = await call("GET", `/notifications/rules/${ruleId}/digest-preview`);
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json();
    expect(body.digestEnabled).toBe(true);
    // only the visible incident from the last 24 hours: not the private one, not the old one
    expect(body.preview.totalIncidents).toBe(1);
    expect(body.preview.lines.map((line: { title: string }) => line.title)).toEqual(["Severance"]);
    expect(body.preview.body).not.toContain("Private");
    expect((await call("GET", "/notifications/rules/nope/digest-preview")).statusCode).toBe(404);
  });
});
