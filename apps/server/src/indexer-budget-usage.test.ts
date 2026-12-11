import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, type IndexerEventsTable, type IndexersTable } from "@mediarr/database";
import { indexerBudgetTrackingKey } from "@mediarr/indexers";
import { indexerBudgetUsagePageSchema } from "@mediarr/contracts";
import { loadConfig } from "@mediarr/config";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readIndexerBudgetUsage } from "./services/indexerBudgetUsage.js";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

describe.each(await testDialects())("rolling indexer budget read [$name]", ({ create }) => {
  let context: TestDbContext;
  const now = Date.parse("2026-11-07T20:00:00.000Z");
  beforeEach(async () => { context = await create(); });
  afterEach(async () => { vi.restoreAllMocks(); await context.cleanup(); });
  async function indexer(limit: number | null = 5) {
    const row: IndexersTable = { id: randomUUID(), name: `Local quota ${randomUUID()}`, enabled: 1, protocol: "torznab", priority: 0, url: "https://private.invalid/?key=secret", api_key: null,
      categories: "[]", definition_id: null, settings: "{}", request_delay_ms: null, rate_limit_per_hour: null, query_limit_per_day: limit, grab_limit_per_day: limit,
      minimum_seeders: null, seed_ratio: null, seed_time_minutes: null, pack_seed_time_minutes: null, proxy: null, created_at: nowIso(), updated_at: nowIso() };
    await context.handle.db.insertInto("indexers").values(row).execute(); return row;
  }
  async function tracking(id: string, at = new Date(now - 2 * 86_400_000).toISOString()) {
    for (const kind of ["search", "grab"] as const)
      await context.handle.db.insertInto("app_settings").values({ key: indexerBudgetTrackingKey(id, kind), value: at, updated_at: at })
        .onConflict(conflict => conflict.column("key").doUpdateSet({ value: at })).execute();
  }
  async function event(id: string, kind: IndexerEventsTable["kind"], ageMs: number, ok = 1) {
    await context.handle.db.insertInto("indexer_events").values({ id: randomUUID(), indexer_id: id, kind, ok, duration_ms: 1, result_count: null, status_code: null,
      error: "PRIVATE https://secret.invalid", occurred_at: new Date(now - ageMs).toISOString() }).execute();
  }
  it("matches inclusive rolling admission counts, failures and in-flight reservations, never a calendar day", async () => {
    const row = await indexer(); await tracking(row.id);
    await event(row.id, "search", 86_400_000); await event(row.id, "search", 80_000_000, 0);
    await event(row.id, "search_reserved", 1000); await event(row.id, "search", 2000);
    await event(row.id, "search", 86_400_001); await event(row.id, "test", 1000); await event(row.id, "grab_reserved", 500);
    const result = await readIndexerBudgetUsage(context.handle.db, 0, 25, now);
    expect(result.window).toEqual({ kind: "rolling_24h", asOf: "2026-11-07T20:00:00.000Z", startsAt: "2026-11-06T20:00:00.000Z" });
    expect(result.indexers[0]?.queries).toMatchObject({ state: "warning", used: 4, limit: 5, remaining: 1, nextExpiryAt: "2026-11-07T20:00:00.001Z" });
    expect(result.indexers[0]?.grabs).toMatchObject({ state: "ok", used: 1, remaining: 4 });
    expect(JSON.stringify(result)).not.toMatch(/PRIVATE|secret.invalid|private.invalid/);
  });
  it("keeps incomplete legacy coverage unknown, then exposes measured zero/unlimited and invalid evidence honestly", async () => {
    const row = await indexer(null);
    expect((await readIndexerBudgetUsage(context.handle.db, 0, 25, now)).indexers[0]?.grabs).toMatchObject({ state: "unknown", used: null, remaining: null, unknownReason: "tracking_unavailable" });
    await tracking(row.id, new Date(now - 1000).toISOString());
    expect((await readIndexerBudgetUsage(context.handle.db, 0, 25, now)).indexers[0]?.queries).toMatchObject({ state: "unknown", unknownReason: "legacy_window" });
    await tracking(row.id);
    expect((await readIndexerBudgetUsage(context.handle.db, 0, 25, now)).indexers[0]?.queries).toMatchObject({ state: "unlimited", used: 0, remaining: null, nextExpiryAt: null });
    await context.handle.db.updateTable("indexers").set({ query_limit_per_day: 0 }).where("id", "=", row.id).execute();
    expect((await readIndexerBudgetUsage(context.handle.db, 0, 25, now)).indexers[0]?.queries).toMatchObject({ state: "unknown", unknownReason: "invalid_limit" });
    await event(row.id, "grab", -1000);
    expect((await readIndexerBudgetUsage(context.handle.db, 0, 25, now)).indexers[0]?.grabs).toMatchObject({ state: "unknown", unknownReason: "invalid_ledger" });
  });
  it("pages by stable identity with coherent counts and clamps exhausted remaining", async () => {
    const ids: string[] = [];
    for (let n = 0; n < 27; n++) ids.push((await indexer(1)).id);
    ids.sort(); await tracking(ids[0]!); await event(ids[0]!, "grab", 1000); await event(ids[0]!, "grab_reserved", 500);
    const first = await readIndexerBudgetUsage(context.handle.db, 0, 25, now), second = await readIndexerBudgetUsage(context.handle.db, 25, 25, now);
    expect(first.total).toBe(27); expect(first.indexers.map(row => row.indexerId)).toEqual(ids.slice(0, 25));
    expect(second.indexers.map(row => row.indexerId)).toEqual(ids.slice(25));
    expect(first.indexers[0]?.grabs).toMatchObject({ state: "exhausted", used: 2, remaining: 0 });
    expect((await readIndexerBudgetUsage(context.handle.db, 999, 25, now)).indexers).toEqual([]);
    expect(indexerBudgetUsagePageSchema.safeParse({ ...first, total: 1 }).success).toBe(false);
  });
  it("projects proactive pacing from the admission ledger without extra per-row reads", async () => {
    const row = await indexer(10); await tracking(row.id);
    for (let n = 0; n < 8; n++) await event(row.id, "search_reserved", 0);
    const meter = (await readIndexerBudgetUsage(context.handle.db, 0, 25, now)).indexers[0]!.queries;
    expect(meter).toMatchObject({ state: "warning", used: 8, remaining: 2, pacing: { active: true, nextEligibleAt: "2026-11-08T04:00:00.001Z" } });
    await event(row.id, "search", 0); await event(row.id, "search", 0);
    expect((await readIndexerBudgetUsage(context.handle.db, 0, 25, now)).indexers[0]!.queries.pacing).toEqual({ active: false, nextEligibleAt: "2026-11-08T20:00:00.001Z" });
    await event(row.id, "search", 0);
    expect((await readIndexerBudgetUsage(context.handle.db, 0, 25, now)).indexers[0]!.queries.pacing).toEqual({ active: false, nextEligibleAt: null });
  });
  it("is an admin-only bounded read with no provider or budget mutation", async () => {
    await indexer();
    const directory = mkdtempSync(path.join(tmpdir(), "mediarr-budget-read-"));
    const config = loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: directory, MEDIARR_LOG_LEVEL: "error" });
    const runtime = createRuntime(context.handle.db, { dataDir: directory, pollMs: 10_000 });
    const app = await buildApp({ config, dbHandle: context.handle, runtime, webDistDir: path.join(directory, "no-web") });
    try {
      const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
      const cookie = `mediarr_session=${setup.cookies.find(item => item.name === "mediarr_session")!.value}`;
      const prepare = vi.spyOn(runtime, "prepareIndexers");
      const before = await context.handle.db.selectFrom("app_settings").selectAll().orderBy("key").execute();
      const response = await app.inject({ url: "/api/v1/indexers/budget-usage", headers: { cookie } });
      expect(response.statusCode, response.body).toBe(200); expect(indexerBudgetUsagePageSchema.safeParse(response.json()).success).toBe(true);
      expect(prepare).not.toHaveBeenCalled();
      expect(await context.handle.db.selectFrom("app_settings").selectAll().orderBy("key").execute()).toEqual(before);
      expect(await context.handle.db.selectFrom("indexer_events").select("id").execute()).toEqual([]);
      expect((await app.inject({ url: "/api/v1/indexers/budget-usage?limit=26", headers: { cookie } })).statusCode).toBe(400);
      expect((await app.inject({ url: "/api/v1/indexers/budget-usage" })).statusCode).toBe(401);
      await context.handle.db.updateTable("users").set({ role: "operator" }).where("username", "=", "admin").execute();
      expect((await app.inject({ url: "/api/v1/indexers/budget-usage", headers: { cookie } })).statusCode).toBe(403);
    } finally { await app.close(); await runtime.stop(); rmSync(directory, { recursive: true, force: true }); }
  });
});
