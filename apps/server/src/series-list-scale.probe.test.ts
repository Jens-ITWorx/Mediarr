import { mkdtempSync, rmSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { SeriesRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime } from "./services/runtime.js";

/**
 * AU perf probe (not a gate): the series list at live scale (434 series, ~100 episodes each, one
 * present file per episode) and how long the first page takes, with the browser's own query.
 */
const SERIES = Number(process.env.PROBE_SERIES ?? 434);
const EPISODES = Number(process.env.PROBE_EPISODES ?? 100);

describe.skipIf(!process.env.MEDIARR_PROBE)("series list at scale", () => {
  it("answers the first page", { timeout: 900_000 }, async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-series-probe-"));
    const dbCtx = await createSqliteTestDb();
    const runtime = createRuntime(dbCtx.handle.db, { pollMs: 1000, dataDir: tmp });
    const app = await buildApp({
      config: loadConfig({ MEDIARR_ENV: "test", MEDIARR_DATA_DIR: tmp, MEDIARR_LOG_LEVEL: "error" }),
      dbHandle: dbCtx.handle,
      runtime,
      webDistDir: path.join(tmp, "no-dist"),
    });
    try {
      await app.ready();
      const setup = await app.inject({ method: "POST", url: "/api/v1/auth/setup", payload: { username: "admin", password: "correct-horse-battery" } });
      const cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
      const db = dbCtx.handle.db;
      const series = new SeriesRepository(db);
      const now = new Date().toISOString();
      const t0 = performance.now();
      await db.insertInto("root_folders").values([
        { id: randomUUID(), domain: "series", path: "/Series", label: "Series", created_at: now },
        { id: randomUUID(), domain: "series", path: "/Series/Kids", label: "Kids", created_at: now },
      ]).execute();
      for (let s = 0; s < SERIES; s++) {
        const sid = await series.create({ title: `Series ${s}`, year: 1990 + (s % 35), monitored: true });
        const seasons = Math.max(1, Math.round(EPISODES / 20));
        for (let season = 1; season <= seasons; season++) await series.addSeason(sid, season, true);
        const assets = [];
        const mappings = [];
        for (let e = 0; e < EPISODES; e++) {
          const ep = await series.addEpisode(sid, { seasonNumber: 1 + Math.floor(e / 20), episodeNumber: 1 + (e % 20), monitored: true, airDate: "2020-01-01" });
          const id = randomUUID();
          assets.push({ id, path: `/Series/${s}/${e}.mkv`, size_bytes: 1_000_000_000, mtime: now, media_info: null, discovered_at: now, verified_at: now, missing_since: null, created_at: now, updated_at: now, device_id: null, inode: null, link_count: null, quick_hash: null, import_quality: "WEBDL-1080p", post_processing_until: null });
          mappings.push({ episode_identity_id: ep, file_asset_id: id });
        }
        await db.insertInto("file_assets").values(assets).execute();
        await db.insertInto("episode_file_mappings").values(mappings).execute();
      }
      const seeded = performance.now() - t0;
      const timings: Record<string, number> = {};
      for (const [name, query] of [
        ["firstPage", "sort=title&order=asc&limit=100&offset=0&includeFacets=1&includeJumpIndex=1"],
        ["firstPageAgain", "sort=title&order=asc&limit=100&offset=0&includeFacets=1&includeJumpIndex=1"],
        ["plainPage", "sort=title&order=asc&limit=100&offset=0"],
        ["secondPage", "sort=title&order=asc&limit=100&offset=100"],
        ["sizeSort", "sort=size&order=desc&limit=100&offset=0"],
        ["rootFacet", "sort=title&order=asc&limit=100&offset=0&facetFamily=root"],
        ["genreFacet", "sort=title&order=asc&limit=100&offset=0&facetFamily=genre"],
      ] as const) {
        const t = performance.now();
        const res = await app.inject({ method: "GET", url: `/api/v1/series?${query}`, headers: { cookie } });
        timings[name] = Math.round(performance.now() - t);
        expect(res.statusCode, `${name}: ${res.body.slice(0, 300)}`).toBe(200);
      }
      console.log(JSON.stringify({ series: SERIES, episodes: EPISODES, seededMs: Math.round(seeded), ...timings }));
    } finally {
      await app.close();
      await runtime.stop();
      await dbCtx.cleanup();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
