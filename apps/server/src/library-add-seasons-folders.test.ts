import { createServer, type Server } from "node:http";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let mediaRoot: string;
let cookie: string;
let tmdb: Server;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "fs049-fs052-"));
  mediaRoot = path.join(tmp, "library");
  mkdirSync(mediaRoot);
  tmdb = createServer((req, res) => {
    res.setHeader("content-type", "application/json");
    const pathname = new URL(req.url ?? "/", "http://stub").pathname;
    if (pathname === "/tv/77123" || pathname === "/tv/77124") {
      const id = Number(pathname.split("/").at(-1));
      res.end(
        JSON.stringify({
          id,
          name: "Qualified Show",
          first_air_date: "2020-01-01",
          seasons: [
            { season_number: 0, name: "Specials", episode_count: 1 },
            { season_number: 1, name: "Season 1", episode_count: 2 },
            { season_number: 3, name: "Season 3", episode_count: 1 },
          ],
          external_ids: {},
          images: {},
        })
      );
      return;
    }
    if (/^\/tv\/7712[34]\/season\/(0|1|3)$/.test(pathname)) {
      const season = Number(pathname.split("/").at(-1));
      const show = Number(pathname.split("/")[2]);
      // TMDB episode IDs are globally unique, also across the two synthetic shows.
      const episodeId = (number: number) => show * 100 + number;
      const entries: Record<number, unknown[]> = {
        0: [{ id: episodeId(1), season_number: 0, episode_number: 1, name: "Special" }],
        1: [
          { id: episodeId(2), season_number: 1, episode_number: 1, name: "Pilot" },
          { id: episodeId(3), season_number: 1, episode_number: 2, name: "Second" },
        ],
        3: [{ id: episodeId(4), season_number: 3, episode_number: 1, name: "Return" }],
      };
      res.end(JSON.stringify({ episodes: entries[season] }));
      return;
    }
    res.statusCode = 404;
    res.end("{}");
  });
  await new Promise<void>((resolve) => tmdb.listen(0, "127.0.0.1", resolve));
  process.env.TMDB_ENDPOINT = `http://127.0.0.1:${(tmdb.address() as { port: number }).port}`;
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
    MEDIARR_ALLOW_PRIVATE_HOSTS: "127.0.0.1",
  });
  runtime = createRuntime(dbCtx.handle.db, {
    pollMs: 20,
    dataDir: tmp,
    libraryRoots: { movie: mediaRoot, series: path.join(tmp, "series-library") },
    appConfig: { allowPrivateHosts: ["127.0.0.1"] },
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
  cookie = `mediarr_session=${setup.cookies.find((item) => item.name === "mediarr_session")!.value}`;
  await runtime.metadataCredentials.set("tmdb", { TMDB_API_KEY: "test-fixture-key" });
});

afterAll(async () => {
  delete process.env.TMDB_ENDPOINT;
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  tmdb.close();
  rmSync(tmp, { recursive: true, force: true });
});

const api = (method: "GET" | "POST", url: string, payload?: unknown) =>
  app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { cookie },
    ...(payload === undefined ? {} : { payload:payload as Record<string,unknown> }),
  });

async function finishedJob(type: string, resourceRef: string) {
  const end = Date.now() + 8_000;
  while (Date.now() < end) {
    const job = await dbCtx.handle.db
      .selectFrom("jobs")
      .select(["status", "error"])
      .where("type", "=", type)
      .where("resource_ref", "=", resourceRef)
      .executeTakeFirst();
    if (job && ["succeeded", "failed", "cancelled"].includes(job.status)) return job;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${type} on ${resourceRef}`);
}

describe("FS049 season selection and FS052 folder evidence API qualification", () => {
  it("returns provider season metadata through the signed session API", async () => {
    const result = await api("GET", "/library/series-season-preview/77123");
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json()).toEqual({
      configured: true,
      tmdbId: "77123",
      seasons: [
        { seasonNumber: 0, name: "Specials", episodeCount: 1, airDate: null },
        { seasonNumber: 1, name: "Season 1", episodeCount: 2, airDate: null },
        { seasonNumber: 3, name: "Season 3", episodeCount: 1, airDate: null },
      ],
    });
  });

  it("persists a noncontiguous season selection including specials and an empty selection", async () => {
    for (const [tmdbId, seasonNumbers, monitorSpecials] of [
      ["77123", [0, 3], true],
      ["77124", [], false],
    ] as const) {
      const result = await api("POST", "/series", {
        title: `Season fixture ${tmdbId}`,
        tmdbId,
        monitorMode: "all",
        seasonNumbers,
        monitorSpecials,
      });
      expect(result.statusCode, `${tmdbId} [${seasonNumbers}]: ${result.body}`).toBe(201);
      const id = result.json<{ id: string }>().id;
      const stored = await dbCtx.handle.db
        .selectFrom("series")
        .select("monitor_policy")
        .where("identity_id", "=", id)
        .executeTakeFirstOrThrow();
      expect(JSON.parse(stored.monitor_policy!)).toEqual({
        seriesType: "standard",
        monitorMode: "all",
        seasonNumbers,
        ...(monitorSpecials ? { monitorSpecials: true } : {}),
      });
      expect((await finishedJob("series.sync-episodes", `series:${id}`)).status).toBe("succeeded");
      const rows = await dbCtx.handle.db
        .selectFrom("episodes")
        .select(["season_number", "monitored"])
        .where("series_identity_id", "=", id)
        .orderBy("season_number")
        .execute();
      expect(rows.map((row) => [row.season_number, row.monitored])).toEqual(
        monitorSpecials
          ? [
              [0, 1],
              [1, 0],
              [1, 0],
              [3, 1],
            ]
          : [
              [0, 0],
              [1, 0],
              [1, 0],
              [3, 0],
            ]
      );
    }
  });

  it("rejects invalid or stale season choices before creating a series", async () => {
    const before = await dbCtx.handle.db
      .selectFrom("series")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .executeTakeFirstOrThrow();
    for (const body of [
      { title: "Duplicate selection", tmdbId: "77123", seasonNumbers: [1, 1], expectedStatus:400 },
      { title: "Stale selection", tmdbId: "77123", seasonNumbers: [2], expectedStatus:409 },
      { title: "Unavailable provider", tmdbId: "77125", seasonNumbers: [1], expectedStatus:409 },
    ]) {
      const {expectedStatus,...request}=body;
      const result = await api("POST", "/series", { monitorMode: "all", ...request });
      expect(result.statusCode,result.body).toBe(expectedStatus);
    }
    const after = await dbCtx.handle.db
      .selectFrom("series")
      .select((eb) => eb.fn.countAll<number>().as("n"))
      .executeTakeFirstOrThrow();
    expect(Number(after.n)).toBe(Number(before.n));
  });

  it("uses the active naming preview and reports observed, missing, unknown and root handoff evidence", async () => {
    const root = await dbCtx.handle.db
      .selectFrom("root_folders")
      .select("id")
      .where("domain", "=", "movie")
      .where("path", "=", mediaRoot)
      .executeTakeFirstOrThrow();
    const rootId = root.id;
    const movieFolder = path.join(mediaRoot, "Folder Evidence (2024)");
    mkdirSync(movieFolder);
    writeFileSync(path.join(movieFolder, "synthetic.mkv"), "synthetic fixture only");
    const beforeRoots = await dbCtx.handle.db.selectFrom("root_folders").select((eb) => eb.fn.countAll<number>().as("count")).executeTakeFirstOrThrow();
    const beforeIdentities = await dbCtx.handle.db.selectFrom("media_identities").select((eb) => eb.fn.countAll<number>().as("count")).executeTakeFirstOrThrow();
    const query = new URLSearchParams({
      domain: "movie",
      title: "Folder Evidence",
      year: "2024",
      rootFolderId: rootId,
    });
    const known = await api("GET", `/library/add-folder-evidence?${query}`);
    expect(known.statusCode, known.body).toBe(200);
    expect(known.json()).toMatchObject({
      state: "known",
      relativeFolder: "Folder Evidence (2024)",
      fileEvidence: { state: "contains_video", totalObserved: 1 },
      workbenchHandoff: {
        eligible: true,
        reason: "registered_library_root",
        rootId: "library:movie",
        relativeFolder: "Folder Evidence (2024)",
      },
    });
    const missing = await api(
      "GET",
      `/library/add-folder-evidence?${new URLSearchParams({ domain: "movie", title: "Absent Folder", year: "2024", rootFolderId: rootId })}`
    );
    expect(missing.json()).toMatchObject({ state: "missing", reason: "missing_folder" });
    const unknown = await api(
      "GET",
      `/library/add-folder-evidence?${new URLSearchParams({ domain: "movie", title: "Unsafe", rootFolderId: "05200000-0000-4000-8000-000000000099" })}`
    );
    expect(unknown.json()).toMatchObject({ state: "unknown", reason: "stale_selection" });
    expect(
      await dbCtx.handle.db.selectFrom("root_folders").select("id").where("id", "=", rootId).execute()
    ).toEqual([{ id: rootId }]);
    const afterRoots = await dbCtx.handle.db.selectFrom("root_folders").select((eb) => eb.fn.countAll<number>().as("count")).executeTakeFirstOrThrow();
    const afterIdentities = await dbCtx.handle.db.selectFrom("media_identities").select((eb) => eb.fn.countAll<number>().as("count")).executeTakeFirstOrThrow();
    expect(Number(afterRoots.count)).toBe(Number(beforeRoots.count));
    expect(Number(afterIdentities.count)).toBe(Number(beforeIdentities.count));
  });
});
