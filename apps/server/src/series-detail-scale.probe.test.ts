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
import { seriesDesiredCounts, episodeDesiredState } from "./services/seriesDesiredState.js";
import { seriesDiskSizes } from "./services/seriesDiskSizes.js";
import { seriesWatchStates } from "./services/watchState.js";
import { episodeActiveTransfers } from "./services/activeTransfers.js";
import { fileOwnershipSummaries } from "./services/fileOwnershipSummary.js";
import { endedSeriesIds } from "./services/seriesEnded.js";
import { listRelations } from "./services/mediaRelations.js";
import { heldAcquisitionsFor } from "./services/acquisitionHolds.js";

/**
 * AU perf probe (P4, not a gate): one large series (live: the biggest takes 2.2 s) and the time of
 * each step the detail route takes, so the slow step is measured rather than guessed.
 */
const SEASONS = Number(process.env.PROBE_SEASONS ?? 50);
const EPISODES = Number(process.env.PROBE_EPISODES_PER_SEASON ?? 25);

describe.skipIf(!process.env.MEDIARR_PROBE)("series detail at scale", () => {
  it("times each step", { timeout: 900_000 }, async () => {
    const tmp = mkdtempSync(path.join(tmpdir(), "mediarr-series-detail-probe-"));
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
      const repo = new SeriesRepository(db);
      const now = new Date().toISOString();
      const sid = await repo.create({ title: "Big Series", year: 1990, monitored: true });
      const episodeIds: string[] = [];
      for (let season = 1; season <= SEASONS; season++) {
        await repo.addSeason(sid, season, true);
        const assets = [];
        const mappings = [];
        for (let e = 1; e <= EPISODES; e++) {
          const ep = await repo.addEpisode(sid, { seasonNumber: season, episodeNumber: e, monitored: true, airDate: "2020-01-01" });
          episodeIds.push(ep);
          const id = randomUUID();
          assets.push({ id, path: `/Series/Big/${season}/${e}.mkv`, size_bytes: 1_000_000_000, mtime: now, media_info: null, discovered_at: now, verified_at: now, missing_since: null, created_at: now, updated_at: now, device_id: null, inode: null, link_count: null, quick_hash: null, import_quality: "WEBDL-1080p", post_processing_until: null });
          mappings.push({ episode_identity_id: ep, file_asset_id: id });
        }
        await db.insertInto("file_assets").values(assets).execute();
        await db.insertInto("episode_file_mappings").values(mappings).execute();
      }
      const timings: Record<string, number> = {};
      const time = async <T>(name: string, run: () => Promise<T>): Promise<T> => {
        const t = performance.now();
        const value = await run();
        timings[name] = Math.round(performance.now() - t);
        return value;
      };
      const aggregate = (await time("repository.get", () => repo.get(sid)))!;
      const fileIds = aggregate.seasons.flatMap((season) => season.episodes.flatMap((episode) => episode.files.map((file) => file.id)));
      await time("seriesDesiredCounts", () => seriesDesiredCounts(db, [sid]));
      await time("episodeDesiredState", () => episodeDesiredState(db, episodeIds));
      await time("seriesDiskSizes", () => seriesDiskSizes(db, sid));
      await time("seriesWatchStates", () => seriesWatchStates(db, [sid]));
      await time("episodeActiveTransfers", () => episodeActiveTransfers(db, sid, aggregate.seasons));
      await time("fileOwnershipSummaries", () => fileOwnershipSummaries(db, fileIds));
      await time("endedSeriesIds", () => endedSeriesIds(db, [sid]));
      await time("listRelations", () => listRelations(db, `series:${sid}`));
      await time("heldAcquisitionsFor", () => heldAcquisitionsFor(db, { seriesId: sid }));
      for (const name of ["route", "routeAgain"]) {
        const res = await time(name, () => app.inject({ method: "GET", url: `/api/v1/series/${sid}`, headers: { cookie } }));
        expect(res.statusCode, res.body.slice(0, 300)).toBe(200);
      }
      console.log(JSON.stringify({ episodes: episodeIds.length, ...timings }));
    } finally {
      await app.close();
      await runtime.stop();
      await dbCtx.cleanup();
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});
