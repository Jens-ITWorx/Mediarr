import { describe, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { testDialects } from "@mediarr/database/testing";
import { FileAssetRepository } from "@mediarr/domain";
import {
  storageBudget,
  storagePressureAt,
  storageReserveBytes,
  writeStorageTier,
} from "./storageBudget.js";

/** Master TODO 357 — pools, reserve, growth and placement advice (read-only). */
const GiB = 1024 ** 3;
const roots = [
  {
    id: "library:movie",
    kind: "library" as const,
    domain: "movie",
    path: "/mnt/user/ExampleMedia/Films",
    writable: true,
  },
  {
    id: "library:series",
    kind: "library" as const,
    domain: "series",
    path: "/mnt/user/ExampleMedia/Series",
    writable: true,
  },
  {
    id: "library:music",
    kind: "library" as const,
    domain: "music",
    path: "/mnt/cache/music",
    writable: true,
  },
  { id: "downloads", kind: "downloads" as const, path: "/downloads", writable: true },
];
// array (shfs) holds Films + Series; the cache pool holds music
const device = (dir: string) => (dir.startsWith("/mnt/cache") ? "cache" : "array");
const space: Record<string, { total: number; free: number }> = {
  array: { total: 10_000 * GiB, free: 1_000 * GiB },
  cache: { total: 400 * GiB, free: 30 * GiB },
};

for (const dialect of await testDialects()) {
  describe(`storage budget [${dialect.name}]`, () => {
    it("reports shfs totals as aggregate without a placement or reserve forecast", async () => {
      const ctx = await dialect.create();
      try {
        const budget = await storageBudget({
          db: ctx.handle.db,
          roots,
          capacityScope: async (dir) => (dir.startsWith("/mnt/user") ? "pooled" : "filesystem"),
          statDev: async (dir) => ({ dev: device(dir) === "cache" ? 2 : 1 }),
          statFs: async (dir) => {
            const pool = space[device(dir)]!;
            return { bsize: 1, blocks: pool.total, bavail: pool.free };
          },
        });
        expect(budget.pools.find((pool) => pool.device === "1")).toMatchObject({
          capacityScope: "pooled",
          capacityReason: "shfs-placement-unknown",
          totalBytes: space.array!.total,
          freeBytes: space.array!.free,
          state: "unknown",
          daysUntilReserve: null,
          // VI068: no full-date forecast for an aggregate pool
          daysUntilFull: null,
        });
        expect(budget.placement.map((entry) => entry.domain)).toEqual(["music"]);
        expect(budget.pools.find((pool) => pool.device === "2")).toMatchObject({
          capacityScope: "filesystem",
          capacityReason: null,
          state: "ok",
        });
      } finally {
        await ctx.cleanup();
      }
    });

    it("does not turn an unreadable capacity observation into placement advice", async () => {
      const ctx = await dialect.create();
      try {
        const budget = await storageBudget({
          db: ctx.handle.db,
          roots: roots.slice(0, 1),
          capacityScope: async () => "filesystem",
          statDev: async () => ({ dev: 1 }),
          statFs: async () => {
            throw new Error("unavailable");
          },
        });
        expect(budget.pools[0]).toMatchObject({
          capacityScope: "unknown",
          capacityReason: "capacity-unavailable",
          freeBytes: null,
          state: "unknown",
        });
        expect(budget.placement).toEqual([]);
      } finally {
        await ctx.cleanup();
      }
    });

    it("groups roots into pools, forecasts the reserve and advises placement", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const files = new FileAssetRepository(db);
        // 300 GiB of new films in the last 30 days, 20 GiB of music, and an old file outside the window
        await files.upsertByPath({
          path: "/mnt/user/ExampleMedia/Films/A/a.mkv",
          sizeBytes: 300 * GiB,
          mtime: nowIso(),
        });
        await files.upsertByPath({
          path: "/mnt/cache/music/x/1.flac",
          sizeBytes: 20 * GiB,
          mtime: nowIso(),
        });
        const old = await files.upsertByPath({
          path: "/mnt/user/ExampleMedia/Series/S/e.mkv",
          sizeBytes: 500 * GiB,
          mtime: nowIso(),
        });
        await db
          .updateTable("file_assets")
          .set({ discovered_at: "2020-01-01T00:00:00.000Z" })
          .where("id", "=", old.id)
          .execute();
        // a sibling folder sharing the prefix text must not count
        await files.upsertByPath({
          path: "/mnt/user/ExampleMedia/FilmsExtra/b.mkv",
          sizeBytes: 999 * GiB,
          mtime: nowIso(),
        });

        const budget = await storageBudget({
          db,
          roots,
          capacityScope: async () => "filesystem",
          statDev: async (dir) => ({ dev: device(dir) === "cache" ? 2 : 1 }),
          statFs: async (dir) => {
            const pool = space[device(dir)]!;
            return { bsize: 1, blocks: pool.total, bavail: pool.free };
          },
        });
        expect(budget.pools).toHaveLength(2);
        const array = budget.pools.find((pool) => pool.device === "1")!;
        expect(array.roots.map((root) => root.id)).toEqual(["library:movie", "library:series"]);
        expect(array.reserveBytes).toBe(500 * GiB); // 5% of 10 TiB
        expect(array.growthBytesPerDay).toBe(Math.round((300 * GiB) / 30));
        expect(array.daysUntilReserve).toBe(50); // 500 GiB headroom at 10 GiB/day
        expect(array.state).toBe("ok");
        // VI067: present bytes per media domain (the FilmsExtra sibling is not counted)
        expect(array.usage).toEqual([
          { domain: "series", bytes: 500 * GiB },
          { domain: "movie", bytes: 300 * GiB },
        ]);
        // VI068: 1000 GiB free at 10 GiB/day
        expect(array.daysUntilFull).toBe(100);
        const cache = budget.pools.find((pool) => pool.device === "2")!;
        expect(cache.reserveBytes).toBe(20 * GiB); // minimum reserve
        expect(cache.daysUntilReserve).toBe(Math.floor((10 * GiB) / Math.round((20 * GiB) / 30))); // 15 days
        expect(cache.state).toBe("watch");
        expect(budget.placement.map((entry) => entry.domain).sort()).toEqual([
          "movie",
          "music",
          "series",
        ]);
        // the downloads root is not a library pool
        expect(
          budget.pools.flatMap((pool) => pool.roots).some((root) => root.id === "downloads")
        ).toBe(false);
      } finally {
        await ctx.cleanup();
      }
    });

    it("does not count an old file Mediarr only now discovered as growth", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const files = new FileAssetRepository(db);
        // a first scan finds a series from 2019 (old mtime) and one episode that really just arrived
        await files.upsertByPath({ path: "/mnt/user/ExampleMedia/Series/Old/e1.mkv", sizeBytes: 400 * GiB, mtime: "2019-05-01T00:00:00.000Z" });
        await files.upsertByPath({ path: "/mnt/user/ExampleMedia/Series/New/e1.mkv", sizeBytes: 30 * GiB, mtime: nowIso() });
        // a bogus future mtime is not growth either
        await files.upsertByPath({ path: "/mnt/user/ExampleMedia/Series/Odd/e1.mkv", sizeBytes: 50 * GiB, mtime: "2097-12-31T00:00:00.000Z" });
        const budget = await storageBudget({
          db,
          roots: roots.filter((root) => root.id === "library:series"),
          capacityScope: async () => "filesystem",
          statDev: async () => ({ dev: 1 }),
          statFs: async () => ({ bsize: 1, blocks: 10_000 * GiB, bavail: 1_000 * GiB }),
        });
        const pool = budget.pools[0]!;
        expect(pool.growthBytesPerDay).toBe(Math.round((30 * GiB) / 30));
        expect(pool.usage).toEqual([{ domain: "series", bytes: 480 * GiB }]);
      } finally {
        await ctx.cleanup();
      }
    });

    it("leaves out a never-created root without files but keeps a missing root that holds files", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const files = new FileAssetRepository(db);
        await files.upsertByPath({ path: "/mnt/user/ExampleMedia/Series/S/e.mkv", sizeBytes: 10 * GiB, mtime: nowIso() });
        const budget = await storageBudget({
          db,
          roots: [
            ...roots.filter((root) => root.id === "library:series"),
            { id: "library:periodical", kind: "library" as const, domain: "periodical", path: "/config/media/periodicals", writable: true },
          ],
          capacityScope: async () => "filesystem",
          statDev: async () => {
            throw new Error("ENOENT");
          },
          statFs: async () => ({ bsize: 1, blocks: 10_000 * GiB, bavail: 1_000 * GiB }),
        });
        expect(budget.pools.map((pool) => pool.device)).toEqual(["unavailable:/mnt/user/ExampleMedia/Series"]);
      } finally {
        await ctx.cleanup();
      }
    });

    it("counts a folder shared by several roots once (series and episode share /Series)", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const files = new FileAssetRepository(db);
        await files.upsertByPath({ path: "/mnt/user/ExampleMedia/Series/S/e.mkv", sizeBytes: 300 * GiB, mtime: nowIso() });
        const shared = [
          ...roots.filter((root) => root.id !== "library:music"),
          { id: "library:episode", kind: "library" as const, domain: "episode", path: "/mnt/user/ExampleMedia/Series/", writable: true },
        ];
        const budget = await storageBudget({
          db,
          roots: shared,
          capacityScope: async () => "filesystem",
          statDev: async () => ({ dev: 1 }),
          statFs: async () => ({ bsize: 1, blocks: 10_000 * GiB, bavail: 1_000 * GiB }),
        });
        const pool = budget.pools[0]!;
        expect(pool.growthBytesPerDay).toBe(Math.round((300 * GiB) / 30));
        expect(pool.usage).toEqual([
          { domain: "series", bytes: 300 * GiB },
          { domain: "movie", bytes: 0 },
        ]);
        // both roots stay listed, so placement still names the episode domain
        expect(pool.roots.map((root) => root.id)).toContain("library:episode");
      } finally {
        await ctx.cleanup();
      }
    });

    it("sends new media to a hot pool with headroom and cold pools last (TODO 357)", async () => {
      const ctx = await dialect.create();
      try {
        const db = ctx.handle.db;
        const two = [
          ...roots,
          {
            id: "library:movie-cache",
            kind: "library" as const,
            domain: "movie",
            path: "/mnt/cache/movies",
            writable: true,
          },
        ];
        const run = () =>
          storageBudget({
            db,
            roots: two,
            capacityScope: async () => "filesystem",
            statDev: async (dir) => ({ dev: device(dir) === "cache" ? 2 : 1 }),
            statFs: async (dir) => {
              const pool = space[device(dir)]!;
              return { bsize: 1, blocks: pool.total, bavail: pool.free };
            },
          });
        // untiered: the array has the most headroom
        expect((await run()).placement.find((p) => p.domain === "movie")?.device).toBe("1");
        await writeStorageTier(db, "2", "hot");
        await writeStorageTier(db, "1", "cold");
        const tiered = await run();
        expect(tiered.pools.find((p) => p.device === "2")?.tier).toBe("hot");
        expect(tiered.placement.find((p) => p.domain === "movie")).toMatchObject({
          device: "2",
          reason: expect.stringMatching(/Hot pool/),
        });
        await writeStorageTier(db, "2", null);
        await writeStorageTier(db, "1", null);
        expect((await run()).placement.find((p) => p.domain === "movie")?.device).toBe("1");
      } finally {
        await ctx.cleanup();
      }
    });
  });
}

describe("storage pressure (TODO 334)", () => {
  const GiB = 1024 ** 3;
  const fs = (totalGiB: number, freeGiB: number) => async () => ({
    blocks: totalGiB * 1024,
    bavail: freeGiB * 1024,
    bsize: 1024 * 1024,
  });
  it("reports pressure only below the reserve (5%, at least 20 GiB)", async () => {
    expect(storageReserveBytes(100 * GiB)).toBe(20 * GiB);
    expect(storageReserveBytes(1000 * GiB)).toBe(50 * GiB);
    expect(await storagePressureAt("/pool/a/file.mkv", fs(1000, 51))).toBe(false);
    expect(await storagePressureAt("/pool/a/file.mkv", fs(1000, 50))).toBe(true);
    expect(await storagePressureAt("/pool/a/file.mkv", fs(100, 19))).toBe(true);
  });
  it("never reports pressure for an unreadable filesystem", async () => {
    expect(
      await storagePressureAt("/pool/a/file.mkv", async () => {
        throw new Error("EACCES");
      })
    ).toBe(false);
  });
});
