import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { Observatory, isRateLimit } from "./observatory.js";

/**
 * P0F — semantic indexer states are claims backed by evidence. An indexer nobody has ever searched
 * or tested is `untested`, never `healthy`; a cool-off caused by HTTP 429 is `rate_limited`, not a
 * generic failure; a passing connection test is evidence but does not end a search-failure streak.
 */
let dbCtx: TestDbContext;
beforeEach(async () => {
  dbCtx = await createSqliteTestDb();
});
afterEach(() => dbCtx.cleanup());

describe("indexer semantic states", () => {
  it("never shortens a provider deadline and exposes it until expiry independently of successful probes", async () => {
    const obs = new Observatory(dbCtx.handle.db);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.parse("2026-11-16T10:00:00Z"));
    try {
      await obs.recordSearch("limited", {
        ok: false,
        durationMs: 1,
        statusCode: 429,
        retryAfterSeconds: 120,
        error: "rate limit",
      });
      await obs.recordSearch("limited", {
        ok: false,
        durationMs: 1,
        statusCode: 429,
        retryAfterSeconds: 10,
        error: "rate limit",
      });
      await obs.recordTest("limited", { ok: true, durationMs: 1 });
      expect(await obs.isTemporarilyDisabled("limited")).toMatchObject({
        disabled: true,
        until: "2026-11-16T10:02:00.000Z",
      });
      expect((await obs.summarize(["limited"])).get("limited")).toMatchObject({
        state: "rate_limited",
        disabledUntil: "2026-11-16T10:02:00.000Z",
      });
      now.mockReturnValue(Date.parse("2026-11-16T10:02:00Z"));
      expect(await obs.isTemporarilyDisabled("limited")).toMatchObject({ disabled: false });
    } finally {
      now.mockRestore();
    }
  });
  it("an indexer with no evidence is untested in both the detail and the list summary", async () => {
    const obs = new Observatory(dbCtx.handle.db);
    const health = await obs.health("fresh");
    expect(health.state).toBe("untested");
    expect(health.evidenceAt).toBeNull();
    expect(health.lastTestAt).toBeNull();
    const summary = await obs.summarize(["fresh", "other"]);
    expect(summary.get("fresh")?.state).toBe("untested");
    expect(summary.get("other")?.state).toBe("untested");
  });

  it("a passing connection test makes an indexer healthy and is visible as lastTest", async () => {
    const obs = new Observatory(dbCtx.handle.db);
    await obs.recordTest("i1", { ok: true, durationMs: 120 });
    const health = await obs.health("i1");
    expect(health.state).toBe("healthy");
    expect(health.lastTestOk).toBe(true);
    expect(health.lastTestAt).not.toBeNull();
    expect(health.searches24h).toBe(0);
    expect((await obs.summarize(["i1"])).get("i1")).toMatchObject({
      state: "healthy",
      searches24h: 0,
      failures24h: 0,
    });
  });

  it("a failed test on a never-searched indexer is degraded, not silently healthy", async () => {
    const obs = new Observatory(dbCtx.handle.db);
    await obs.recordTest("i1", {
      ok: false,
      durationMs: 50,
      statusCode: 401,
      error: "HTTP 401 unauthorized",
    });
    expect((await obs.health("i1")).state).toBe("degraded");
    expect((await obs.summarize(["i1"])).get("i1")).toMatchObject({
      state: "degraded",
      lastError: "HTTP 401 unauthorized",
    });
  });

  it("three consecutive 429 failures are rate_limited; other streaks are failed; success recovers", async () => {
    const obs = new Observatory(dbCtx.handle.db);
    for (let i = 0; i < 3; i++)
      await obs.recordSearch("rl", {
        ok: false,
        durationMs: 10,
        statusCode: 429,
        error: "HTTP 429",
      });
    for (let i = 0; i < 3; i++)
      await obs.recordSearch("dead", {
        ok: false,
        durationMs: 10,
        statusCode: 503,
        error: "HTTP 503",
      });
    expect((await obs.health("rl")).state).toBe("rate_limited");
    expect((await obs.health("dead")).state).toBe("failed");
    const summary = await obs.summarize(["rl", "dead"]);
    expect(summary.get("rl")?.state).toBe("rate_limited");
    expect(summary.get("rl")?.disabledUntil).not.toBeNull();
    expect(summary.get("dead")?.state).toBe("failed");

    // a passing connection test does not end the search-failure cool-off …
    await obs.recordTest("dead", { ok: true, durationMs: 20 });
    expect((await obs.summarize(["dead"])).get("dead")?.state).toBe("failed");
    // … a successful search does (3 failures vs 1 success in 24h → degraded, never a false healthy)
    await obs.recordSearch("dead", { ok: true, durationMs: 20, resultCount: 5 });
    expect((await obs.health("dead")).state).toBe("degraded");
    expect((await obs.summarize(["dead"])).get("dead")?.state).toBe("degraded");
  });

  it("recognizes rate-limit signatures by status or message", () => {
    expect(isRateLimit(429, null)).toBe(true);
    expect(isRateLimit(null, "Too Many Requests")).toBe(true);
    expect(isRateLimit(null, "query limit reached for today")).toBe(true);
    expect(isRateLimit(503, "upstream unavailable")).toBe(false);
    expect(isRateLimit(null, null)).toBe(false);
  });
});
