import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  MovieRepository,
  MovieRepresentationRepository,
  RepresentationProfileRepository,
  type RepresentationSlot,
} from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

const oldEnough = (): string => new Date(Date.now() - 3 * 86_400_000).toISOString();

async function api(method: "GET" | "POST" | "PUT" | "DELETE", url: string, body?: unknown) {
  return app.inject({
    method,
    url: `/api/v1${url}`,
    headers: { cookie },
    ...(body === undefined ? {} : { payload: body as object }),
  });
}

async function waitJob(jobId: string) {
  const deadline = Date.now() + 8_000;
  while (Date.now() < deadline) {
    const row = await dbCtx.handle.db
      .selectFrom("jobs")
      .select(["status", "result", "error"])
      .where("id", "=", jobId)
      .executeTakeFirst();
    if (row && ["succeeded", "failed"].includes(row.status)) return row;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(`timed out waiting for retention job ${jobId}`);
}

async function profile(gracePeriodDays = 0): Promise<string> {
  const slot: RepresentationSlot = {
    key: "2160p",
    label: "UHD managed",
    qualityProfileId: null,
    rootFolderId: null,
    clientTag: "uhd",
    required: true,
    lifecycle: {
      subtitlesEnabled: true,
      subtitleProfileId: null,
      publishToMediaServer: true,
      publishToTdarr: true,
      retention: { mode: "managed", minimumAgeDays: 1, gracePeriodDays },
    },
  };
  return new RepresentationProfileRepository(dbCtx.handle.db).create({
    name: `Lifecycle controls ${randomUUID().slice(0, 8)}`,
    domain: "movie",
    slots: [slot],
  });
}

async function seedMovie(profileId: string) {
  const db = dbCtx.handle.db;
  const movies = new MovieRepository(db);
  const movieId = await movies.create({ title: `Lifecycle ${randomUUID().slice(0, 6)}`, year: 2026 });
  await db
    .updateTable("movies")
    .set({ representation_profile_id: profileId })
    .where("identity_id", "=", movieId)
    .execute();
  const edition = await db
    .selectFrom("movie_editions")
    .select("id")
    .where("movie_identity_id", "=", movieId)
    .where("is_default", "=", 1)
    .executeTakeFirstOrThrow();
  const representationId = await new MovieRepresentationRepository(db).ensureSlot({
    editionId: edition.id,
    slotKey: "2160p",
    monitored: true,
  });
  const root = path.join(tmp, `lifecycle-${randomUUID().slice(0, 8)}`);
  mkdirSync(root, { recursive: true });
  const filePath = path.join(root, "feature.2160p.mkv");
  const bytes = `managed-retention-${randomUUID()}`;
  writeFileSync(filePath, bytes);
  const assetId = randomUUID();
  const createdAt = oldEnough();
  const stat = await import("node:fs/promises").then(({ stat }) => stat(filePath, { bigint: true }));
  await db
    .insertInto("file_assets")
    .values({
      id: assetId,
      path: filePath,
      size_bytes: Buffer.byteLength(bytes),
      mtime: new Date(Number(stat.mtimeMs)).toISOString(),
      media_info: null,
      discovered_at: createdAt,
      verified_at: createdAt,
      missing_since: null,
      created_at: createdAt,
      updated_at: nowIso(),
      device_id: String(stat.dev),
      inode: String(stat.ino),
      link_count: Number(stat.nlink),
      quick_hash: null,
      import_quality: "Bluray-2160p",
      post_processing_until: null,
    })
    .execute();
  await new MovieRepresentationRepository(db).attachFile(representationId, assetId);
  await runtime.ownership.ingestLibraryFile(assetId, filePath);
  return { movieId, representationId, assetId, filePath };
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-retention-controls-"));
  dbCtx = await createSqliteTestDb();
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 25, dataDir: tmp });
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
  cookie = `mediarr_session=${setup.cookies.find((entry) => entry.name === "mediarr_session")!.value}`;
});

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("retention grace, hold and bulk controls", () => {
  it("keeps a minimum-age candidate visible but non-actionable during grace", async () => {
    const profileId = await profile(7);
    const seeded = await seedMovie(profileId);
    const forecast = await api("GET", `/representation-profiles/${profileId}/forecast`);
    expect(forecast.statusCode, forecast.body).toBe(200);
    const candidate = forecast
      .json()
      .slots.find((slot: { slot: string }) => slot.slot === "2160p")
      .retentionCandidates.find((row: { fileAssetId: string }) => row.fileAssetId === seeded.assetId);
    expect(candidate).toMatchObject({ actionable: false, hold: null });
    expect(candidate.reason).toMatch(/grace period/i);

    const requested = await api(
      "POST",
      `/representation-profiles/${profileId}/retention/${seeded.assetId}`
    );
    expect(requested.statusCode, requested.body).toBe(200);
    expect(requested.json()).toMatchObject({ status: "review_required" });
    expect(existsSync(seeded.filePath)).toBe(true);
  });

  it("a protection added after queueing stops the durable worker before recycle", async () => {
    const profileId = await profile();
    const seeded = await seedMovie(profileId);
    await runtime.stop();
    try {
      const requested = await api(
        "POST",
        `/representation-profiles/${profileId}/retention/${seeded.assetId}`
      );
      expect(requested.statusCode, requested.body).toBe(202);
      const protectedResult = await api(
        "PUT",
        `/representation-profiles/${profileId}/retention/${seeded.assetId}/hold`,
        { mode: "protect", reason: "Keep this representation" }
      );
      expect(protectedResult.statusCode, protectedResult.body).toBe(200);
      expect(protectedResult.json().hold).toMatchObject({ mode: "protect", until: null });

      await runtime.start();
      const job = await waitJob(requested.json().jobId as string);
      expect(job.status, job.error ?? undefined).toBe("succeeded");
      expect(JSON.parse(job.result!)).toMatchObject({ status: "review_required" });
      expect(existsSync(seeded.filePath)).toBe(true);
      expect(
        await dbCtx.handle.db
          .selectFrom("movie_representation_files")
          .select("file_asset_id")
          .where("representation_id", "=", seeded.representationId)
          .execute()
      ).toEqual([{ file_asset_id: seeded.assetId }]);
    } finally {
      if (!runtime.engine.isRunning) await runtime.start();
    }
  });

  it("isolates bounded bulk results so one protected row cannot authorize or block another", async () => {
    const profileId = await profile();
    const protectedMovie = await seedMovie(profileId);
    const normalMovie = await seedMovie(profileId);
    const hold = await api(
      "PUT",
      `/representation-profiles/${profileId}/retention/${protectedMovie.assetId}/hold`,
      { mode: "protect", reason: "Keep protected fixture" }
    );
    expect(hold.statusCode, hold.body).toBe(200);

    const response = await api("POST", `/representation-profiles/${profileId}/retention/bulk`, {
      fileAssetIds: [protectedMovie.assetId, normalMovie.assetId],
    });
    expect(response.statusCode, response.body).toBe(202);
    const body = response.json() as {
      requested: number;
      queued: number;
      reviewRequired: number;
      failed: number;
      results: { fileAssetId: string; status: string; result?: { jobId?: string } }[];
    };
    expect(body).toMatchObject({ requested: 2, queued: 1, reviewRequired: 1, failed: 0 });
    expect(
      body.results.find((result) => result.fileAssetId === protectedMovie.assetId)?.status
    ).toBe("review_required");
    const queued = body.results.find((result) => result.fileAssetId === normalMovie.assetId);
    expect(queued?.status).toBe("queued");
    const job = await waitJob(queued!.result!.jobId!);
    expect(job.status, job.error ?? undefined).toBe("succeeded");
    expect(existsSync(protectedMovie.filePath)).toBe(true);
    expect(existsSync(normalMovie.filePath)).toBe(false);
  });

  it("rejects more than 25 bulk selections before any command is requested", async () => {
    const profileId = await profile();
    const response = await api("POST", `/representation-profiles/${profileId}/retention/bulk`, {
      fileAssetIds: Array.from({ length: 26 }, () => randomUUID()),
    });
    expect(response.statusCode).toBe(400);
  });
});
