import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@mediarr/config";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import {
  EpisodeRepresentationRepository,
  MovieRepository,
  MovieRepresentationRepository,
  SeriesRepository,
} from "@mediarr/domain";
import { captureDurableMediaIntegrityEvidence } from "@mediarr/storage";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { ensureDefaultPolicies } from "./services/policy.js";
import {
  activateMovieRepresentation,
  activateSeriesRepresentation,
} from "./services/compatRepresentation.js";

/**
 * Corruption repair recycles exactly one file with FRESH full-decode corruption evidence, keeps
 * its item monitored (so the Hunt re-acquires it) and refuses stale, shared or changed reviews.
 */
let app: FastifyInstance, dbCtx: TestDbContext, runtime: Runtime, tmp: string, cookie: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-corruption-repair-"));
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
  await ensureDefaultPolicies(dbCtx.handle.db);
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
  await runtime.mode.setObserve(false);
}, 120_000);
afterAll(async () => {
  await runtime.stop();
  await app.close();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

async function setMode(mode: string) {
  const db = dbCtx.handle.db;
  await db.deleteFrom("app_settings").where("key", "=", "runtime.mode").execute();
  await db
    .insertInto("app_settings")
    .values({ key: "runtime.mode", value: mode, updated_at: nowIso() })
    .execute();
}

const root = (domain: "movie" | "series") =>
  runtime.workbench.roots().find((r) => r.kind === "library" && r.domain === domain)!.path;

async function asset(filePath: string, corrupt: boolean) {
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, `bytes of ${filePath}`);
  let mediaInfo: string | null = null;
  if (corrupt) {
    const captured = await captureDurableMediaIntegrityEvidence(filePath, {
      hasAudio: false,
      corruptionRunner: async () => ({ ok: false, failureKind: "decode_frame_errors", contentProtection: "clear", diagnostics: ["decode error at 00:12:01"] }),
      toolVersionRunner: async () => "ffmpeg fixture decoder",
    });
    if (captured.status !== "captured") throw new Error("fixture changed while capturing");
    mediaInfo = JSON.stringify({ integrity: captured.record });
  }
  const id = randomUUID();
  const now = nowIso();
  await dbCtx.handle.db
    .insertInto("file_assets")
    .values({
      id,
      path: filePath,
      size_bytes: 10,
      mtime: null,
      media_info: mediaInfo,
      discovered_at: now,
      verified_at: null,
      missing_since: null,
      created_at: now,
      updated_at: now,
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

async function seedMovie() {
  const db = dbCtx.handle.db;
  const title = `Corrupt-${randomUUID().slice(0, 6)}`;
  const movieId = await new MovieRepository(db).create({ title, year: 2020 });
  await activateMovieRepresentation(db, movieId, { slotKey: "1080p", label: "HD" });
  await activateMovieRepresentation(db, movieId, { slotKey: "2160p", label: "UHD" });
  const edition = await db
    .selectFrom("movie_editions")
    .select("id")
    .where("movie_identity_id", "=", movieId)
    .where("is_default", "=", 1)
    .executeTakeFirstOrThrow();
  const reps = new MovieRepresentationRepository(db);
  const folder = path.join(root("movie"), title);
  const ids: Record<string, { rep: string; file: string; path: string }> = {};
  for (const [slotKey, corrupt] of [
    ["1080p", true],
    ["2160p", false],
  ] as const) {
    const rep = await reps.ensureSlot({ editionId: edition.id, slotKey, monitored: true });
    await db
      .updateTable("movie_representations")
      .set({ status: "filled" })
      .where("id", "=", rep)
      .execute();
    const filePath = path.join(folder, `${slotKey}.mkv`);
    const file = await asset(filePath, corrupt);
    await reps.attachFile(rep, file);
    ids[slotKey] = { rep, file, path: filePath };
  }
  return { movieId, title, ids };
}

const review = (assetId: string) =>
  app.inject({
    method: "GET",
    url: `/api/v1/library/integrity/corruption/${assetId}/repair-review`,
    headers: { cookie },
  });
const repair = (assetId: string, body: unknown) =>
  app.inject({
    method: "POST",
    url: `/api/v1/library/integrity/corruption/${assetId}/repair`,
    headers: { cookie },
    payload: body as Record<string, unknown>,
  });

describe("corruption repair", () => {
  it("preserves bytes when its real durable job is cancelled at the final recycle boundary", async () => {
    const { ids } = await seedMovie();
    const file = ids["1080p"]!;
    const db = dbCtx.handle.db;
    const actor = await db.selectFrom("users").select("id").where("username", "=", "admin").executeTakeFirstOrThrow();
    const reviewed = await runtime.integrityRepairs.createPlan("corruption.recycle", { assetId: file.file }, actor.id, { adult: false }, randomUUID());
    const original = runtime.recycleBin.recycleFileReviewedFenced!.bind(runtime.recycleBin);
    let cancelled = false;
    const spy = vi.spyOn(runtime.recycleBin, "recycleFileReviewedFenced").mockImplementation(async (...args) => {
      const affected = await db.updateTable("jobs").set({ cancel_requested: 1 }).where("type", "=", "integrity.repair-execute").where("status", "=", "running").executeTakeFirst();
      cancelled = Number(affected.numUpdatedRows) === 1;
      return original(...args);
    });
    try {
      const job = await runtime.integrityRepairs.execute(reviewed.plan.id, reviewed.token, actor.id, { adult: false }, randomUUID());
      await expect.poll(async () => (await runtime.engine.get(job.jobId))?.status, { timeout: 5000 }).toMatch(/succeeded|failed|cancelled/);
      expect(cancelled).toBe(true);
      expect(existsSync(file.path)).toBe(true);
      expect(existsSync(ids["2160p"]!.path)).toBe(true);
      expect((await runtime.integrityRepairs.getPlan(reviewed.plan.id, { adult: false })).status).not.toBe("completed");
      expect(await db.selectFrom("recycle_items").select("id").where("original_path", "=", file.path).execute()).toEqual([]);
    } finally { spy.mockRestore(); }
  });
  it("refuses an administrator revoked immediately before the reviewed recycle consumes bytes", async () => {
    const { ids } = await seedMovie();
    const file = ids["1080p"]!;
    const body = (await review(file.file)).json();
    const db = dbCtx.handle.db;
    const actor = await db.selectFrom("users").select("id").where("username", "=", "admin").executeTakeFirstOrThrow();
    const original = runtime.recycleBin.recycleFile.bind(runtime.recycleBin);
    const fenced = runtime.recycleBin.recycleFileReviewedFenced!.bind(runtime.recycleBin);
    let revoked = false;
    const revoke = async () => {
      revoked = true;
      await db.updateTable("users").set({ disabled_at: nowIso() }).where("id", "=", actor.id).execute();
    };
    const plainSpy = vi.spyOn(runtime.recycleBin, "recycleFile").mockImplementation(async (...args) => {
      await revoke(); return original(...args);
    });
    const fencedSpy = vi.spyOn(runtime.recycleBin, "recycleFileReviewedFenced").mockImplementation(async (...args) => {
      await revoke(); return fenced(...args);
    });
    try {
      const result = await repair(file.file, { version: 1, expectedRevision: body.revision, reviewToken: body.reviewToken });
      expect(revoked).toBe(true);
      expect(existsSync(file.path)).toBe(true);
      expect(existsSync(ids["2160p"]!.path)).toBe(true);
      expect(result.json()).not.toMatchObject({ status: "removed" });
      expect(await db.selectFrom("recycle_items").select("id").where("original_path", "=", file.path).execute()).toEqual([]);
    } finally {
      plainSpy.mockRestore(); fencedSpy.mockRestore();
      await db.updateTable("users").set({ disabled_at: null }).where("id", "=", actor.id).execute();
    }
  });
  it("recycles only the corrupt movie file and keeps the movie monitored for re-acquisition", async () => {
    const { movieId, title, ids } = await seedMovie();
    const reviewed = await review(ids["1080p"]!.file);
    expect(reviewed.statusCode).toBe(200);
    const body = reviewed.json();
    expect(body.owner).toMatchObject({ kind: "movie", identityId: movieId, title, episode: null });
    expect(body.file.relativePath).toBe(`${title}/1080p.mkv`);
    expect(JSON.stringify(body)).not.toContain(root("movie"));
    expect(body.runtime).toMatchObject({ canMutate: true, filesPlanOnly: false });

    const result = await repair(ids["1080p"]!.file, {
      version: 1,
      expectedRevision: body.revision,
      reviewToken: body.reviewToken,
    });
    expect(result.statusCode).toBe(200);
    expect(result.json()).toMatchObject({
      status: "removed",
      filesRecycled: 1,
      filesStillOnDisk: 0,
    });
    expect(existsSync(ids["1080p"]!.path)).toBe(false);
    expect(existsSync(ids["2160p"]!.path)).toBe(true);
    const db = dbCtx.handle.db;
    const movie = await db
      .selectFrom("movies")
      .select("monitored")
      .where("identity_id", "=", movieId)
      .executeTakeFirstOrThrow();
    expect(movie.monitored).toBe(1);
    const statuses = await db
      .selectFrom("movie_representations")
      .select(["id", "status"])
      .where("id", "in", [ids["1080p"]!.rep, ids["2160p"]!.rep])
      .execute();
    expect(Object.fromEntries(statuses.map((r) => [r.id, r.status]))).toEqual({
      [ids["1080p"]!.rep]: "wanted",
      [ids["2160p"]!.rep]: "filled",
    });
    // A second attempt finds no present file to repair.
    expect((await review(ids["1080p"]!.file)).statusCode).toBe(404);
  });

  it("repairs one episode file of a series without touching its siblings", async () => {
    const db = dbCtx.handle.db;
    const series = new SeriesRepository(db);
    const title = `CorruptShow-${randomUUID().slice(0, 6)}`;
    const seriesId = await series.create({ title, year: 2021 });
    await series.addSeason(seriesId, 1);
    await activateSeriesRepresentation(db, seriesId, { slotKey: "1080p", label: "HD" });
    const reps = new EpisodeRepresentationRepository(db);
    const files: string[] = [];
    const episodeIds: string[] = [];
    for (const episodeNumber of [1, 2]) {
      const episodeId = await series.addEpisode(seriesId, {
        seasonNumber: 1,
        episodeNumber,
        title: `E${episodeNumber}`,
      });
      episodeIds.push(episodeId);
      const rep = await reps.ensureSlot({
        episodeIdentityId: episodeId,
        slotKey: "1080p",
        monitored: true,
      });
      const filePath = path.join(root("series"), title, `s01e0${episodeNumber}.mkv`);
      const file = await asset(filePath, episodeNumber === 1);
      await db
        .insertInto("episode_file_mappings")
        .values({ episode_identity_id: episodeId, file_asset_id: file })
        .execute();
      await reps.attachFile(rep, file);
      files.push(filePath);
    }
    const assetRow = await db
      .selectFrom("file_assets")
      .select("id")
      .where("path", "=", files[0]!)
      .executeTakeFirstOrThrow();
    const reviewed = (await review(assetRow.id)).json();
    expect(reviewed.owner).toMatchObject({
      kind: "series",
      identityId: seriesId,
      episode: { identityId: episodeIds[0], seasonNumber: 1, episodeNumber: 1 },
    });
    const result = await repair(assetRow.id, {
      version: 1,
      expectedRevision: reviewed.revision,
      reviewToken: reviewed.reviewToken,
    });
    expect(result.json()).toMatchObject({ status: "removed", filesRecycled: 1 });
    expect(existsSync(files[0]!)).toBe(false);
    expect(existsSync(files[1]!)).toBe(true);
  });

  it("refuses healthy, stale or shared files and a forged or outdated review", async () => {
    const { ids } = await seedMovie();
    expect((await review(ids["2160p"]!.file)).statusCode).toBe(409); // healthy: no evidence
    const reviewed = (await review(ids["1080p"]!.file)).json();
    expect(
      (
        await repair(ids["1080p"]!.file, {
          version: 1,
          expectedRevision: reviewed.revision,
          reviewToken: "0".repeat(64),
        })
      ).statusCode
    ).toBe(409);
    // Changed bytes make the evidence stale: review and repair both refuse.
    writeFileSync(ids["1080p"]!.path, "replaced bytes after the decode");
    expect((await review(ids["1080p"]!.file)).statusCode).toBe(409);
    expect(
      (
        await repair(ids["1080p"]!.file, {
          version: 1,
          expectedRevision: reviewed.revision,
          reviewToken: reviewed.reviewToken,
        })
      ).statusCode
    ).toBe(409);

    // A corrupt file shared by two movies is never repaired from one of them.
    const shared = await seedMovie();
    const other = await new MovieRepository(dbCtx.handle.db).create({
      title: `Other-${randomUUID().slice(0, 6)}`,
    });
    const otherEdition = await dbCtx.handle.db
      .selectFrom("movie_editions")
      .select("id")
      .where("movie_identity_id", "=", other)
      .executeTakeFirstOrThrow();
    await dbCtx.handle.db
      .insertInto("movie_edition_files")
      .values({ edition_id: otherEdition.id, file_asset_id: shared.ids["1080p"]!.file } as never)
      .execute();
    const sharedReview = await review(shared.ids["1080p"]!.file);
    expect(sharedReview.statusCode).toBe(409);
    expect(sharedReview.json().message).toMatch(/shared by more than one/);
    expect(existsSync(shared.ids["1080p"]!.path)).toBe(true);
  });

  it("re-wants only the repaired slot, not another slot whose file is merely unavailable", async () => {
    const { ids } = await seedMovie();
    const db = dbCtx.handle.db;
    // The UHD file is on an unmounted disk: recorded missing, slot still filled.
    await db
      .updateTable("file_assets")
      .set({ missing_since: nowIso() })
      .where("id", "=", ids["2160p"]!.file)
      .execute();
    const reviewed = (await review(ids["1080p"]!.file)).json();
    const result = await repair(ids["1080p"]!.file, {
      version: 1,
      expectedRevision: reviewed.revision,
      reviewToken: reviewed.reviewToken,
    });
    expect(result.json()).toMatchObject({ status: "removed", filesRecycled: 1 });
    const statuses = await db
      .selectFrom("movie_representations")
      .select(["id", "status"])
      .where("id", "in", [ids["1080p"]!.rep, ids["2160p"]!.rep])
      .execute();
    expect(Object.fromEntries(statuses.map((r) => [r.id, r.status]))).toEqual({
      [ids["1080p"]!.rep]: "wanted",
      [ids["2160p"]!.rep]: "filled",
    });
  });

  it("is planned only in Safe Mode and leaves the file in place", async () => {
    const { ids } = await seedMovie();
    await setMode("safe");
    try {
      const reviewed = (await review(ids["1080p"]!.file)).json();
      expect(reviewed.runtime).toMatchObject({ canMutate: true, filesPlanOnly: true });
      const result = await repair(ids["1080p"]!.file, {
        version: 1,
        expectedRevision: reviewed.revision,
        reviewToken: reviewed.reviewToken,
      });
      expect(result.json()).toMatchObject({ status: "plan_only", filesRecycled: 0 });
      expect(existsSync(ids["1080p"]!.path)).toBe(true);
    } finally {
      await setMode("normal");
    }
  });
});
