import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { nowIso, type Db } from "@mediarr/database";
import { createSqliteTestDb } from "@mediarr/database/testing";
import { JobEngine, type JobContext } from "@mediarr/jobs";
import { PodcastEpisodeImport } from "@mediarr/podcasts";
import { PeriodicalIssueImport } from "@mediarr/periodicals";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { dispatchDirectPostImport } from "./services/postImportDispatch.js";

// Audit 2026-12-24, finding 3: podcast episodes, periodical issues and creator media are imported
// without a grab, so they never reached the post-import processors (Media Truth, Plex/Jellyfin
// refresh, reader-library refresh) and never notified.

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  while (cleanup.length) await cleanup.pop()!();
});

async function fixture() {
  const database = await createSqliteTestDb();
  cleanup.push(database.cleanup);
  const db = database.handle.db;
  const at = nowIso();
  const addAsset = async (name: string) => {
    const filePath = path.resolve("synthetic-direct-import", name);
    await db.insertInto("file_assets").values({
      id: randomUUID(), path: filePath, size_bytes: 100, mtime: null, media_info: null,
      discovered_at: at, verified_at: at, missing_since: null, created_at: at, updated_at: at,
      device_id: null, inode: null, link_count: null, quick_hash: null, import_quality: null,
      import_revision: null, post_processing_until: null,
    }).execute();
    return filePath;
  };
  const plexId = randomUUID();
  await db.insertInto("integrations").values({
    id: plexId, kind: "plex", name: "Plex", settings: JSON.stringify({ url: "http://127.0.0.1:9" }),
    enabled: 1, last_health: null, last_health_at: null, created_at: at, updated_at: at,
  } as never).execute();
  return { db, addAsset, plexId };
}

async function startedRuntime(db: Db): Promise<Runtime> {
  const dir = await mkdtemp(path.join(tmpdir(), "mediarr-direct-import-"));
  cleanup.push(() => rm(dir, { recursive: true, force: true }));
  const runtime = createRuntime(db, { dataDir: dir, pollMs: 10 });
  cleanup.push(() => runtime.stop());
  await db.updateTable("app_settings").set({ value: "0" }).where("key", "=", "runtime.denyAllSideEffects").execute();
  return runtime;
}

async function followUps(db: Db, file: string) {
  const refresh = (await db.selectFrom("outbox").select(["kind", "payload"]).where("kind", "=", "mediaserver.refresh").execute())
    .map((row) => JSON.parse(row.payload) as { paths: string[] });
  const analyze = (await db.selectFrom("jobs").select("payload").where("type", "=", "media.analyze").execute())
    .map((row) => JSON.parse(row.payload ?? "null") as { paths: string[] });
  return {
    refresh: refresh.filter((payload) => payload.paths.includes(file)).length,
    analyze: analyze.filter((payload) => payload.paths.includes(file)).length,
  };
}

describe("direct imports run the post-import processors", () => {
  it("refreshes the media server, analyses and publishes a newly imported podcast episode", async () => {
    const { db, addAsset } = await fixture();
    const file = await addAsset("episode.mp3");
    const absId = randomUUID();
    await db.insertInto("integrations").values({
      id: absId, kind: "audiobookshelf", name: "ABS", settings: JSON.stringify({ url: "http://127.0.0.1:9" }),
      enabled: 1, last_health: null, last_health_at: null, created_at: nowIso(), updated_at: nowIso(),
    } as never).execute();
    await db.insertInto("integrations").values({
      id: randomUUID(), kind: "audiobookshelf", name: "ABS off", settings: "{}",
      enabled: 0, last_health: null, last_health_at: null, created_at: nowIso(), updated_at: nowIso(),
    } as never).execute();
    const runtime = await startedRuntime(db);
    vi.spyOn(PodcastEpisodeImport.prototype, "downloadAndImport").mockResolvedValue({
      status: "imported", file, reason: null,
    } as never);
    const episodeId = randomUUID();
    const jobId = await runtime.engine.enqueue("podcasts.download", { episodeId }, { maxAttempts: 1 });
    await runtime.engine.start();
    await vi.waitFor(async () => {
      expect((await runtime.engine.get(jobId))?.status).toBe("succeeded");
    }, { timeout: 10_000 });
    expect(await followUps(db, file)).toEqual({ refresh: 1, analyze: 1 });
    const imported = await db.selectFrom("events").select(["type", "resource_ref"])
      .where("type", "=", "podcast.episode.imported").execute();
    expect(imported).toEqual([{ type: "podcast.episode.imported", resource_ref: `podcast-episode:${episodeId}` }]);
    // finding 6: the episode goes to every enabled Audiobookshelf podcast library
    const published = await db.selectFrom("jobs").select(["payload", "resource_ref"])
      .where("type", "=", "podcasts.publish").execute();
    expect(published.map((row) => JSON.parse(row.payload))).toEqual([
      { episodeId, integrationId: absId, folder: path.dirname(file) },
    ]);
    expect(published[0]!.resource_ref).toBe(`podcast-episode:${episodeId}`);
  });

  it("refreshes the media server for a newly imported periodical issue", async () => {
    const { db, addAsset } = await fixture();
    const file = await addAsset("issue.pdf");
    const runtime = await startedRuntime(db);
    vi.spyOn(PeriodicalIssueImport.prototype, "downloadAndImport").mockResolvedValue({
      status: "imported", file, reason: null,
    } as never);
    const jobId = await runtime.engine.enqueue("periodicals.download", { issueId: randomUUID(), manual: true }, { maxAttempts: 1 });
    await runtime.engine.start();
    await vi.waitFor(async () => {
      expect((await runtime.engine.get(jobId))?.status).toBe("succeeded");
    }, { timeout: 10_000 });
    expect((await followUps(db, file)).refresh).toBe(1);
  });

  it("never dispatches twice for one importing job, and never for a file that is gone", async () => {
    const { db, addAsset, plexId } = await fixture();
    const file = await addAsset("video.mkv");
    const engine = new JobEngine(db);
    const jobId = await engine.enqueue("creator.acquire", { mediaId: randomUUID() });
    const ctx = {
      jobId, correlationId: jobId,
      withActiveTransaction: <T>(work: (trx: Db) => Promise<T>) => db.transaction().execute(work),
    } as JobContext;
    const plan = { steps: [
      { kind: "outbox" as const, topic: "mediaserver.refresh", payload: { integrationId: plexId, paths: [file] }, processor: "media-server" },
    ], failed: [] };
    expect(await dispatchDirectPostImport(ctx, engine, { resourceRef: "creator-media:m1" }, plan)).toEqual({ dispatched: true });
    expect(await dispatchDirectPostImport(ctx, engine, { resourceRef: "creator-media:m1" }, plan)).toEqual({ dispatched: false });
    expect((await followUps(db, file)).refresh).toBe(1);
  });
});
