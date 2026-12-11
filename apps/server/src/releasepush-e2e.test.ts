import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { nowIso } from "@mediarr/database";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { issueToken } from "./services/tokens.js";

/** M32: Release Push ingress — scoped token, explainable accept/reject, dry-run, idempotency. */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let token: string;

const push = (body: unknown, headers: Record<string, string> = {}) => app.inject({ method: "POST", url: "/release-push", headers, payload: body as object });

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-rp-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 1000, dataDir: tmp, appConfig: { allowPrivateHosts: [] } });
  app = await buildApp({ config, dbHandle: dbCtx.handle, runtime, webDistDir: path.join(tmp, "no-dist") });
  await app.ready();
  const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;

  // seed a monitored movie + a release-push scoped token
  const userId = (await dbCtx.handle.db.selectFrom("users").select("id").executeTakeFirstOrThrow()).id;
  token = (await issueToken(dbCtx.handle.db, { userId, name: "autobrr", scopes: ["release-push"] })).raw;
  const now = nowIso();
  const mid = randomUUID();
  await dbCtx.handle.db.insertInto("media_identities").values({ id: mid, kind: "movie", created_at: now, updated_at: now }).execute();
  await dbCtx.handle.db.insertInto("movies").values({ identity_id: mid, title: "Dune", sort_title: "dune", year: 2021, status: "released", monitored: 1, monitor_policy: null, representation_profile_id: null, added_at: now, updated_at: now }).execute();
  // require UHD for this movie via the policy engine
  await runtime.policy.setFields({ scopeType: "entity", scopeId: mid }, { minResolution: 2160 });
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("release push ingress", () => {
  it("requires a scoped token", async () => {
    expect((await push({ source: "autobrr", title: "Dune 2021 2160p BluRay REMUX-X" })).statusCode).toBe(401);
  });

  it("rejects below the effective minimum with an explainable reason (not a bare 200)", async () => {
    const res = await push({ source: "autobrr", title: "Dune 2021 1080p BluRay x264-X" }, { authorization: `Bearer ${token}` });
    expect(res.statusCode).toBe(200);
    const b = res.json();
    expect(b.accepted).toBe(false);
    expect(b.reason).toMatch(/quality below 2160p minimum/);
  });

  it("accepts a matching UHD release and enters the decision flow", async () => {
    const res = await push({ source: "autobrr", title: "Dune 2021 2160p BluRay REMUX-X" }, { authorization: `Bearer ${token}`, "x-idempotency-key": "k1" });
    expect(res.statusCode).toBe(202);
    expect(res.json().accepted).toBe(true);
    expect(res.json().acquisition).toMatch(/queued acquire.search/);
  });

  it("V3-C1: DENY_ALL refuses the release-push ingress (no acquisition side effect)", async () => {
    await dbCtx.handle.db.insertInto("app_settings").values({ key: "runtime.denyAllSideEffects", value: "1", updated_at: nowIso() }).onConflict((oc) => oc.column("key").doUpdateSet({ value: "1" })).execute();
    const res = await push({ source: "autobrr", title: "Dune 2021 2160p BluRay REMUX-X" }, { authorization: `Bearer ${token}`, "x-idempotency-key": "denyall" });
    expect(res.statusCode).toBe(503);
    expect(res.json().code).toBe("EFFECT_DENIED");
    // dry-run test ingress is still allowed under deny-all (it acquires nothing)
    const dry = await app.inject({ method: "POST", url: "/release-push/test", headers: { authorization: `Bearer ${token}` }, payload: { source: "autobrr", title: "Dune 2021 2160p WEB-DL-X" } });
    expect(dry.statusCode).not.toBe(503);
    await dbCtx.handle.db.updateTable("app_settings").set({ value: "0" }).where("key", "=", "runtime.denyAllSideEffects").execute();
  });

  it("idempotency: replays the prior outcome (no double acquire)", async () => {
    const res = await push({ source: "autobrr", title: "Dune 2021 2160p BluRay REMUX-X" }, { authorization: `Bearer ${token}`, "x-idempotency-key": "k1" });
    expect(res.json().replay).toBe(true);
  });

  it("dry-run test ingress performs no acquisition", async () => {
    const res = await app.inject({ method: "POST", url: "/release-push/test", headers: { authorization: `Bearer ${token}` }, payload: { source: "autobrr", title: "Dune 2021 2160p WEB-DL-X" } });
    const b = res.json();
    expect(b.dryRun).toBe(true);
    expect(b.wouldAcquire).toBe(true);
    expect(b.acquisition).toBeNull();
  });

  it("audit events are recorded + explainable", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/release-push/events", headers: { cookie } });
    const events = res.json().events as { reason: string; accepted: number }[];
    expect(events.length).toBeGreaterThan(0);
    expect(events.every((e) => typeof e.reason === "string")).toBe(true);
  });
});
