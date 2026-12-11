import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { FileAssetRepository, SeriesRepository } from "@mediarr/domain";
import { endedSeriesIds, seriesRefreshDue } from "./seriesEnded.js";

/** FE017 — finished series are recognisable and refreshed weekly instead of daily. */
let ctx: TestDbContext;
beforeEach(async () => {
  ctx = await createSqliteTestDb();
});
afterEach(async () => {
  await ctx.cleanup();
});

async function seed(title: string, opts: { status?: string; complete: boolean }) {
  const db = ctx.handle.db;
  const repo = new SeriesRepository(db);
  const id = await repo.create({ title, monitored: true });
  await repo.addSeason(id, 1, true);
  const episode = await repo.addEpisode(id, {
    seasonNumber: 1,
    episodeNumber: 1,
    monitored: true,
    airDate: "2020-01-01",
  });
  if (opts.complete) {
    const file = await new FileAssetRepository(db).upsertByPath({
      path: `/media/TV/${title}/S01E01.mkv`,
      sizeBytes: 1,
      mtime: nowIso(),
    });
    await repo.mapFileToEpisodes(file.id, [episode]);
  }
  if (opts.status)
    await db
      .insertInto("metadata_fields")
      .values({
        identity_id: id,
        field: "status",
        value: JSON.stringify(opts.status),
        source_provider: "tmdb",
        source_id: null,
        fetched_at: nowIso(),
        confidence: 1,
        locked: 0,
        locked_at: null,
        stale: 0,
      })
      .execute();
  await db
    .insertInto("external_aliases")
    .values({
      id: randomUUID(),
      identity_id: id,
      provider: "tmdb",
      namespace: "series",
      value: String(Math.floor(Math.random() * 1e6)),
      confidence: 1,
      verified_at: nowIso(),
      created_at: nowIso(),
    })
    .execute();
  return id;
}

async function syncedDaysAgo(id: string, days: number) {
  const at = new Date(Date.now() - days * 86_400_000).toISOString();
  await ctx.handle.db
    .insertInto("jobs")
    .values({
      id: randomUUID(),
      type: "series.sync-episodes",
      status: "succeeded",
      priority: 0,
      resource_ref: `series:${id}`,
      payload: "{}",
      idempotency_key: null,
      attempt: 1,
      max_attempts: 5,
      backoff_base_ms: 1000,
      run_at: at,
      timeout_ms: null,
      queued_at: at,
      started_at: at,
      finished_at: at,
      lease_expires_at: null,
      heartbeat_at: null,
      worker_id: null,
      cancel_requested: 0,
      parent_job_id: null,
      progress_current: null,
      progress_total: null,
      progress_unit: null,
      phase: null,
      result: null,
      error: null,
      correlation_id: randomUUID(),
      workload: null,
      waiting_reason: null,
      execution_generation: 1,
    })
    .execute();
}

it("recognises ended series from stored status or provider metadata", async () => {
  const db = ctx.handle.db;
  const tmdb = await seed("Ended", { status: "Ended", complete: true });
  const canceled = await seed("Canceled", { status: "Canceled", complete: false });
  const running = await seed("Running", { status: "Returning Series", complete: true });
  const stored = await seed("Stored", { complete: true });
  await db.updateTable("series").set({ status: "ended" }).where("identity_id", "=", stored).execute();
  expect(await endedSeriesIds(db, [tmdb, canceled, running, stored])).toEqual(
    new Set([tmdb, canceled, stored])
  );
});

it("refreshes a finished series weekly and every other series daily", async () => {
  const db = ctx.handle.db;
  const finished = await seed("Finished", { status: "Ended", complete: true });
  const incomplete = await seed("Incomplete", { status: "Ended", complete: false });
  const running = await seed("Running", { status: "Returning Series", complete: true });
  for (const id of [finished, incomplete, running]) await syncedDaysAgo(id, 2);
  const due = async () => (await seriesRefreshDue(db)).map((row) => row.identity_id).sort();
  expect(await due()).toEqual([incomplete, running].sort());
  await db.deleteFrom("jobs").where("resource_ref", "=", `series:${finished}`).execute();
  await syncedDaysAgo(finished, 8);
  expect(await due()).toEqual([finished, incomplete, running].sort());
});
