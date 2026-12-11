import { randomUUID } from "node:crypto";
import { testDialects, type TestDbContext } from "@mediarr/database/testing";
import { nowIso, type IndexersTable } from "@mediarr/database";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IndexerAdmission, indexerBudgetTrackingKey } from "./policies.js";
import { Observatory } from "./observatory.js";
import { SearchPlanner } from "./planner.js";
import type { IndexerClient } from "./types.js";

describe.each(await testDialects())("durable atomic indexer budgets [$name]", ({ create }) => {
  let context: TestDbContext;
  beforeEach(async () => { context = await create(); });
  afterEach(async () => { vi.restoreAllMocks(); vi.useRealTimers(); await context.cleanup(); });
  async function indexer(limit: number | null = 2): Promise<IndexersTable> {
    const row: IndexersTable = { id: randomUUID(), name: `Budget fixture ${randomUUID()}`, enabled: 1, protocol: "torznab", priority: 0, url: "https://fixture.invalid", api_key: null,
      categories: "[]", definition_id: null, settings: "{}", request_delay_ms: null, rate_limit_per_hour: null, query_limit_per_day: limit, grab_limit_per_day: limit,
      minimum_seeders: null, seed_ratio: null, seed_time_minutes: null, pack_seed_time_minutes: null, proxy: null, created_at: nowIso(), updated_at: nowIso() };
    await context.handle.db.insertInto("indexers").values(row).execute(); return row;
  }
  it.each(["search", "grab"] as const)("never admits parallel %s reservations beyond the limit", async kind => {
    const row = await indexer();
    const results = await Promise.all(Array.from({ length: 8 }, () => new IndexerAdmission(context.handle.db).reserve(kind, row.id)));
    expect(results.filter(result => result.admitted)).toHaveLength(2);
    expect(await context.handle.db.selectFrom("indexer_events").selectAll().where("indexer_id", "=", row.id).execute()).toHaveLength(2);
    expect((await context.handle.db.selectFrom("app_settings").select("value").where("key", "=", indexerBudgetTrackingKey(row.id, kind)).executeTakeFirst())?.value).toMatch(/^\d{4}-/);
  });
  it("finishes the same event and retains failed attempts in the rolling budget", async () => {
    const row = await indexer(1), admission = new IndexerAdmission(context.handle.db);
    const first = await admission.reserve("search", row.id);
    await new Observatory(context.handle.db).completeReservation(row.id, first.reservationId!, "search", { ok: false, durationMs: 10, error: "fixture refusal" });
    expect((await admission.reserve("search", row.id)).admitted).toBe(false);
    const events = await context.handle.db.selectFrom("indexer_events").selectAll().where("indexer_id", "=", row.id).execute();
    expect(events).toHaveLength(1); expect(events[0]).toMatchObject({ kind: "search", ok: 0 });
  });
  it("rolls back the marker and quota reservation when durable admission fails", async () => {
    const first = await indexer(), second = await indexer();
    const admission = new IndexerAdmission(context.handle.db), collision = randomUUID();
    await admission.reserve("grab", first.id, collision);
    await expect(admission.reserve("grab", second.id, collision)).rejects.toBeDefined();
    expect(await context.handle.db.selectFrom("indexer_events").select("id").where("indexer_id", "=", second.id).execute()).toEqual([]);
    expect(await context.handle.db.selectFrom("app_settings").select("key").where("key", "=", indexerBudgetTrackingKey(second.id, "grab")).executeTakeFirst()).toBeUndefined();
  });
  function client(search: IndexerClient["search"]): IndexerClient {
    return { search, fetchCapabilities: async () => ({ search: { available: true, params: ["q"] }, movieSearch: { available: true, params: ["q", "imdbid"] },
      tvSearch: { available: false, params: [] }, musicSearch: { available: false, params: [] }, bookSearch: { available: false, params: [] }, categories: [] }) };
  }
  it("counts each real fallback call once, and stops before an exhausted fallback is sent", async () => {
    const row = await indexer(2), send = vi.fn(async () => []);
    const planner = new SearchPlanner(context.handle.db, () => client(send));
    await planner.search({ domain: "movie", granularity: "item", title: "Fixture", year: 2025, aliases: ["Other fixture"], ids: { imdb: "tt1234567" } }, [row], { fresh: true });
    expect(send).toHaveBeenCalledTimes(2);
    expect(await context.handle.db.selectFrom("indexer_events").select("id").where("indexer_id", "=", row.id).execute()).toHaveLength(2);
    await planner.search({ domain: "movie", granularity: "item", title: "Another" }, [row], { fresh: true });
    expect(send).toHaveBeenCalledTimes(2);
  });
  it("counts a failed provider attempt without a second synthetic failure event", async () => {
    const row = await indexer(1), send = vi.fn(async () => { throw new Error("synthetic provider failure"); });
    const planner = new SearchPlanner(context.handle.db, () => client(send));
    await planner.search({ domain: "movie", granularity: "item", title: "Fixture" }, [row], { fresh: true });
    await planner.search({ domain: "movie", granularity: "item", title: "Other" }, [row], { fresh: true });
    expect(send).toHaveBeenCalledTimes(1);
    const rows = await context.handle.db.selectFrom("indexer_events").select(["kind", "ok"]).where("indexer_id", "=", row.id).execute();
    expect(rows).toEqual([{ kind: "search", ok: 0 }]);
  });
  it("paces fallback requests within the existing deadline and preserves caller cancellation", async () => {
    const row = await indexer(10);
    await context.handle.db.updateTable("indexers").set({ request_delay_ms: 25 }).where("id", "=", row.id).execute();
    row.request_delay_ms = 25;
    const times: number[] = [];
    const planner = new SearchPlanner(context.handle.db, () => client(async () => { times.push(Date.now()); return []; }));
    await planner.search({ domain: "movie", granularity: "item", title: "Fixture", ids: { imdb: "tt1234567" } }, [row], { fresh: true, perIndexerDeadlineMs: 1000 });
    expect(times.length).toBeGreaterThanOrEqual(2);
    for (let n = 1; n < times.length; n++) expect(times[n]! - times[n - 1]!).toBeGreaterThanOrEqual(20);
    const second = await indexer(10);
    await context.handle.db.updateTable("indexers").set({ request_delay_ms: 200 }).where("id", "=", second.id).execute();
    second.request_delay_ms = 200;
    const controller = new AbortController();
    const send = vi.fn(async () => { setTimeout(() => controller.abort(), 20); return []; });
    const cancelled = await new SearchPlanner(context.handle.db, () => client(send)).search({ domain: "movie", granularity: "item", title: "Cancelled", ids: { imdb: "tt1234567" } }, [second], { fresh: true, signal: controller.signal, perIndexerDeadlineMs: 1000 });
    expect(send).toHaveBeenCalledTimes(1); expect(cancelled.outcome).toBe("cancelled"); expect(cancelled.searchComplete).toBe(false);
  });
  it("retains valid provider results and reports a local telemetry failure separately", async () => {
    const row = await indexer(1);
    const planner = new SearchPlanner(context.handle.db, () => client(async () => [{ indexerId: row.id, indexerName: row.name, title: "Fixture.2025.1080p", guid: "fixture",
      protocol: "torrent", downloadUrl: null, magnetUrl: null, infohash: null, sizeBytes: 1000, publishDate: null, seeders: 1, leechers: 0, categories: [], flags: [] }]));
    vi.spyOn(planner.observatory, "completeReservation").mockRejectedValue(new Error("local telemetry unavailable"));
    const events: string[] = [];
    const result = await planner.search({ domain: "movie", granularity: "item", title: "Fixture" }, [row], { fresh: true, onEvent: event => events.push(event.type) });
    expect(result.groups).toHaveLength(1); expect(result.telemetryFailures).toBe(1);
    expect(events).not.toContain("indexer-failed");
    expect(await context.handle.db.selectFrom("indexer_events").select("kind").where("indexer_id", "=", row.id).execute()).toEqual([{ kind: "search_reserved" }]);
  });
  it.each(["search", "grab"] as const)("paces %s at 80 percent before consuming the final admissions", async kind => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-11-07T12:00:00.000Z"));
    const row = await indexer(10), admission = new IndexerAdmission(context.handle.db);
    for (let n = 0; n < 8; n++) expect((await admission.reserve(kind, row.id)).admitted).toBe(true);
    const deferred = await admission.reserve(kind, row.id);
    expect(deferred).toMatchObject({ admitted: false, code: "budget_pacing", retryAt: "2026-11-07T20:00:00.001Z", reservationId: null });
    expect(await context.handle.db.selectFrom("indexer_events").select("id").where("indexer_id", "=", row.id).execute()).toHaveLength(8);
    vi.setSystemTime(new Date(deferred.retryAt!));
    expect((await admission.reserve(kind, row.id)).admitted).toBe(true);
    expect((await admission.reserve(kind, row.id)).admitted).toBe(false);
  });
  it("does not invent soft pacing for an unlimited quota", async () => {
    const row = await indexer(null), admission = new IndexerAdmission(context.handle.db);
    for (let n = 0; n < 12; n++) expect((await admission.reserve("grab", row.id)).admitted).toBe(true);
  });
  it("returns a budget deadline without sending or caching a false empty search", async () => {
    const row = await indexer(10), admission = new IndexerAdmission(context.handle.db);
    for (let n = 0; n < 8; n++) await admission.reserve("search", row.id);
    const send = vi.fn(async () => []), planner = new SearchPlanner(context.handle.db, () => client(send));
    const intent = { domain: "movie" as const, granularity: "item" as const, title: "Deferred fixture" };
    const result = await planner.search(intent, [row]);
    expect(result.budgetBlocked).toBe(true); expect(result.searchComplete).toBe(false); expect(Date.parse(result.budgetRetryAt!)).toBeGreaterThan(Date.now());
    expect((await planner.search(intent, [row])).fromCache).toBe(false);
    expect(send).not.toHaveBeenCalled();
  });

  it("waits for the capacity-releasing event when an existing ledger exceeds its new limit", async () => {
    vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(new Date("2026-11-07T12:00:00.000Z"));
    const row = await indexer(2);
    for (const second of [1, 2, 3]) await context.handle.db.insertInto("indexer_events").values({
      id: randomUUID(), indexer_id: row.id, kind: "grab", ok: 1, status_code: null, duration_ms: 1,
      result_count: null, error: null, occurred_at: `2026-11-06T12:00:0${second}.000Z`,
    }).execute();
    expect(await new IndexerAdmission(context.handle.db).reserve("grab", row.id)).toMatchObject({ admitted: false, code: "daily_limit", retryAt: "2026-11-07T12:00:02.001Z" });
  });

  it("proves a successful empty federation and preserves that exact proof in cache", async () => {
    const row = await indexer(null), send = vi.fn(async () => []);
    const planner = new SearchPlanner(context.handle.db, () => client(send));
    const intent = { domain: "movie" as const, granularity: "item" as const, title: "Successful empty" };
    expect(await planner.search(intent, [row])).toMatchObject({ outcome: "completed", searchComplete: true, fromCache: false, groups: [] });
    const calls = send.mock.calls.length;
    expect(await planner.search(intent, [row])).toMatchObject({ searchComplete: true, fromCache: true });
    expect(send).toHaveBeenCalledTimes(calls);
  });
  it("keeps all-provider failure unknown even though the federation outcome remains completed", async () => {
    const row = await indexer(null), send = vi.fn(async () => { throw new Error("provider unavailable"); });
    const planner = new SearchPlanner(context.handle.db, () => client(send));
    const intent = { domain: "movie" as const, granularity: "item" as const, title: "Failed empty" };
    expect(await planner.search(intent, [row])).toMatchObject({ outcome: "completed", searchComplete: false, groups: [] });
    expect(await planner.search(intent, [row])).toMatchObject({ searchComplete: false, fromCache: true });
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("does not let a first successful zero result conceal a later failed fallback", async () => {
    const row = await indexer(null);
    const send = vi.fn<IndexerClient["search"]>().mockResolvedValueOnce([]).mockRejectedValueOnce(new Error("fallback unavailable"));
    const result = await new SearchPlanner(context.handle.db, () => client(send)).search({ domain: "movie", granularity: "item", title: "Partial empty", ids: { imdb: "tt1234567" } }, [row], { fresh: true });
    expect(send).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ outcome: "completed", searchComplete: false, groups: [] });
  });
  it("cannot prove complete search with no configured indexer or with a skipped provider", async () => {
    const planner = new SearchPlanner(context.handle.db, () => client(async () => []));
    const intent = { domain: "movie" as const, granularity: "item" as const, title: "Undispatched" };
    expect((await planner.search(intent, [], { fresh: true })).searchComplete).toBe(false);
    const healthy = await indexer(null), exhausted = await indexer(1);
    await new IndexerAdmission(context.handle.db).reserve("search", exhausted.id);
    expect((await planner.search(intent, [healthy, exhausted], { fresh: true })).searchComplete).toBe(false);
  });

});
