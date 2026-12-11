import { createHash, randomUUID } from "node:crypto";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { DeletionExecutor } from "@mediarr/storage";
import {
  EpisodeRepresentationRepository,
  makeMediaTarget,
  MovieRepresentationRepository,
  MovieRepository,
  normalizeRepresentationLifecycle,
  RepresentationProfileRepository,
  SeriesRepository,
  type RepresentationSlot,
} from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * Retention is deliberately exercised through the production boundary: forecast → admin HTTP
 * request → durable journal/job → source identity + ownership recheck → scoped Media Truth update.
 * Every fixture is a disposable temporary library; no installed library path is ever touched.
 */
let app: FastifyInstance;
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;
let cookie: string;

const sha = (filePath: string): string =>
  createHash("sha256").update(readFileSync(filePath)).digest("hex");
const oldEnough = (): string => new Date(Date.now() - 3 * 86_400_000).toISOString();

async function api(method: string, url: string, body?: unknown) {
  return app.inject({
    method: method as "GET",
    url: `/api/v1${url}`,
    headers: { cookie },
    ...(body === undefined ? {} : { payload: body as object }),
  });
}

async function waitJob(
  jobId: string
): Promise<{ status: string; result: string | null; error: string | null }> {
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

async function setMode(mode: string): Promise<void> {
  const db = dbCtx.handle.db;
  const existing = await db
    .selectFrom("app_settings")
    .select("key")
    .where("key", "=", "runtime.mode")
    .executeTakeFirst();
  if (existing) {
    await db
      .updateTable("app_settings")
      .set({ value: mode, updated_at: nowIso() })
      .where("key", "=", "runtime.mode")
      .execute();
  } else {
    await db
      .insertInto("app_settings")
      .values({ key: "runtime.mode", value: mode, updated_at: nowIso() })
      .execute();
  }
}

async function managedProfile(domain: "movie" | "series"): Promise<string> {
  const profiles = new RepresentationProfileRepository(dbCtx.handle.db);
  const slots: RepresentationSlot[] = [
    {
      key: "1080p",
      label: "HD keeper",
      qualityProfileId: null,
      rootFolderId: null,
      clientTag: "hd",
      required: true,
      lifecycle: {
        subtitlesEnabled: true,
        subtitleProfileId: null,
        publishToMediaServer: true,
        publishToTdarr: true,
        retention: { mode: "keep", minimumAgeDays: 1 },
      },
    },
    {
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
        retention: { mode: "managed", minimumAgeDays: 1 },
      },
    },
  ];
  return profiles.create({
    name: `Retention ${domain} ${randomUUID().slice(0, 8)}`,
    domain,
    slots,
  });
}

async function registerAsset(filePath: string, bytes: string): Promise<string> {
  const id = randomUUID();
  const createdAt = oldEnough();
  await dbCtx.handle.db
    .insertInto("file_assets")
    .values({
      id,
      path: filePath,
      size_bytes: Buffer.byteLength(bytes),
      mtime: null,
      media_info: null,
      discovered_at: createdAt,
      verified_at: createdAt,
      missing_since: null,
      created_at: createdAt,
      updated_at: nowIso(),
      device_id: null,
      inode: null,
      link_count: null,
      quick_hash: null,
      import_quality: null,
      post_processing_until: null,
    })
    .execute();
  return id;
}

async function seedMovie(): Promise<{
  profileId: string;
  movieId: string;
  hdPath: string;
  uhdPath: string;
  hdAssetId: string;
  uhdAssetId: string;
  hdRepId: string;
  uhdRepId: string;
}> {
  const db = dbCtx.handle.db;
  const profileId = await managedProfile("movie");
  const movies = new MovieRepository(db);
  const movieId = await movies.create({
    title: `Retention movie ${randomUUID().slice(0, 6)}`,
    year: 2024,
  });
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
  const reps = new MovieRepresentationRepository(db);
  const hdRepId = await reps.ensureSlot({
    editionId: edition.id,
    slotKey: "1080p",
    monitored: true,
  });
  const uhdRepId = await reps.ensureSlot({
    editionId: edition.id,
    slotKey: "2160p",
    monitored: true,
  });
  const root = path.join(tmp, `movie-${randomUUID().slice(0, 8)}`);
  const hdPath = path.join(root, "hd", "feature.mkv");
  const uhdPath = path.join(root, "uhd", "feature.mkv");
  mkdirSync(path.dirname(hdPath), { recursive: true });
  mkdirSync(path.dirname(uhdPath), { recursive: true });
  const hdBytes = "HD keeper bytes — must never be recycled";
  const uhdBytes = "UHD managed bytes — safe fixture recycle";
  writeFileSync(hdPath, Buffer.from(hdBytes));
  writeFileSync(uhdPath, Buffer.from(uhdBytes));
  const hdAssetId = await registerAsset(hdPath, hdBytes);
  const uhdAssetId = await registerAsset(uhdPath, uhdBytes);
  await reps.attachFile(hdRepId, hdAssetId);
  await reps.attachFile(uhdRepId, uhdAssetId);
  return { profileId, movieId, hdPath, uhdPath, hdAssetId, uhdAssetId, hdRepId, uhdRepId };
}

async function seedEpisode(): Promise<{
  profileId: string;
  seriesId: string;
  episodeId: string;
  hdPath: string;
  uhdPath: string;
  hdAssetId: string;
  uhdAssetId: string;
  hdRepId: string;
  uhdRepId: string;
}> {
  const db = dbCtx.handle.db;
  const profileId = await managedProfile("series");
  const series = new SeriesRepository(db);
  const seriesId = await series.create({
    title: `Retention series ${randomUUID().slice(0, 6)}`,
    year: 2025,
  });
  await db
    .updateTable("series")
    .set({ representation_profile_id: profileId })
    .where("identity_id", "=", seriesId)
    .execute();
  await series.addSeason(seriesId, 1);
  const episodeId = await series.addEpisode(seriesId, {
    seasonNumber: 1,
    episodeNumber: 1,
    title: "Retention pilot",
  });
  const reps = new EpisodeRepresentationRepository(db);
  const hdRepId = await reps.ensureSlot({
    episodeIdentityId: episodeId,
    slotKey: "1080p",
    monitored: true,
  });
  const uhdRepId = await reps.ensureSlot({
    episodeIdentityId: episodeId,
    slotKey: "2160p",
    monitored: true,
  });
  const root = path.join(tmp, `episode-${randomUUID().slice(0, 8)}`);
  const hdPath = path.join(root, "hd", "s01e01.mkv");
  const uhdPath = path.join(root, "uhd", "s01e01.mkv");
  mkdirSync(path.dirname(hdPath), { recursive: true });
  mkdirSync(path.dirname(uhdPath), { recursive: true });
  const hdBytes = "HD episode keeper bytes — must never be recycled";
  const uhdBytes = "UHD episode managed bytes — safe fixture recycle";
  writeFileSync(hdPath, Buffer.from(hdBytes));
  writeFileSync(uhdPath, Buffer.from(uhdBytes));
  const hdAssetId = await registerAsset(hdPath, hdBytes);
  const uhdAssetId = await registerAsset(uhdPath, uhdBytes);
  await db
    .insertInto("episode_file_mappings")
    .values({ episode_identity_id: episodeId, file_asset_id: hdAssetId })
    .execute();
  await db
    .insertInto("episode_file_mappings")
    .values({ episode_identity_id: episodeId, file_asset_id: uhdAssetId })
    .execute();
  await reps.attachFile(hdRepId, hdAssetId);
  await reps.attachFile(uhdRepId, uhdAssetId);
  return {
    profileId,
    seriesId,
    episodeId,
    hdPath,
    uhdPath,
    hdAssetId,
    uhdAssetId,
    hdRepId,
    uhdRepId,
  };
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-repretention-"));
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

describe("representation retention execution", () => {
  it("keeps forecast evidence and retirement requests inside the administrator boundary", async () => {
    const seeded = await seedMovie();
    const plansBefore = await dbCtx.handle.db.selectFrom("import_plans").select("id").execute();
    const forecast = await app.inject({
      method: "GET",
      url: `/api/v1/representation-profiles/${seeded.profileId}/forecast`,
    });
    const request = await app.inject({
      method: "POST",
      url: `/api/v1/representation-profiles/${seeded.profileId}/retention/${seeded.uhdAssetId}`,
    });

    expect(forecast.statusCode).toBe(401);
    expect(request.statusCode).toBe(401);
    expect(await dbCtx.handle.db.selectFrom("import_plans").select("id").execute()).toHaveLength(
      plansBefore.length
    );
  });

  it("retires only the reviewed movie UHD slot, preserves HD bytes, and tombstones exact reacquisition", async () => {
    await setMode("normal");
    const seeded = await seedMovie();
    const hdHashBefore = sha(seeded.hdPath);
    const forecast = await api("GET", `/representation-profiles/${seeded.profileId}/forecast`);
    expect(forecast.statusCode).toBe(200);
    expect(
      forecast.json().slots.find((slot: { slot: string }) => slot.slot === "2160p")
        .retentionCandidates
    ).toContainEqual(
      expect.objectContaining({
        fileAssetId: seeded.uhdAssetId,
        itemLabel: expect.stringContaining("Retention movie"),
        resourceRef: `movie:${seeded.movieId}`,
      })
    );

    const requested = await api(
      "POST",
      `/representation-profiles/${seeded.profileId}/retention/${seeded.uhdAssetId}`
    );
    expect(requested.statusCode, requested.body).toBe(202);
    expect(requested.json()).toMatchObject({
      status: "queued",
      planId: expect.any(String),
      jobId: expect.any(String),
    });
    const result = await waitJob(requested.json().jobId as string);
    expect(result.status, result.error ?? undefined).toBe("succeeded");
    expect(JSON.parse(result.result!).status).toBe("retired");

    expect(existsSync(seeded.uhdPath)).toBe(false);
    expect(existsSync(seeded.hdPath)).toBe(true);
    expect(sha(seeded.hdPath)).toBe(hdHashBefore);
    expect(
      await dbCtx.handle.db
        .selectFrom("recycle_items")
        .select("id")
        .where("original_path", "=", seeded.uhdPath)
        .execute()
    ).toHaveLength(1);
    expect(
      await dbCtx.handle.db
        .selectFrom("movie_representation_files")
        .select("file_asset_id")
        .where("representation_id", "=", seeded.uhdRepId)
        .execute()
    ).toHaveLength(0);
    expect(
      await dbCtx.handle.db
        .selectFrom("movie_representation_files")
        .select("file_asset_id")
        .where("representation_id", "=", seeded.hdRepId)
        .execute()
    ).toEqual([{ file_asset_id: seeded.hdAssetId }]);
    expect(
      await dbCtx.handle.db
        .selectFrom("movie_representations")
        .select(["monitored", "status"])
        .where("id", "=", seeded.uhdRepId)
        .executeTakeFirst()
    ).toEqual({ monitored: 0, status: "wanted" });
    expect(
      await dbCtx.handle.db
        .selectFrom("file_assets")
        .select("missing_since")
        .where("id", "=", seeded.uhdAssetId)
        .executeTakeFirstOrThrow()
    ).toMatchObject({ missing_since: expect.any(String) });
    expect(
      await dbCtx.handle.db
        .selectFrom("deletion_tombstones")
        .select(["reason", "blocks_reacquire"])
        .where("resource_ref", "=", `movie:${seeded.movieId}#representation=2160p`)
        .where("cleared_at", "is", null)
        .executeTakeFirst()
    ).toEqual({ reason: "retention_pruned", blocks_reacquire: 1 });
    const reacquisition = await runtime.commands.requestAcquisitionSearch(
      makeMediaTarget({ domain: "movie", identityId: seeded.movieId, representationSlot: "2160p" }),
      "retention-e2e"
    );
    expect(reacquisition).toMatchObject({ enqueued: false, planOnly: false });
    expect(reacquisition.reason).toContain("tombstone");
  });

  it("retires an episode representation without deleting its series, episode, or sibling slot", async () => {
    await setMode("normal");
    const seeded = await seedEpisode();
    const hdHashBefore = sha(seeded.hdPath);
    const requested = await api(
      "POST",
      `/representation-profiles/${seeded.profileId}/retention/${seeded.uhdAssetId}`
    );
    expect(requested.statusCode, requested.body).toBe(202);
    expect((await waitJob(requested.json().jobId as string)).status).toBe("succeeded");

    expect(existsSync(seeded.uhdPath)).toBe(false);
    expect(existsSync(seeded.hdPath)).toBe(true);
    expect(sha(seeded.hdPath)).toBe(hdHashBefore);
    expect(
      await dbCtx.handle.db
        .selectFrom("series")
        .select("identity_id")
        .where("identity_id", "=", seeded.seriesId)
        .executeTakeFirst()
    ).toBeTruthy();
    expect(
      await dbCtx.handle.db
        .selectFrom("episodes")
        .select("identity_id")
        .where("identity_id", "=", seeded.episodeId)
        .executeTakeFirst()
    ).toBeTruthy();
    expect(
      await dbCtx.handle.db
        .selectFrom("episode_representation_files")
        .select("file_asset_id")
        .where("representation_id", "=", seeded.uhdRepId)
        .execute()
    ).toHaveLength(0);
    expect(
      await dbCtx.handle.db
        .selectFrom("episode_representation_files")
        .select("file_asset_id")
        .where("representation_id", "=", seeded.hdRepId)
        .execute()
    ).toEqual([{ file_asset_id: seeded.hdAssetId }]);
    expect(
      await dbCtx.handle.db
        .selectFrom("episode_representations")
        .select(["monitored", "status"])
        .where("id", "=", seeded.uhdRepId)
        .executeTakeFirst()
    ).toEqual({ monitored: 0, status: "wanted" });
    expect(
      await dbCtx.handle.db
        .selectFrom("deletion_tombstones")
        .select(["reason", "blocks_reacquire"])
        .where("resource_ref", "=", `episode:${seeded.episodeId}#representation=2160p`)
        .where("cleared_at", "is", null)
        .executeTakeFirst()
    ).toEqual({ reason: "retention_pruned", blocks_reacquire: 1 });
  });

  it("keeps Safe Mode as a durable preview only: no job, filesystem change, or representation mutation", async () => {
    const seeded = await seedMovie();
    const uhdHashBefore = sha(seeded.uhdPath);
    await setMode("safe");
    try {
      const requested = await api(
        "POST",
        `/representation-profiles/${seeded.profileId}/retention/${seeded.uhdAssetId}`
      );
      expect(requested.statusCode, requested.body).toBe(200);
      expect(requested.json()).toMatchObject({ status: "plan_only", planId: expect.any(String) });
      const plan = await dbCtx.handle.db
        .selectFrom("import_plans")
        .select(["status", "op_count"])
        .where("id", "=", requested.json().planId)
        .executeTakeFirstOrThrow();
      expect(plan).toEqual({ status: "planned", op_count: 1 });
      expect(
        await dbCtx.handle.db
          .selectFrom("jobs")
          .select("id")
          .where("type", "=", "representation.retention.prune")
          .where("resource_ref", "=", `movie:${seeded.movieId}`)
          .execute()
      ).toHaveLength(0);
      expect(existsSync(seeded.uhdPath)).toBe(true);
      expect(sha(seeded.uhdPath)).toBe(uhdHashBefore);
      expect(
        await dbCtx.handle.db
          .selectFrom("movie_representation_files")
          .select("file_asset_id")
          .where("representation_id", "=", seeded.uhdRepId)
          .execute()
      ).toEqual([{ file_asset_id: seeded.uhdAssetId }]);
      expect(
        await dbCtx.handle.db
          .selectFrom("movie_representations")
          .select("monitored")
          .where("id", "=", seeded.uhdRepId)
          .executeTakeFirst()
      ).toEqual({ monitored: 1 });
    } finally {
      await setMode("normal");
    }
  });

  it("keeps Shadow Observe as a durable preview only", async () => {
    await setMode("normal");
    const seeded = await seedMovie();
    const uhdHashBefore = sha(seeded.uhdPath);
    await runtime.mode.setObserve(true);
    try {
      const requested = await api(
        "POST",
        `/representation-profiles/${seeded.profileId}/retention/${seeded.uhdAssetId}`
      );
      expect(requested.statusCode, requested.body).toBe(200);
      expect(requested.json()).toMatchObject({ status: "plan_only", planId: expect.any(String) });
      expect(
        await dbCtx.handle.db
          .selectFrom("jobs")
          .select("id")
          .where("type", "=", "representation.retention.prune")
          .where("resource_ref", "=", `movie:${seeded.movieId}`)
          .execute()
      ).toHaveLength(0);
      expect(existsSync(seeded.uhdPath)).toBe(true);
      expect(sha(seeded.uhdPath)).toBe(uhdHashBefore);
      expect(
        await dbCtx.handle.db
          .selectFrom("movie_representation_files")
          .select("file_asset_id")
          .where("representation_id", "=", seeded.uhdRepId)
          .execute()
      ).toEqual([{ file_asset_id: seeded.uhdAssetId }]);
    } finally {
      await runtime.mode.setObserve(false);
    }
  });

  it("rejects a stale browser review when post-processing starts before the server reconstructs it", async () => {
    await setMode("normal");
    const seeded = await seedMovie();
    await dbCtx.handle.db
      .updateTable("file_assets")
      .set({ post_processing_until: new Date(Date.now() + 86_400_000).toISOString() })
      .where("id", "=", seeded.uhdAssetId)
      .execute();
    const planCount = await dbCtx.handle.db.selectFrom("import_plans").select("id").execute();

    const requested = await api(
      "POST",
      `/representation-profiles/${seeded.profileId}/retention/${seeded.uhdAssetId}`
    );

    expect(requested.statusCode, requested.body).toBe(200);
    expect(requested.json()).toMatchObject({ status: "review_required" });
    expect(await dbCtx.handle.db.selectFrom("import_plans").select("id").execute()).toHaveLength(
      planCount.length
    );
    expect(existsSync(seeded.uhdPath)).toBe(true);
    expect(
      await dbCtx.handle.db
        .selectFrom("movie_representation_files")
        .select("file_asset_id")
        .where("representation_id", "=", seeded.uhdRepId)
        .execute()
    ).toEqual([{ file_asset_id: seeded.uhdAssetId }]);
  });

  it("fails closed to needs-review when the policy changes after queueing but before the worker claims it", async () => {
    await setMode("normal");
    const seeded = await seedMovie();
    await runtime.stop();
    try {
      const requested = await api(
        "POST",
        `/representation-profiles/${seeded.profileId}/retention/${seeded.uhdAssetId}`
      );
      expect(requested.statusCode, requested.body).toBe(202);
      const profiles = new RepresentationProfileRepository(dbCtx.handle.db);
      const profile = await profiles.get(seeded.profileId);
      await profiles.update(seeded.profileId, {
        slots: profile!.slots.map((slot) =>
          slot.key === "2160p"
            ? {
                ...slot,
                lifecycle: {
                  ...normalizeRepresentationLifecycle(slot.lifecycle),
                  retention: { mode: "keep", minimumAgeDays: 1 },
                },
              }
            : slot
        ),
      });

      await runtime.start();
      const result = await waitJob(requested.json().jobId as string);
      expect(result.status, result.error ?? undefined).toBe("succeeded");
      expect(JSON.parse(result.result!)).toMatchObject({ status: "review_required" });
      expect(
        await dbCtx.handle.db
          .selectFrom("import_plans")
          .select("status")
          .where("id", "=", requested.json().planId)
          .executeTakeFirst()
      ).toEqual({ status: "needs_review" });
      expect(existsSync(seeded.uhdPath)).toBe(true);
      expect(
        await dbCtx.handle.db
          .selectFrom("movie_representation_files")
          .select("file_asset_id")
          .where("representation_id", "=", seeded.uhdRepId)
          .execute()
      ).toEqual([{ file_asset_id: seeded.uhdAssetId }]);
    } finally {
      if (!runtime.engine.isRunning) await runtime.start();
    }
  });

  it("completes Media Truth after a restart that occurs after the recycle journal but before finalization", async () => {
    await setMode("normal");
    const seeded = await seedMovie();
    await runtime.stop();
    try {
      const requested = await api(
        "POST",
        `/representation-profiles/${seeded.profileId}/retention/${seeded.uhdAssetId}`
      );
      expect(requested.statusCode, requested.body).toBe(202);
      const journal = new DeletionExecutor(dbCtx.handle.db, runtime.ownership, runtime.recycleBin);
      const recycled = await journal.execute(
        requested.json().planId as string,
        "test crash boundary: recycle completed before Media Truth finalization"
      );
      expect(recycled).toMatchObject({ status: "completed", recycledFiles: [seeded.uhdPath] });
      expect(existsSync(seeded.uhdPath)).toBe(false);
      // This is the simulated crash boundary: the source journal has proof, but the slot still
      // owns the missing asset until the restarted durable job completes it.
      expect(
        await dbCtx.handle.db
          .selectFrom("movie_representation_files")
          .select("file_asset_id")
          .where("representation_id", "=", seeded.uhdRepId)
          .execute()
      ).toEqual([{ file_asset_id: seeded.uhdAssetId }]);

      await runtime.start();
      const result = await waitJob(requested.json().jobId as string);
      expect(result.status, result.error ?? undefined).toBe("succeeded");
      expect(JSON.parse(result.result!)).toMatchObject({ status: "retired", replayed: true });
      expect(
        await dbCtx.handle.db
          .selectFrom("movie_representation_files")
          .select("file_asset_id")
          .where("representation_id", "=", seeded.uhdRepId)
          .execute()
      ).toHaveLength(0);
      expect(
        await dbCtx.handle.db
          .selectFrom("movie_representations")
          .select("monitored")
          .where("id", "=", seeded.uhdRepId)
          .executeTakeFirst()
      ).toEqual({ monitored: 0 });
      expect(
        await dbCtx.handle.db
          .selectFrom("import_plans")
          .select("status")
          .where("id", "=", requested.json().planId)
          .executeTakeFirst()
      ).toEqual({ status: "completed" });
    } finally {
      if (!runtime.engine.isRunning) await runtime.start();
    }
  });

  it("fails closed to a durable review when the reviewed bytes are physically shared", async () => {
    await setMode("normal");
    const seeded = await seedMovie();
    const sharedPath = path.join(path.dirname(seeded.uhdPath), "another-owner.mkv");
    linkSync(seeded.uhdPath, sharedPath);
    const sharedAssetId = await registerAsset(
      sharedPath,
      "UHD managed bytes — safe fixture recycle"
    );
    await runtime.ownership.ingestLibraryFile(sharedAssetId, sharedPath);

    const requested = await api(
      "POST",
      `/representation-profiles/${seeded.profileId}/retention/${seeded.uhdAssetId}`
    );
    expect(requested.statusCode, requested.body).toBe(200);
    expect(requested.json()).toMatchObject({
      status: "review_required",
      planId: expect.any(String),
      sharedPreserved: [seeded.uhdPath],
    });
    expect(
      await dbCtx.handle.db
        .selectFrom("import_plans")
        .select("status")
        .where("id", "=", requested.json().planId)
        .executeTakeFirst()
    ).toEqual({ status: "needs_review" });
    expect(
      await dbCtx.handle.db
        .selectFrom("jobs")
        .select("id")
        .where("type", "=", "representation.retention.prune")
        .where("resource_ref", "=", `movie:${seeded.movieId}`)
        .execute()
    ).toHaveLength(0);
    expect(existsSync(seeded.uhdPath)).toBe(true);
    expect(existsSync(sharedPath)).toBe(true);
    expect(
      await dbCtx.handle.db
        .selectFrom("movie_representation_files")
        .select("file_asset_id")
        .where("representation_id", "=", seeded.uhdRepId)
        .execute()
    ).toEqual([{ file_asset_id: seeded.uhdAssetId }]);
  });
});
