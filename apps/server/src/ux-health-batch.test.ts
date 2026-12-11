import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { indexerPause } from "@mediarr/indexers";
import { testDialects } from "@mediarr/database/testing";
import { accountExpiry } from "./services/accountExpiry.js";
import { clientDownloadSpace, downloadSpaceState } from "./services/downloadClientSpace.js";
import { importVisibility } from "./services/mediaServerDrift.js";
import {
  PATH_BLOCKED_REASON,
  pathBlockedImports,
  retryPathBlockedImports,
} from "./services/pathBlockedImports.js";
import { bodySetsSecret, readSecretAges, secretAge, secretSetOwner } from "./services/secretAges.js";
import { forecastFreeSpace, readCapacitySamples, recordStorageSamples } from "./services/storageSamples.js";
import { explainVanished, type VanishedEvidence } from "./services/vanishedFiles.js";

const GiB = 1024 ** 3;
const DAY = 86_400_000;
const now = new Date("2026-11-10T12:00:00Z");

describe("FE004 free-space forecast", () => {
  const sample = (daysAgo: number, freeGiB: number) => ({
    sampledAt: new Date(now.getTime() - daysAgo * DAY).toISOString(),
    freeBytes: freeGiB * GiB,
  });
  it("says there are too few measurements instead of guessing", () => {
    expect(forecastFreeSpace([sample(1, 100), sample(0, 99)], now)).toMatchObject({ state: "insufficient", samples: 2 });
    // enough samples, but spread over less than three days
    expect(forecastFreeSpace([sample(1, 100), sample(0.8, 99), sample(0.5, 98), sample(0, 97)], now).state).toBe("insufficient");
  });
  it("projects the day the disk is full from the measured trend", () => {
    const forecast = forecastFreeSpace([sample(10, 200), sample(7, 170), sample(4, 140), sample(0, 100)], now);
    expect(forecast).toMatchObject({ state: "filling", daysUntilFull: 10, samples: 4 });
    if (forecast.state === "filling") expect(Math.round(forecast.bytesPerDay / GiB)).toBe(10);
  });
  it("calls a flat or growing free space stable and ignores samples outside the window", () => {
    expect(forecastFreeSpace([sample(10, 100), sample(6, 101), sample(3, 100), sample(0, 102)], now).state).toBe("stable");
    expect(forecastFreeSpace([sample(90, 900), sample(60, 500), sample(45, 300), sample(40, 200)], now).state).toBe("insufficient");
  });
});

describe("FE071 indexer pause", () => {
  const at = (minutesAgo: number) => new Date(now.getTime() - minutesAgo * 60_000).toISOString();
  const failures = (n: number, newestMinutesAgo: number) =>
    Array.from({ length: n }, (_, i) => ({ kind: "search", ok: 0, occurred_at: at(newestMinutesAgo + i) }));
  it("is nothing below three failures", () => {
    expect(indexerPause(failures(2, 1), now.getTime())).toBeNull();
  });
  it("pauses for the cool-off and schedules the retest at its end", () => {
    const pause = indexerPause(failures(3, 1), now.getTime());
    expect(pause).toMatchObject({ streak: 3, lastRetestAt: null });
    expect(pause!.pausedUntil).toBe(new Date(Date.parse(at(1)) + 300_000).toISOString());
    expect(pause!.retestDueAt).toBe(pause!.pausedUntil);
  });
  it("backs off after a failing retest and stops after a passing one", () => {
    const failedRetest = [{ kind: "test", ok: 0, occurred_at: at(2) }, ...failures(3, 10)];
    expect(indexerPause(failedRetest, now.getTime())).toMatchObject({
      pausedUntil: null,
      lastRetestOk: false,
      retestDueAt: new Date(Date.parse(at(2)) + 900_000).toISOString(),
    });
    const passed = [{ kind: "test", ok: 1, occurred_at: at(2) }, ...failures(3, 10)];
    expect(indexerPause(passed, now.getTime())).toMatchObject({ lastRetestOk: true, retestDueAt: null });
  });
  it("ends with a successful search", () => {
    expect(indexerPause([{ kind: "search", ok: 1, occurred_at: at(0) }, ...failures(5, 1)], now.getTime())).toBeNull();
  });
});

describe("FE072 account expiry", () => {
  it("is unknown without a reported date and warns within fourteen days", () => {
    expect(accountExpiry(null, now)).toEqual({ state: "unknown" });
    expect(accountExpiry("2026-11-20T12:00:00Z", now)).toMatchObject({ state: "soon", daysLeft: 10 });
    expect(accountExpiry("2027-02-01T00:00:00Z", now).state).toBe("ok");
    expect(accountExpiry("2026-11-09T00:00:00Z", now)).toMatchObject({ state: "expired", daysLeft: 0 });
  });
});

describe("OP054 download folder space", () => {
  it("flags almost full below 10% or 20 GiB", () => {
    expect(downloadSpaceState(null, null)).toBe("unknown");
    expect(downloadSpaceState(15 * GiB, 1000 * GiB)).toBe("low");
    expect(downloadSpaceState(50 * GiB, 1000 * GiB)).toBe("low");
    expect(downloadSpaceState(200 * GiB, 1000 * GiB)).toBe("ok");
  });
  it("measures the local side of the path mappings and says unknown when unreachable", async () => {
    const settings = JSON.stringify({
      pathMappings: [
        { remotePrefix: "/downloads", localPrefix: "/data/downloads" },
        { remotePrefix: "/other", localPrefix: "/data/missing" },
      ],
    });
    const result = await clientDownloadSpace("qbittorrent", settings, async (dir) => {
      if (dir === "/data/missing") throw new Error("ENOENT");
      return { bsize: 1, blocks: 1000 * GiB, bavail: 500 * GiB };
    });
    expect(result).toEqual([
      { path: "/data/downloads", freeBytes: 500 * GiB, totalBytes: 1000 * GiB, state: "ok" },
      { path: "/data/missing", freeBytes: null, totalBytes: null, state: "unknown" },
    ]);
    expect(await clientDownloadSpace("qbittorrent", "{}")).toEqual([]);
  });
});

describe("FE079 media-server visibility window", () => {
  it("waits ten minutes, then reports recent imports for seven days", () => {
    const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
    expect(importVisibility(ago(5 * 60_000), now.getTime())).toBe("pending");
    expect(importVisibility(ago(20 * 60_000), now.getTime())).toBe("not-visible");
    expect(importVisibility(ago(8 * DAY), now.getTime())).toBe("older");
  });
});

describe("FE080 vanished file explanation", () => {
  const base: VanishedEvidence = {
    missingSince: "2026-11-09T00:00:00Z",
    presentNow: false,
    recycle: null,
    renamedAt: null,
    tdarrReplaced: false,
    tdarrReplacedAt: null,
    sameInodeElsewhere: false,
    rootReachable: true,
    parentExists: true,
  };
  it("prefers the strongest evidence and never proposes a deletion", () => {
    expect(explainVanished({ ...base, recycle: { deletedAt: "2026-11-08T00:00:00Z", reason: "upgrade", restoredAt: null, purgedAt: null } })).toMatchObject({
      cause: "recycled",
      recovery: ["restore-from-recycle", "search-again"],
    });
    expect(explainVanished({ ...base, rootReachable: false }).cause).toBe("root-unreachable");
    expect(explainVanished({ ...base, parentExists: false }).cause).toBe("folder-missing");
    expect(explainVanished(base).cause).toBe("removed-outside");
    expect(explainVanished({ ...base, renamedAt: "2026-11-08T00:00:00Z" }).cause).toBe("renamed-by-mediarr");
    expect(explainVanished({ ...base, tdarrReplaced: true }).cause).toBe("replaced-by-tdarr");
    expect(explainVanished({ ...base, presentNow: true }).cause).toBe("still-present");
  });
});

describe("ST092 secret age", () => {
  it("recognises only new secret values in a request", () => {
    expect(bodySetsSecret({ apiKey: "abc" })).toBe(true);
    expect(bodySetsSecret({ apiKey: null, name: "x" })).toBe(false);
    expect(bodySetsSecret({ settings: { password: "•••", host: "h" } })).toBe(false);
    expect(bodySetsSecret({ settings: { token: "new" } })).toBe(true);
    expect(secretSetOwner("PUT", "/api/v1/indexers/:id", { id: "i1" }, { apiKey: "k" })).toEqual({ kind: "indexer", id: "i1" });
    expect(secretSetOwner("PUT", "/api/v1/indexers/:id", { id: "i1" }, { name: "renamed" })).toBeNull();
    expect(secretSetOwner("GET", "/api/v1/indexers/:id", { id: "i1" }, { apiKey: "k" })).toBeNull();
  });
  it("is exact when recorded or created after tracking, a range otherwise", () => {
    const tracking = "2026-11-01T00:00:00Z";
    expect(secretAge({ createdAt: "2026-01-01T00:00:00Z", lastSetAt: "2026-11-05T00:00:00Z", trackingSince: tracking, now })).toMatchObject({
      precision: "exact",
      ageDays: 5,
    });
    expect(secretAge({ createdAt: "2026-11-03T00:00:00Z", lastSetAt: null, trackingSince: tracking, now })).toMatchObject({ precision: "exact" });
    expect(secretAge({ createdAt: "2025-01-01T00:00:00Z", lastSetAt: null, trackingSince: tracking, now })).toMatchObject({
      precision: "range",
      earliest: "2025-01-01T00:00:00Z",
      latest: tracking,
      ageDays: 9,
    });
  });
});

for (const dialect of await testDialects()) {
  describe(`UX health batch persistence [${dialect.name}]`, () => {
    it("FE004 records samples per library root and reads them back", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const roots = [
          { id: "library:movie", kind: "library" as const, domain: "movie", path: "/m", writable: true },
          { id: "downloads", kind: "downloads" as const, path: "/d", writable: true },
        ];
        const result = await recordStorageSamples({
          db,
          roots,
          now,
          statFs: async () => ({ bsize: 1, blocks: 4000 * GiB, bavail: 1000 * GiB }),
        });
        expect(result).toEqual({ recorded: 1, unreachable: 0 });
        const samples = await readCapacitySamples(db, ["library:movie"], now);
        expect(samples.get("library:movie")).toEqual([{ sampledAt: now.toISOString(), freeBytes: 1000 * GiB }]);
      } finally {
        await ctx.cleanup();
      }
    });

    it("FE078 lists path-blocked imports and queues only the reachable ones", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const grab = async (id: string, output: string, reason: string | null) =>
          db
            .insertInto("grabs")
            .values({
              id,
              release_title: `Release ${id}`,
              resource_ref: `movie:${randomUUID()}`,
              indexer_id: null,
              download_client_id: "client-1",
              external_client_job_id: null,
              status: "failed",
              grabbed_at: new Date(now.getTime() - DAY).toISOString(),
              completed_at: null,
              import_plan_id: null,
              correlation_id: randomUUID(),
              stall_strikes: null,
              last_progress: null,
              last_progress_at: null,
              failure_reason: reason,
              output_path: output,
              representation_slot: null,
            } as never)
            .execute();
        await grab("g1", "/remote/fixed/a", PATH_BLOCKED_REASON);
        await grab("g2", "/remote/broken/b", PATH_BLOCKED_REASON);
        await grab("g3", "/remote/fixed/c", "import_failure: something else");
        await grab("g4", "/remote/fixed/d", "import_path_blocked: mapping_unavailable: 2026-11-10T10:00:00.000Z");
        await db.updateTable("grabs").set({ status: "completed" }).where("id", "=", "g4").execute();
        const resolve = async (_client: string, reported: string) =>
          reported.startsWith("/remote/fixed") ? { path: reported } : null;
        const listed = await pathBlockedImports(db, resolve, { clientId: "client-1", hidePrivate: true, now });
        expect(listed.total).toBe(3);
        expect(listed.reachable).toBe(2);
        expect(listed.items.find((item) => item.grabId === "g4")?.failedAt).toBe("2026-11-10T10:00:00.000Z");
        const enqueued: string[] = [];
        const retried = await retryPathBlockedImports(
          db,
          resolve,
          async (grabId, key) => {
            enqueued.push(`${grabId}|${key.split(":")[0]}`);
          },
          { clientId: "client-1", hidePrivate: true, now }
        );
        expect(retried.queued.sort()).toEqual(["g1", "g4"]);
        expect(retried.stillBlocked).toBe(1);
        expect(enqueued.sort()).toEqual(["g1|import-path-retry", "g4|import-path-retry"]);
      } finally {
        await ctx.cleanup();
      }
    });

    it("ST092 reports present secrets with their age and never a value", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const created = new Date(now.getTime() - 3 * DAY).toISOString();
        await db
          .insertInto("indexers")
          .values({
            id: "ix-1",
            name: "Tracker",
            protocol: "torznab",
            enabled: 1,
            priority: 25,
            url: "https://indexer.invalid",
            api_key: "sealed-value",
            categories: "[]",
            definition_id: null,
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
            created_at: created,
            updated_at: created,
          } as never)
          .execute();
        const ages = await readSecretAges(db, now);
        expect(ages.secrets).toHaveLength(1);
        expect(ages.secrets[0]).toMatchObject({ kind: "indexer", id: "ix-1", name: "Tracker" });
        expect(JSON.stringify(ages)).not.toContain("sealed-value");
      } finally {
        await ctx.cleanup();
      }
    });
  });
}
