import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, IdentityRepository, MovieRepository, SeriesRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * P0C end-to-end: the reconcile route seals the donor key, the durable job reads the donor,
 * stats real files on disk and links them, and the library API stops calling a present movie
 * WANTED. Runs under the default DENY_ALL/Observe profile on purpose — file-truth observation
 * must be available before cutover, and it must never write a file.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;
let donor: Server;
let donorUrl: string;
let movieId: string;
let filePath: string;
const sonarrFile = (episode: number) => `/Series/Fixture/episode-${episode}.mkv`;
const historicalFile = "/Series/Fixture/Fixture - S01E01 - Reviewed episode - imported.mkv";
let historicalFixtures = false;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-migfiles-"));
  const films = path.join(tmp, "Films", "101 Dalmatians (1996)");
  mkdirSync(films, { recursive: true });
  filePath = path.join(films, "101 Dalmatians (1996) - WEBDL-1080p.mkv");
  writeFileSync(filePath, Buffer.alloc(4096, 1));

  donor = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (req.headers["x-api-key"] !== "donor-key") {
      res.statusCode = 401;
      return res.end();
    }
    const send = (body: unknown): void => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify(body));
    };
    switch (url.pathname) {
      case "/sonarr/api/v3/system/status":
        return send({ version: "4.0.20" });
      case "/sonarr/api/v3/rootfolder":
        return send([{ path: "/Series" }]);
      case "/sonarr/api/v3/series":
        return send([{ id: 1, tvdbId: 222001, title: "Fixture", statistics: { episodeFileCount: 5 } }]);
      case "/sonarr/api/v3/episodefile":
        return send([1, 2, 3, 4, 5].map(id => ({ id, path: sonarrFile(id), seasonNumber: 1, size: 50 })).concat(
          historicalFixtures ? [{ id: 6, path: historicalFile, seasonNumber: 1, size: 60 }] : []));
      case "/sonarr/api/v3/episode":
        return send([
          { id: 99, episodeFileId: 1, seasonNumber: 1, episodeNumber: 1, tvdbId: 8881, title: "Reviewed episode", airDate: "2026-01-02" },
          { episodeFileId: 2, seasonNumber: 1, episodeNumber: 3, tvdbId: 8882, title: "Uncertain native title", airDate: "2026-02-02" },
          { episodeFileId: 3, seasonNumber: 1, episodeNumber: 4, tvdbId: 8883, title: "Available but unlinked", airDate: "2026-01-04" },
          { episodeFileId: 4, seasonNumber: 1, episodeNumber: 5, tvdbId: 8884, title: "Conflicting existing native", airDate: "2026-02-05" },
          { episodeFileId: 5, seasonNumber: 1, episodeNumber: 6, tvdbId: 8885, title: "Awaiting file evidence", airDate: "2026-01-06" },
        ]);
      case "/sonarr/api/v3/history/series":
        if (req.method !== "GET" || url.searchParams.get("seriesId") !== "1") {
          res.statusCode = 404;
          return res.end();
        }
        return send([
          { seriesId: 1, episodeId: 99, date: "2026-01-05T01:00:00Z", eventType: "downloadFolderImported", data: { importedPath: historicalFile } },
        ]);
      case "/api/v3/system/status":
        return send({ version: "5.19.3" });
      case "/api/v3/rootfolder":
        return send([{ path: "/Films" }]);
      case "/api/v3/movie":
        return send([
          {
            id: 1,
            title: "101 Dalmatians",
            year: 1996,
            tmdbId: 11674,
            hasFile: true,
            monitored: true,
            movieFile: {
              id: 10,
              path: "/Films/101 Dalmatians (1996)/101 Dalmatians (1996) - WEBDL-1080p.mkv",
              size: 4096,
              quality: { quality: { name: "WEBDL-1080p", resolution: 1080 } },
              mediaInfo: { videoCodec: "x265", resolution: "1920x1080" },
            },
          },
          {
            id: 2,
            title: "Lost File",
            year: 2000,
            tmdbId: 4242,
            hasFile: true,
            monitored: true,
            movieFile: { id: 11, path: "/Films/Lost File (2000)/lost.mkv", size: 10 },
          },
        ]);
      default:
        res.statusCode = 404;
        return res.end();
    }
  });
  await new Promise<void>((resolve) => donor.listen(0, "127.0.0.1", resolve));
  const addr = donor.address();
  donorUrl = `http://127.0.0.1:${typeof addr === "object" && addr ? addr.port : 0}`;

  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1",
    MEDIARR_SECRET_KEY: "test-master-key-with-at-least-32-characters!",
  });
  runtime = createRuntime(dbCtx.handle.db, {
    pollMs: 25,
    dataDir: tmp,
    appConfig: config,
    masterKey: config.secretKey.reveal(),
  });
  app = await buildApp({
    config,
    dbHandle: dbCtx.handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  await runtime.start();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;

  const movies = new MovieRepository(dbCtx.handle.db);
  const identities = new IdentityRepository(dbCtx.handle.db);
  movieId = await movies.create({ title: "101 Dalmatians", year: 1996, monitored: true });
  await identities.setExternalAlias(movieId, {
    provider: "tmdb",
    namespace: "movie",
    value: "11674",
  });
  const lost = await movies.create({ title: "Lost File", year: 2000, monitored: true });
  await identities.setExternalAlias(lost, { provider: "tmdb", namespace: "movie", value: "4242" });
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  await new Promise<void>((resolve) => donor.close(() => resolve()));
  rmSync(tmp, { recursive: true, force: true });
});

async function waitForJob(id: string): Promise<Record<string, unknown>> {
  const deadline = Date.now() + 15_000;
  for (;;) {
    const res = await app.inject({ method: "GET", url: `/api/v1/jobs/${id}`, headers: { cookie } });
    const job = res.json() as { status: string; result?: unknown; error?: string | null };
    if (job.status === "succeeded" || job.status === "failed")
      return job as Record<string, unknown>;
    if (Date.now() > deadline) throw new Error(`job ${id} still ${job.status}`);
    await new Promise((r) => setTimeout(r, 30));
  }
}

async function reconcile(mode: "preview" | "apply", source: "radarr" | "sonarr" = "radarr") {
  const root = source === "sonarr" ? "Series" : "Films";
  const res = await app.inject({
    method: "POST",
    url: "/api/v1/migration/arr/files/reconcile",
    headers: { cookie },
    payload: {
      app: source,
      url: source === "sonarr" ? donorUrl + "/sonarr" : donorUrl,
      apiKey: "donor-key",
      mode,
      pathMappings: [{ from: "/" + root, to: path.join(tmp, root) }],
    },
  });
  expect(res.statusCode).toBe(200);
  const { jobId } = res.json() as { jobId: string };
  const job = await waitForJob(jobId);
  expect(job.status, JSON.stringify(job)).toBe("succeeded");
  // the public job DTO carries status/progress only; the handler's return value is durable in the row
  const row = await dbCtx.handle.db
    .selectFrom("jobs")
    .select(["result", "error"])
    .where("id", "=", jobId)
    .executeTakeFirstOrThrow();
  expect(row.error).toBeNull();
  return JSON.parse(row.result as string) as {
    reportId: string;
    counts: Record<string, number>;
    changes: Record<string, number>;
    sonarrIdentity?: { version: number; retained: number; linked: number; held: number };
    sonarrHistoricalAlternates?: number;
  };
}

describe("donor file reconciliation (route + job)", () => {
  it("never stores the donor key in clear and previews without linking", async () => {
    const result = await reconcile("preview");
    expect(result.counts).toMatchObject({
      donorFiles: 2,
      matchedIdentity: 2,
      verified: 1,
      missingOnDisk: 1,
    });
    expect(result.changes).toMatchObject({ assetsCreated: 1, linksCreated: 1 });

    const jobs = await dbCtx.handle.db
      .selectFrom("jobs")
      .select(["payload"])
      .where("type", "=", "library.reconcile-donor-files")
      .execute();
    expect(jobs.length).toBeGreaterThan(0);
    for (const j of jobs) expect(String(j.payload)).not.toContain("donor-key");

    const list = await app.inject({ method: "GET", url: "/api/v1/movies", headers: { cookie } });
    const dal = (list.json().movies as { id: string; hasFile: boolean }[]).find(
      (m) => m.id === movieId
    )!;
    expect(dal.hasFile).toBe(false);

    const report = await app.inject({
      method: "GET",
      url: `/api/v1/migration/reports/${result.reportId}`,
      headers: { cookie },
    });
    expect(report.json()).toMatchObject({
      mode: "files-preview",
      sourceApp: "radarr",
      result: null,
    });
    expect(JSON.stringify(report.json())).not.toContain("donor-key");
  });

  it("apply links the verified file so the movie is no longer WANTED, idempotently", async () => {
    const first = await reconcile("apply");
    expect(first.changes).toMatchObject({ assetsCreated: 1, linksCreated: 1 });

    const list = await app.inject({ method: "GET", url: "/api/v1/movies", headers: { cookie } });
    const rows = list.json().movies as {
      id: string;
      title: string;
      hasFile: boolean;
      path: string | null;
    }[];
    const dal = rows.find((m) => m.id === movieId)!;
    expect(dal.hasFile).toBe(true);
    expect(dal.path!.replace(/\\/g, "/")).toBe(filePath.replace(/\\/g, "/"));
    expect(rows.find((m) => m.title === "Lost File")!.hasFile).toBe(false);

    const second = await reconcile("apply");
    expect(second.changes).toEqual({
      assetsCreated: 0,
      assetsUpdated: 0,
      linksCreated: 0,
      representationsFilled: 0,
      markedMissing: 0,
    });

    const reports = await app.inject({
      method: "GET",
      url: "/api/v1/migration/reports",
      headers: { cookie },
    });
    const modes = (reports.json().reports as { mode: string }[]).map((r) => r.mode);
    expect(modes.filter((m) => m === "files-apply")).toHaveLength(2);
  });

  it("records Sonarr evidence in Apply, refreshing only a replaced file and never adding coordinate links", async () => {
    historicalFixtures = true;
    const db = dbCtx.handle.db;
    const root = path.join(tmp, "Series").replace(/\\/g, "/");
    const series = new SeriesRepository(db);
    const identity = new IdentityRepository(db);
    const owner = await series.create({ title: "Fixture" });
    await identity.setExternalAlias(owner, { provider: "tvdb", namespace: "series", value: "222001" });
    await series.addSeason(owner, 1);
    await series.addEpisode(owner, { seasonNumber: 1, episodeNumber: 1, title: "Other order", airDate: "2026-01-01" });
    const retained = await series.addEpisode(owner, {
      seasonNumber: 1, episodeNumber: 2, title: "Reviewed episode", airDate: "2026-01-02",
    });
    await identity.setExternalAlias(retained, { provider: "tvdb", namespace: "episode", value: "8881" });
    await series.addEpisode(owner, { seasonNumber: 1, episodeNumber: 3, title: "Different local title", airDate: "2026-01-03" });
    await series.addEpisode(owner, { seasonNumber: 1, episodeNumber: 4, title: "Available but unlinked", airDate: "2026-01-04" });
    const disputedExisting = await series.addEpisode(owner, {
      seasonNumber: 1, episodeNumber: 5, title: "Conflicting existing local", airDate: "2026-01-05",
    });
    await series.addEpisode(owner, {
      seasonNumber: 1, episodeNumber: 7, title: "Conflicting existing native", airDate: "2026-02-05",
    });
    const driftedExisting = await series.addEpisode(owner, {
      seasonNumber: 1, episodeNumber: 6, title: "Awaiting file evidence", airDate: "2026-01-06",
    });
    await db.insertInto("root_folders").values({ id: "sonarr-fixture", domain: "series", label: "Series fixture", path: root, created_at: new Date().toISOString() }).execute();
    mkdirSync(path.join(root, "Fixture"), { recursive: true });
    const localPath = (episode: number) => root + sonarrFile(episode).slice("/Series".length);
    for (const episode of [1, 2, 3, 4, 5]) writeFileSync(localPath(episode), Buffer.alloc(50));
    const inventory = new FileAssetRepository(db);
    for (const [number, episode] of [[1, retained], [4, disputedExisting], [5, driftedExisting]] as const) {
      const file = localPath(number), stat = statSync(file, { bigint: true });
      const asset = await inventory.upsertByPath({ path: file, sizeBytes: number === 5 ? 30 : 50, quickHash: "preserve",
        deviceId: String(stat.dev), inode: String(stat.ino), mtime: new Date(Number(stat.mtimeMs)).toISOString() });
      await series.mapFileToEpisodes(asset.id, [episode]);
    }
    const file = root + historicalFile.slice("/Series".length);
    writeFileSync(file, Buffer.alloc(60));
    const stat = statSync(file, { bigint: true });
    const historicalAsset = await inventory.upsertByPath({ path: file, sizeBytes: Number(stat.size), deviceId: String(stat.dev),
      inode: String(stat.ino), mtime: new Date(Number(stat.mtimeMs)).toISOString() });
    await series.mapFileToEpisodes(historicalAsset.id, [retained]);
    const assetsBefore = await db.selectFrom("file_assets").selectAll().orderBy("id").execute();
    const mappingsBefore = await db.selectFrom("episode_file_mappings").selectAll().orderBy("file_asset_id").execute();
    for (const mode of ["preview", "apply"] as const) {
      const result = await reconcile(mode, "sonarr");
      const applied = mode === "apply";
      expect(result).toMatchObject({
        sonarrIdentity: { version: 1, retained: applied ? 3 : 2, linked: 0, held: applied ? 3 : 4 },
        sonarrHistoricalAlternates: 1,
        counts: { donorFiles: 6, verified: 6 },
        changes: { assetsCreated: 0, assetsUpdated: applied ? 1 : 0, linksCreated: 0, representationsFilled: 0, markedMissing: 0 },
      });
      const report = await app.inject({
        method: "GET", url: `/api/v1/migration/reports/${result.reportId}`, headers: { cookie },
      });
      expect(report.body).toContain("episode-identity-unverified");
      expect(report.body).toContain("sonarr-link-requires-review");
      expect(report.json().plan.sonarrHoldIndexVersion).toBe(1);
      const holdsUrl = `/api/v1/migration/reports/${result.reportId}/sonarr-holds`;
      const holds = await app.inject({ method: "GET", url: holdsUrl, headers: { cookie } });
      expect(holds.statusCode).toBe(200);
      expect(holds.json().findings).toHaveLength(report.json().plan.sonarrIdentity.held);
      expect(holds.json().nextAfter).toBeNull();
      const filtered = await app.inject({
        method: "GET", url: holdsUrl + "?reason=local-file-owner-conflict", headers: { cookie },
      });
      expect(filtered.json().findings).toMatchObject([{ reason: "local-file-owner-conflict", donorPath: sonarrFile(4) }]);
      expect((await app.inject({ method: "GET", url: holdsUrl })).statusCode).toBe(401);
      if (mode === "preview") {
        const { storeFileReconciliation } = await import("./services/storeFileReconciliation.js");
        const template = holds.json().findings[0];
        const batch = Array.from({ length: 253 }, (_, i) => ({
          ...template, donorPath: `/Series/${i}.mkv`, reason: i % 2 ? "odd" : "even",
        }));
        const large = report.json().plan;
        large.sonarrIdentity.held = batch.length;
        const id = "hold-pagination-fixture";
        await expect(storeFileReconciliation(db, id, large, [])).rejects.toThrow("Incomplete");
        await storeFileReconciliation(db, id, large, batch);
        const read = async (query: string) => (await app.inject({
          method: "GET", url: `/api/v1/migration/reports/${id}/sonarr-holds?${query}`, headers: { cookie },
        })).json();
        const first = await read("reason=even");
        expect(first.findings).toHaveLength(100);
        expect(first.nextAfter).toBe(199);
        const next = await read(`reason=even&after=${first.nextAfter}`);
        expect(next.nextAfter).toBeNull();
        expect([...first.findings, ...next.findings]).toEqual(batch.filter(row => row.reason === "even"));
      }
      expect(report.json().plan.sonarrHistoricalAlternates).toBe(1);
      expect(report.json().plan.sonarrHeldReasons).toEqual({
        "episode-identity-unverified": 1,
        "local-file-owner-conflict": 1,
        "sonarr-link-requires-review": 1,
        ...(applied ? {} : { "sonarr-retained-file-evidence-changed": 1 }),
      });
    }
    // Sonarr replaced file 5 on its own path: its record follows the disk and keeps its episode.
    const assetsAfter = await db.selectFrom("file_assets").selectAll().orderBy("id").execute();
    expect(assetsAfter.find((row) => row.path === localPath(5))).toMatchObject({ size_bytes: 50, quick_hash: null, missing_since: null });
    const others = (rows: typeof assetsAfter) => rows.filter((row) => row.path !== localPath(5));
    expect(others(assetsAfter)).toEqual(others(assetsBefore));
    expect(await db.selectFrom("episode_file_mappings").selectAll().orderBy("file_asset_id").execute()).toEqual(mappingsBefore);
  });
});
