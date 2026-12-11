import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository } from "@mediarr/domain";
import { cachePathFor, cacheResidency, describeMoverSchedule, parseCacheMap, parseMoverSchedule } from "./unraidCache.js";

/** FE120 — what is still on the Unraid cache, only with the owner's read-only cache mount. */
describe("cache mapping and mover schedule", () => {
  it("maps library paths to the cache view, longest prefix first, refusing traversal", () => {
    const map = parseCacheMap("/media=/cache/media;/media/movies=/cache2/movies;bad");
    expect(cachePathFor("/media/movies/A/a.mkv", map)).toBe("/cache2/movies/A/a.mkv");
    expect(cachePathFor("/media/tv/x.mkv", map)).toBe("/cache/media/tv/x.mkv");
    expect(cachePathFor("/other/x.mkv", map)).toBeNull();
    expect(cachePathFor("/media/../etc/passwd", map)).toBeNull();
    expect(parseCacheMap(undefined)).toEqual([]);
  });

  it("reads and describes the mover schedule", () => {
    expect(parseMoverSchedule('mdState="STARTED"\nshareMoverSchedule="40 3 * * *"\n')).toBe("40 3 * * *");
    expect(parseMoverSchedule("mdState=STARTED")).toBeNull();
    expect(describeMoverSchedule("40 3 * * *")).toEqual({ kind: "daily", time: "03:40", day: null });
    expect(describeMoverSchedule("0 * * * *")).toEqual({ kind: "hourly", time: ":00", day: null });
    expect(describeMoverSchedule("0 4 * * 0")).toEqual({ kind: "weekly", time: "04:00", day: 0 });
    expect(describeMoverSchedule("0 4 1 * *")).toEqual({ kind: "monthly", time: "04:00", day: 1 });
    expect(describeMoverSchedule("*/5 1-3 * * *").kind).toBe("custom");
  });
});

describe("cacheResidency", () => {
  let ctx: TestDbContext;
  let dir: string;
  beforeEach(async () => {
    ctx = await createSqliteTestDb();
    dir = await mkdtemp(path.join(tmpdir(), "mediarr-cache-"));
  });
  afterEach(async () => {
    await ctx.cleanup();
    await rm(dir, { recursive: true, force: true });
  });

  it("says it is not configured without a cache map", async () => {
    const result = await cacheResidency(ctx.handle.db, { adult: false, env: {} });
    expect(result).toMatchObject({ configured: false, checked: 0, items: [], moverSchedule: null, moverRunning: null });
  });

  it("lists recent files whose cache copy exists", async () => {
    const db = ctx.handle.db;
    const files = new FileAssetRepository(db);
    await files.upsertByPath({ path: "/media/movies/a.mkv", sizeBytes: 100 });
    await files.upsertByPath({ path: "/media/movies/b.mkv", sizeBytes: 50 });
    const state = path.join(dir, "state");
    await mkdir(state);
    await writeFile(path.join(state, "var.ini"), 'shareMoverSchedule="40 3 * * *"\n');
    const result = await cacheResidency(db, {
      adult: false,
      env: { cacheMap: "/media=/cache/media", stateDir: state },
      exists: async (filePath) => filePath === "/cache/media/movies/a.mkv",
    });
    expect(result).toMatchObject({ configured: true, checked: 2, onCacheFiles: 1, onCacheBytes: 100, moverSchedule: "40 3 * * *" });
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({ title: "a.mkv", owner: null, onCache: true });
  });
});
