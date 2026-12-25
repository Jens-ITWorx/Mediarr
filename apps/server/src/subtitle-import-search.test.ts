import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { MovieRepository } from "@mediarr/domain";
import { createRuntime, type Runtime } from "./services/runtime.js";
import {
  SUBTITLE_IMPORT_SEARCH_DELAY_MS,
  importedVideoFileAssetIds,
  readSubtitleWanted,
  recordSubtitleEvaluation,
} from "./services/subtitleSearchState.js";

// Audit 2026-12-24, finding 1: a new video file waited for the subtitle sweep's UUID cursor to come
// round (weeks in a large library). Imports now queue a targeted search for their own files.

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanup.length) await cleanup.pop()!();
});

const ANALYSED = JSON.stringify({ audio: [{ codec: "aac", channels: 2, language: "ja" }], subtitles: [] });

async function fixture() {
  const database = await createSqliteTestDb();
  cleanup.push(database.cleanup);
  const db = database.handle.db;
  const at = nowIso();
  await db
    .insertInto("language_profiles")
    .values({
      id: randomUUID(),
      name: "English",
      requirements: JSON.stringify([
        { language: "en", forced: "no", hearingImpaired: "no", cutoffScore: 70, minScore: 0 },
      ]),
      audio_exclusions: "[]",
      equivalences: "{}",
      created_at: at,
    })
    .execute();
  const movies = new MovieRepository(db);
  const addFile = async (
    name: string,
    options: { mediaInfo?: string | null; createdAt?: string; bind?: boolean } = {}
  ) => {
    const id = randomUUID();
    const filePath = path.resolve("synthetic-subtitle-import", name, `${name}.mkv`);
    await db
      .insertInto("file_assets")
      .values({
        id, path: filePath, size_bytes: 100, mtime: null,
        media_info: options.mediaInfo === undefined ? ANALYSED : options.mediaInfo,
        discovered_at: options.createdAt ?? at, verified_at: at, missing_since: null,
        created_at: options.createdAt ?? at, updated_at: at, device_id: null, inode: null,
        link_count: null, quick_hash: null, import_quality: null, import_revision: null,
        post_processing_until: null,
      })
      .execute();
    if (options.bind !== false) {
      const movieId = await movies.create({ title: name, year: 2024, monitored: true });
      const edition = await db
        .selectFrom("movie_editions")
        .select("id")
        .where("movie_identity_id", "=", movieId)
        .executeTakeFirstOrThrow();
      await movies.attachFile(edition.id, id);
    }
    return { id, path: filePath };
  };
  return { db, addFile };
}

async function startedRuntime(db: Db): Promise<Runtime> {
  const dir = await mkdtemp(path.join(tmpdir(), "mediarr-subtitle-import-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const runtime = createRuntime(db, { dataDir: dir, pollMs: 10 });
  cleanup.push(() => runtime.stop());
  await db.updateTable("app_settings").set({ value: "0" }).where("key", "=", "runtime.denyAllSideEffects").execute();
  return runtime;
}

async function settled(runtime: Runtime, jobId: string) {
  await vi.waitFor(async () => {
    expect(["succeeded", "failed"]).toContain((await runtime.engine.get(jobId))?.status);
  }, { timeout: 10_000 });
  return (await runtime.engine.get(jobId))!;
}

describe("import-triggered subtitle search", () => {
  it("queues a targeted search for an imported movie file right after import.grab", async () => {
    const { db, addFile } = await fixture();
    const file = await addFile("Imported Movie");
    const runtime = await startedRuntime(db);
    const grabId = randomUUID();
    const planId = randomUUID();
    const at = nowIso();
    await db.insertInto("grabs").values({
      id: grabId, actor_user_id: null, release_title: "Imported.Movie.2024.1080p", resource_ref: `movie:${randomUUID()}`,
      indexer_id: null, download_client_id: null, external_client_job_id: null, status: "completed",
      grabbed_at: at, completed_at: at, import_plan_id: null, correlation_id: grabId, stall_strikes: null,
      last_progress: 1, last_progress_at: at, failure_reason: null, output_path: null, representation_slot: null,
      representation_slot_id: null, representation_slot_key: null, idempotency_key: null,
    }).execute();
    await db.insertInto("import_plans").values({ id: planId, status: "completed",
      plan: JSON.stringify({ id: planId, files: [{ role: "media", targetPath: file.path }] }),
      correlation_id: grabId, created_at: at, updated_at: at, completed_at: at, error: null, op_count: 1 }).execute();
    vi.spyOn(runtime.orchestrator, "importCompleted").mockImplementation(async () => {
      await db.updateTable("grabs").set({ status: "imported", import_plan_id: planId }).where("id", "=", grabId).execute();
      return { status: "imported", planId, importedFiles: [file.path], replacedFiles: [], reason: null } as never;
    });
    const before = Date.now();
    const importJob = await runtime.engine.enqueue("import.grab", { grabId }, { maxAttempts: 1 });
    await runtime.engine.start();
    await vi.waitFor(async () => {
      const job = await runtime.engine.get(importJob);
      expect(job?.status, job?.error ?? "").toBe("succeeded");
    }, { timeout: 10_000 });
    const queued = await db
      .selectFrom("jobs")
      .select(["payload", "run_at", "correlation_id"])
      .where("type", "=", "subtitles.search-files")
      .execute();
    expect(queued).toHaveLength(1);
    expect(JSON.parse(queued[0]!.payload!)).toEqual({ fileAssetIds: [file.id] });
    // a follow-up of the import job: it shares the import's correlation
    expect(queued[0]!.correlation_id).toBe((await runtime.engine.get(importJob))!.correlation_id);
    // the import's Media Truth analysis gets a head start
    expect(Date.parse(queued[0]!.run_at)).toBeGreaterThanOrEqual(before + SUBTITLE_IMPORT_SEARCH_DELAY_MS - 1_000);
  });

  it("searches the given files now, records the evaluation and fills the Wanted report", async () => {
    const { db, addFile } = await fixture();
    const file = await addFile("Fresh Movie");
    const runtime = await startedRuntime(db);
    const jobId = await runtime.engine.enqueue("subtitles.search-files", { fileAssetIds: [file.id] });
    await runtime.engine.start();
    const job = await settled(runtime, jobId);
    expect(job.status).toBe("succeeded");
    expect(await db.selectFrom("subtitle_search_state").select(["file_asset_id", "trigger", "wanted_count"]).execute())
      .toEqual([{ file_asset_id: file.id, trigger: "import", wanted_count: 1 }]);
    const report = await readSubtitleWanted(db);
    expect(report.total).toBe(1);
    expect(report.entries[0]).toMatchObject({ mediaFileAssetId: file.id, requirement: { language: "en" } });
    expect(report.entries[0]!.reason).toContain("no en subtitle");
  });

  it("waits for a fresh file's media analysis and leaves a long-unanalysed one to the sweep", async () => {
    const { db, addFile } = await fixture();
    const fresh = await addFile("Unanalysed Fresh", { mediaInfo: null });
    const stale = await addFile("Unanalysed Old", {
      mediaInfo: null,
      createdAt: new Date(Date.now() - 2 * 60 * 60_000).toISOString(),
    });
    const runtime = await startedRuntime(db);
    const deferred = await runtime.engine.enqueue("subtitles.search-files", { fileAssetIds: [fresh.id] });
    const skipped = await runtime.engine.enqueue("subtitles.search-files", { fileAssetIds: [stale.id] });
    await runtime.engine.start();
    await vi.waitFor(async () => {
      expect((await runtime.engine.get(skipped))?.status).toBe("succeeded");
      const job = await runtime.engine.get(deferred);
      expect(job?.status).toBe("queued");
      expect(job?.error ?? "").toContain("DEFERRED");
    }, { timeout: 10_000 });
    expect(Date.parse((await runtime.engine.get(deferred))!.run_at)).toBeGreaterThan(Date.now());
    expect(await db.selectFrom("subtitle_search_state").select("file_asset_id").execute()).toEqual([]);
  });

  it("only targets present, non-adult files bound to a movie or an episode", async () => {
    const { db, addFile } = await fixture();
    const movie = await addFile("Bound Movie");
    const loose = await addFile("Loose File", { bind: false });
    const adult = await addFile("Adult Scene");
    const scene = randomUUID(), at = nowIso();
    await db.insertInto("media_identities")
      .values({ id: scene, kind: "scene", created_at: at, updated_at: at } as never).execute();
    await db.insertInto("adult_scenes").values({
      identity_id: scene, title: "Adult Scene", studio: null, site: null, release_date: null,
      performers: null, monitored: 1, file_asset_id: adult.id,
    } as never).execute();
    expect(await importedVideoFileAssetIds(db, { paths: [movie.path, loose.path, adult.path] })).toEqual([movie.id]);
    expect(await importedVideoFileAssetIds(db, { fileAssetIds: [movie.id, loose.id, adult.id] })).toEqual([movie.id]);
  });

  it("replaces a file's wanted rows on every evaluation and drops them with the file", async () => {
    const { db, addFile } = await fixture();
    const file = await addFile("Re-evaluated");
    const requirement = { language: "en", forced: "no", hearingImpaired: "no" };
    await recordSubtitleEvaluation(db, file.id, "sweep", [
      { requirement, reason: "no en subtitle", existingScore: null },
      { requirement: { ...requirement, language: "nl" }, reason: "no nl subtitle", existingScore: null },
    ]);
    expect((await readSubtitleWanted(db)).total).toBe(2);
    await recordSubtitleEvaluation(db, file.id, "import", [
      { requirement: { ...requirement, language: "nl" }, reason: "below cutoff", existingScore: 40 },
    ]);
    const report = await readSubtitleWanted(db);
    expect(report.total).toBe(1);
    expect(report.entries[0]).toMatchObject({ requirement: { language: "nl" }, reason: "below cutoff", existingScore: 40 });
    await db.deleteFrom("file_assets").where("id", "=", file.id).execute();
    expect(await db.selectFrom("subtitle_search_state").selectAll().execute()).toEqual([]);
    expect(await db.selectFrom("subtitle_wanted").selectAll().execute()).toEqual([]);
  });
});
