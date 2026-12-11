import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordConnectionCheck } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { connectionHealthHistory, summarizeDays } from "./connectionHealthHistory.js";
import { clockStatus, lookupHosts, runSelfTest } from "./startupSelfTest.js";

/** FE075 / FE077 — connection health history and the startup self-test (read-only probes). */
describe("connection health history", () => {
  let ctx: TestDbContext;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it("classifies days by working and failing hours, and keeps empty days honest", () => {
    const now = new Date("2026-11-10T12:00:00Z");
    const days = summarizeDays(
      [
        { hour: "2026-11-10T01", ok_count: 3, fail_count: 0 },
        { hour: "2026-11-10T02", ok_count: 1, fail_count: 1 },
        { hour: "2026-11-09T05", ok_count: 0, fail_count: 2 },
        { hour: "2026-11-08T05", ok_count: 2, fail_count: 0 },
      ],
      now,
      3
    );
    expect(days.map((day) => [day.day, day.state, day.okHours, day.failedHours])).toEqual([
      ["2026-11-08", "ok", 1, 0],
      ["2026-11-09", "failed", 0, 1],
      ["2026-11-10", "mixed", 1, 1],
    ]);
    expect(summarizeDays([], now, 1)[0]!.state).toBe("none");
  });

  it("tallies checks per hour and lists every metadata provider with a history", async () => {
    const at = new Date();
    await recordConnectionCheck(ctx.handle.db, "metadata", "tmdb", true, at);
    await recordConnectionCheck(ctx.handle.db, "metadata", "tmdb", false, at);
    await recordConnectionCheck(ctx.handle.db, "metadata", "tmdb", true, at);
    const row = await ctx.handle.db.selectFrom("connection_health_samples").selectAll().executeTakeFirstOrThrow();
    expect(row).toMatchObject({ kind: "metadata", ref_id: "tmdb", ok_count: 2, fail_count: 1 });
    await ctx.handle.db
      .insertInto("metadata_provider_health")
      .values({
        provider: "tmdb",
        ok_count: 2,
        fail_count: 1,
        consecutive_failures: 0,
        last_ok_at: null,
        last_fail_at: null,
        last_error: null,
        last_latency_ms: null,
        breaker_open_until: null,
        updated_at: at.toISOString(),
      })
      .execute();
    const history = await connectionHealthHistory(ctx.handle.db, at);
    const tmdb = history.connections.find((entry) => entry.id === "tmdb")!;
    expect(tmdb.days).toHaveLength(30);
    expect(tmdb.days[29]!.state).toBe("failed");
  });
});

describe("startup self-test", () => {
  let ctx: TestDbContext;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
  });
  afterEach(async () => {
    await ctx.cleanup();
  });

  it("keeps only real hostnames for DNS", () => {
    expect(lookupHosts(["https://indexer.example.org/api", "192.168.1.5", "localhost", "nas.local:8080", null, "http://[::1]:9000", "nas.local"])).toEqual([
      "indexer.example.org",
      "nas.local",
    ]);
  });

  it("grades clock skew and cannot measure without a database clock", () => {
    expect(clockStatus(null)).toBe("unknown");
    expect(clockStatus(2_000)).toBe("ok");
    expect(clockStatus(-60_000)).toBe("warning");
    expect(clockStatus(900_000)).toBe("failed");
  });

  it("reports missing roots, unwritable writable roots, low space and failing names", async () => {
    const report = await runSelfTest({
      db: ctx.handle.db,
      dataDir: "/data",
      trigger: "startup",
      hosts: ["good.example", "bad.example"],
      roots: [
        { id: "library:movie", kind: "library", domain: "movie", path: "/media/Films", writable: false },
        { id: "library:series", kind: "library", domain: "series", path: "/media/Missing", writable: false },
        { id: "downloads", kind: "downloads", path: "/downloads", writable: true },
      ],
      statPath: async (path) => {
        if (path === "/media/Missing") throw new Error("ENOENT");
        return {};
      },
      canWrite: async (path) => path === "/data",
      freeSpace: async (path) => (path === "/downloads" ? { total: 1000 * 1024 ** 3, free: 30 * 1024 ** 3 } : { total: 1000 * 1024 ** 3, free: 500 * 1024 ** 3 }),
      resolve: async (host) => host === "good.example",
    });
    const check = (id: string) => report.checks.find((entry) => entry.id === id)!;
    expect(check("database").status).toBe("ok");
    expect(check("paths")).toMatchObject({ status: "failed", facts: { roots: 3, missing: 1 } });
    expect(check("paths").items.map((item) => item.label)).toEqual(["/media/Missing"]);
    // read-only library roots are expected and not tested for write access
    expect(check("writable")).toMatchObject({ status: "failed", facts: { checked: 2, readOnlyRoots: 2, failing: 1 } });
    expect(check("free-space").status).toBe("warning");
    expect(check("clock").status).toBe("unknown");
    expect(check("dns")).toMatchObject({ status: "warning", facts: { hosts: 2, failing: 1 } });
    expect(report.status).toBe("failed");
  });

  it("does not fail on a default folder under the data directory that was never created", async () => {
    const report = await runSelfTest({
      db: ctx.handle.db,
      dataDir: "/config",
      trigger: "startup",
      hosts: [],
      roots: [
        { id: "library:movie", kind: "library", domain: "movie", path: "/Films", writable: false },
        { id: "library:periodical", kind: "library", domain: "periodical", path: "/config/media/periodicals", writable: true },
      ],
      statPath: async (path) => {
        if (path.startsWith("/config/media")) throw new Error("ENOENT");
        return {};
      },
      canWrite: async () => true,
      freeSpace: async () => ({ total: 1000 * 1024 ** 3, free: 500 * 1024 ** 3 }),
      resolve: async () => true,
    });
    const paths = report.checks.find((entry) => entry.id === "paths")!;
    expect(paths).toMatchObject({ status: "ok", facts: { roots: 1, missing: 0, notCreated: 1 } });
    expect(paths.items).toEqual([]);
  });
});
