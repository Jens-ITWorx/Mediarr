import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import type { Db } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { indexerProvenance } from "./services/indexerProvenance.js";
import { createRuntime } from "./services/runtime.js";
import { createUser } from "./services/users.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function fixture() {
  const ctx = await createSqliteTestDb();
  const dir = mkdtempSync(path.join(tmpdir(), "mediarr-provenance-"));
  cleanups.push(async () => {
    await ctx.cleanup();
    rmSync(dir, { recursive: true, force: true });
  });
  const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: dir, MEDIARR_LOG_LEVEL: "error" });
  return { db: ctx.handle.db, config, handle: ctx.handle };
}

const PROWLARR = "http://prowlarr.fixture:9696";
const T0 = "2026-11-01T10:00:00.000Z";
const T1 = "2026-11-05T10:00:00.000Z";
const T2 = "2026-11-08T10:00:00.000Z";

async function indexer(
  db: Db,
  values: { id: string; name: string; url: string; protocol?: string; definitionId?: string; updatedAt?: string }
) {
  await db
    .insertInto("indexers")
    .values({
      id: values.id,
      name: values.name,
      protocol: (values.protocol ?? "torznab") as "torznab",
      enabled: 1,
      priority: 25,
      url: values.url,
      api_key: null,
      categories: "[]",
      definition_id: values.definitionId ?? null,
      settings: "{}",
      request_delay_ms: null,
      rate_limit_per_hour: null,
      query_limit_per_day: null,
      grab_limit_per_day: null,
      minimum_seeders: null,
      seed_ratio: null,
      seed_time_minutes: null,
      pack_seed_time_minutes: null,
      proxy: null,
      created_at: values.updatedAt ?? T0,
      updated_at: values.updatedAt ?? T0,
    })
    .execute();
}

async function report(db: Db, mode: string, plan: unknown, at: string, location = PROWLARR) {
  await db
    .insertInto("migration_reports")
    .values({
      id: randomUUID(),
      source_app: "prowlarr",
      source_version: "1.20",
      source_location: location,
      mode: mode as never,
      plan: typeof plan === "string" ? plan : JSON.stringify(plan),
      result: mode === "apply" ? JSON.stringify({ created: 1, merged: 0, skipped: 0, failed: [] }) : null,
      created_at: at,
      plan_hash: null,
    })
    .execute();
}

describe("indexer provenance (ST043)", () => {
  it("says Prowlarr is not used when it was never connected, and proves nothing beyond definitions", async () => {
    const { db } = await fixture();
    await indexer(db, { id: "def", name: "Native", url: "https://native.fixture", protocol: "definition", definitionId: "d1" });
    await indexer(db, { id: "tz", name: "Somewhere", url: "https://tz.fixture/api" });
    const summary = await indexerProvenance(db);
    expect(summary.prowlarrConnected).toBe(false);
    expect(summary.latestReconcile).toBeNull();
    expect(summary.indexers.map((entry) => [entry.id, entry.origin])).toEqual([
      ["def", "mediarr"],
      ["tz", "unknown"],
    ]);
  });

  it("classifies from endpoint URLs, the latest reconcile and the Prowlarr apply; the rest stays unknown", async () => {
    const { db } = await fixture();
    await indexer(db, { id: "relay", name: "Relay (Prowlarr)", url: `${PROWLARR}/7/api` });
    await indexer(db, { id: "matched", name: "Matched", url: "https://matched.fixture/api" });
    await indexer(db, { id: "applied", name: "Applied", url: "https://applied.fixture/api" });
    await indexer(db, { id: "direct", name: "Direct", url: "https://direct.fixture/api" });
    // Edited after the reconcile: the reconcile no longer proves anything about it.
    await indexer(db, { id: "edited", name: "Edited", url: "https://edited.fixture/api", updatedAt: T2 });
    await indexer(db, { id: "new", name: "New", url: "https://new.fixture/api", updatedAt: T2 });
    await report(db, "apply", { items: [
      { kind: "indexer", name: "Applied", action: "create" },
      { kind: "indexer", name: "Direct", action: "skip-exists" },
    ] }, T0);
    // An older reconcile must be ignored in favour of the newest.
    await report(db, "indexers-preview", { counts: { missingInMediarr: 9 }, matched: [{ mediarrId: "direct" }] }, T0);
    await report(db, "indexers-preview", {
      counts: { missingInMediarr: 2 },
      matched: [{ mediarrId: "matched" }, { mediarrId: "relay" }],
      extraInMediarr: [
        { mediarrId: "direct", reason: "not a Prowlarr endpoint (direct indexer)" },
        { mediarrId: "edited", reason: "not a Prowlarr endpoint (direct indexer)" },
      ],
    }, T1);

    const summary = await indexerProvenance(db);
    const byId = Object.fromEntries(summary.indexers.map((entry) => [entry.id, entry]));
    expect(summary.prowlarrConnected).toBe(true);
    expect(summary.latestReconcile).toMatchObject({ at: T1, location: PROWLARR, missingInMediarr: 2 });
    expect(byId.relay).toMatchObject({ origin: "prowlarr", evidence: "prowlarr_endpoint", relaysThroughProwlarr: true });
    expect(byId.matched).toMatchObject({ origin: "prowlarr", evidence: "reconcile_match", relaysThroughProwlarr: false });
    expect(byId.applied).toMatchObject({ origin: "prowlarr", evidence: "prowlarr_apply" });
    expect(byId.direct).toMatchObject({ origin: "mediarr", evidence: "reconcile_direct" });
    expect(byId.edited).toMatchObject({ origin: "unknown", evidence: null });
    expect(byId.new).toMatchObject({ origin: "unknown", evidence: null });
    expect(summary.counts).toEqual({ total: 6, prowlarr: 3, mediarr: 1, unknown: 2, relaysThroughProwlarr: 1 });
  });

  it("reads a malformed reconcile as unreadable, never as zero missing or as direct", async () => {
    const { db } = await fixture();
    await indexer(db, { id: "a", name: "A", url: "https://a.fixture/api" });
    await report(db, "indexers-preview", "{not json", T1);
    const summary = await indexerProvenance(db);
    expect(summary.latestReconcile).toMatchObject({ missingInMediarr: null });
    expect(summary.indexers[0]).toMatchObject({ origin: "unknown" });
  });

  it("serves administrators only and writes nothing", async () => {
    const f = await fixture();
    const runtime = createRuntime(f.db, { pollMs: 25, dataDir: f.config.dataDir });
    const app = await buildApp({
      config: f.config,
      dbHandle: f.handle,
      runtime,
      webDistDir: path.join(f.config.dataDir, "no-web"),
    });
    await app.ready();
    cleanups.push(async () => {
      await runtime.stop();
      await app.close();
    });
    const url = "/api/v1/indexers/provenance";
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(401);
    const setup = await app.inject({
      method: "POST",
      url: "/api/v1/auth/setup",
      payload: { username: "admin", password: "correct-horse-battery" },
    });
    const cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
    await indexer(f.db, { id: "relay", name: "Relay", url: `${PROWLARR}/3/api` });
    await report(f.db, "indexers-preview", { counts: { missingInMediarr: 0 }, matched: [] }, T1);
    const before = await f.db.selectFrom("indexers").selectAll().execute();
    const reportsBefore = await f.db.selectFrom("migration_reports").select("id").execute();

    const res = await app.inject({ method: "GET", url, headers: { cookie } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({
      prowlarrConnected: true,
      latestReconcile: { missingInMediarr: 0 },
      counts: { total: 1, prowlarr: 1, relaysThroughProwlarr: 1 },
    });

    await createUser(f.db, { username: "viewer", password: "a-long-viewer-password", role: "user" });
    const login = await app.inject({
      method: "POST",
      url: "/api/v1/auth/login",
      payload: { username: "viewer", password: "a-long-viewer-password" },
    });
    const userCookie = `mediarr_session=${login.cookies.find((item) => item.name === "mediarr_session")!.value}`;
    expect((await app.inject({ method: "GET", url, headers: { cookie: userCookie } })).statusCode).toBe(403);
    expect(await f.db.selectFrom("indexers").selectAll().execute()).toEqual(before);
    expect(await f.db.selectFrom("migration_reports").select("id").execute()).toEqual(reportsBefore);
  }, 60_000);
});
