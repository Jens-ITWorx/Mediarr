import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { nowIso } from "@mediarr/database";
import { createSqliteTestDb, type TestDbContext } from "@mediarr/database/testing";
import { createRuntime, type Runtime } from "./services/runtime.js";

/**
 * library.enrich-sweep must be bounded and truthful (master TODO 033/034/035):
 * - without an artwork provider it queues NOTHING and raises ONE Attention incident instead of
 *   re-queuing the whole library every 15 minutes (each enrich job would be a no-op "success");
 * - with a provider it queues only items that are neither enriched nor tried in the last 24 h,
 *   and the incident recovers by itself.
 */
let dbCtx: TestDbContext;
let runtime: Runtime;
let tmp: string;

async function waitJob(jobId: string): Promise<string> {
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const row = await dbCtx.handle.db
      .selectFrom("jobs")
      .select(["status"])
      .where("id", "=", jobId)
      .executeTakeFirst();
    if (
      row &&
      (row.status === "succeeded" || row.status === "failed" || row.status === "cancelled")
    )
      return row.status;
    await new Promise((r) => setTimeout(r, 40));
  }
  return "timeout";
}

async function enrichJobs() {
  return dbCtx.handle.db
    .selectFrom("jobs")
    .select(["resource_ref", "status"])
    .where("type", "=", "library.enrich")
    .execute();
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-enrich-sweep-"));
  dbCtx = await createSqliteTestDb();
  runtime = createRuntime(dbCtx.handle.db, { pollMs: 200, dataDir: tmp });
  const now = nowIso();
  const ids = ["m-a", "m-b", "m-c"];
  await dbCtx.handle.db
    .insertInto("media_identities")
    .values(ids.map((id) => ({ id, kind: "movie", created_at: now, updated_at: now })) as never)
    .execute();
  await dbCtx.handle.db
    .insertInto("movies")
    .values(
      ids.map((id) => ({
        identity_id: id,
        title: `Movie ${id}`,
        sort_title: `movie ${id}`,
        year: 2001,
        status: "released",
        monitored: 1,
        monitor_policy: null,
        representation_profile_id: null,
        added_at: now,
        updated_at: now,
      })) as never
    )
    .execute();
  await runtime.start();
});

afterAll(async () => {
  await runtime.stop();
  await dbCtx.cleanup();
  rmSync(tmp, { recursive: true, force: true });
});

describe("library.enrich-sweep is bounded and truthful", () => {
  it("does not let more than one batch of movies starve series when only TheTVDB is configured", async () => {
    const now = nowIso();
    const movieIds = Array.from({ length: 201 }, (_, i) => `tvdb-only-movie-${i}`);
    await dbCtx.handle.db
      .insertInto("media_identities")
      .values([
        ...movieIds.map((id) => ({ id, kind: "movie" as const, created_at: now, updated_at: now })),
        { id: "tvdb-only-series", kind: "series", created_at: now, updated_at: now },
      ])
      .execute();
    await dbCtx.handle.db
      .insertInto("movies")
      .values(
        movieIds.map((identity_id) => ({
          identity_id,
          title: identity_id,
          sort_title: identity_id,
          year: 2001,
          status: "released",
          monitored: 1,
          monitor_policy: null,
          representation_profile_id: null,
          added_at: now,
          updated_at: now,
        }))
      )
      .execute();
    await dbCtx.handle.db
      .insertInto("series")
      .values({
        identity_id: "tvdb-only-series",
        title: "TVDB Series",
        sort_title: "tvdb series",
        year: 2001,
        status: "ended",
        monitored: 1,
        monitor_policy: null,
        representation_profile_id: null,
        added_at: now,
        updated_at: now,
      })
      .execute();
    await runtime.metadataCredentials.set("tvdb", { TVDB_API_KEY: "fixture-not-real" });
    const originalEnqueue = runtime.engine.enqueueWithOutcome.bind(runtime.engine);
    const requested: unknown[] = [];
    const spy = vi
      .spyOn(runtime.engine, "enqueueWithOutcome")
      .mockImplementation(async (type, payload, options) => {
        if (type === "library.enrich") {
          requested.push(payload);
          return { id: "fixture-enrichment", disposition: "queued" };
        }
        return originalEnqueue(type, payload, options);
      });
    try {
      const sweep = await runtime.engine.enqueue("library.enrich-sweep", {});
      expect(await waitJob(sweep)).toBe("succeeded");
      expect(requested).toEqual([
        { identityId: "tvdb-only-series", kind: "series", title: "TVDB Series", year: 2001 },
      ]);
      expect(JSON.parse((await runtime.engine.get(sweep))!.result!)).toMatchObject({
        queued: 1,
        remaining: 0,
      });
    } finally {
      spy.mockRestore();
      await runtime.metadataCredentials.clear("tvdb");
      await dbCtx.handle.db
        .deleteFrom("series")
        .where("identity_id", "=", "tvdb-only-series")
        .execute();
      await dbCtx.handle.db.deleteFrom("movies").where("identity_id", "in", movieIds).execute();
      await dbCtx.handle.db
        .deleteFrom("media_identities")
        .where("id", "in", [...movieIds, "tvdb-only-series"])
        .execute();
    }
  });
  it("pages one database-selected batch and counts the rest without loading the library (A19)", async () => {
    const now = nowIso();
    const movieIds = Array.from({ length: 205 }, (_, i) => `a19-movie-${String(i).padStart(3, "0")}`);
    await dbCtx.handle.db
      .insertInto("media_identities")
      .values(movieIds.map((id) => ({ id, kind: "movie" as const, created_at: now, updated_at: now })))
      .execute();
    await dbCtx.handle.db
      .insertInto("movies")
      .values(
        movieIds.map((identity_id) => ({
          identity_id,
          title: identity_id,
          sort_title: identity_id,
          year: 2002,
          status: "released",
          monitored: 1,
          monitor_policy: null,
          representation_profile_id: null,
          added_at: now,
          updated_at: now,
        }))
      )
      .execute();
    await runtime.metadataCredentials.set("tmdb", { TMDB_API_KEY: "fixture-not-real" });
    const originalEnqueue = runtime.engine.enqueueWithOutcome.bind(runtime.engine);
    const requested: string[] = [];
    const spy = vi
      .spyOn(runtime.engine, "enqueueWithOutcome")
      .mockImplementation(async (type, payload, options) => {
        if (type === "library.enrich") {
          requested.push((payload as { identityId: string }).identityId);
          return { id: "fixture-enrichment", disposition: "queued" };
        }
        return originalEnqueue(type, payload, options);
      });
    try {
      const sweep = await runtime.engine.enqueue("library.enrich-sweep", {});
      expect(await waitJob(sweep)).toBe("succeeded");
      // 205 fixture movies + the 3 shared movies are all un-enriched: one batch of 200, 8 left.
      expect(requested).toHaveLength(200);
      expect(new Set(requested).size).toBe(200);
      expect(requested).toEqual([...requested].sort());
      expect(JSON.parse((await runtime.engine.get(sweep))!.result!)).toMatchObject({
        queued: 200,
        remaining: 8,
      });
    } finally {
      spy.mockRestore();
      await runtime.metadataCredentials.clear("tmdb");
      await dbCtx.handle.db.deleteFrom("movies").where("identity_id", "in", movieIds).execute();
      await dbCtx.handle.db.deleteFrom("media_identities").where("id", "in", movieIds).execute();
    }
  });
  it("queues nothing and raises one incident while no metadata provider is configured", async () => {
    const first = await runtime.engine.enqueue("library.enrich-sweep", {});
    expect(await waitJob(first)).toBe("succeeded");
    const second = await runtime.engine.enqueue("library.enrich-sweep", {});
    expect(await waitJob(second)).toBe("succeeded");

    expect(await enrichJobs()).toHaveLength(0);
    const row = await runtime.engine.get(first);
    expect(JSON.parse(row!.result!)).toMatchObject({
      queued: 0,
      skipped: "no metadata provider configured",
    });

    const open = await runtime.attention.list({ state: "open" });
    const incidents = open.filter((i) => i.fingerprint === "enrichment:no-provider");
    expect(incidents).toHaveLength(1); // the second sweep incremented, not duplicated
    expect(incidents[0]!.kind).toBe("metadata-provider-missing");
    expect(incidents[0]!.detail).toContain("TMDB");
  });

  it("with a provider queues only un-enriched items not tried in the last 24 h, and recovers the incident", async () => {
    await runtime.metadataCredentials.set("tmdb", { TMDB_API_KEY: "test-key-not-real" });
    const now = nowIso();
    // m-a already has a poster; m-b was tried an hour ago; only m-c is due.
    await dbCtx.handle.db
      .insertInto("metadata_fields")
      .values({
        identity_id: "m-a",
        field: "poster",
        value: JSON.stringify("https://example.invalid/poster.jpg"),
        source_provider: "tmdb",
        source_id: null,
        fetched_at: now,
        confidence: 1,
        locked: 0,
        locked_at: null,
        stale: 0,
      } as never)
      .execute();
    await dbCtx.handle.db
      .insertInto("jobs")
      .values({
        id: "job-prev-m-b",
        type: "library.enrich",
        status: "succeeded",
        priority: 0,
        resource_ref: "movie:m-b",
        payload: "{}",
        idempotency_key: null,
        attempt: 1,
        max_attempts: 1,
        backoff_base_ms: 1000,
        run_at: now,
        timeout_ms: null,
        queued_at: now,
        started_at: now,
        finished_at: new Date(Date.now() - 60 * 60 * 1000).toISOString(),
        lease_expires_at: null,
        heartbeat_at: null,
        worker_id: null,
        cancel_requested: 0,
        parent_job_id: null,
        progress_current: null,
        progress_total: null,
        progress_unit: null,
        phase: null,
        result: "{}",
        error: null,
        correlation_id: "corr-prev",
        workload: "enrichment",
        waiting_reason: null,
      } as never)
      .execute();

    const failedId = await runtime.engine.enqueue(
      "library.enrich",
      {},
      { resourceRef: "movie:m-c" }
    );
    await dbCtx.handle.db
      .updateTable("jobs")
      .set({ status: "failed", finished_at: now })
      .where("id", "=", failedId)
      .execute();
    const periodic = await runtime.engine.enqueue("library.enrich-sweep", {});
    expect(await waitJob(periodic)).toBe("succeeded");
    expect(JSON.parse((await runtime.engine.get(periodic))!.result!)).toMatchObject({ queued: 0 });
    const sweep = await runtime.engine.enqueue("library.enrich-sweep", { retryFailed: true });
    expect(await waitJob(sweep)).toBe("succeeded");
    // Stop the engine before the queued enrich job can reach a provider — this test is about the sweep.
    await runtime.stop();

    const row = await runtime.engine.get(sweep);
    expect(JSON.parse(row!.result!)).toMatchObject({ queued: 1, remaining: 0 });
    const queued = (await enrichJobs()).filter(
      (j) => j.status !== "failed" && (j.resource_ref !== "movie:m-b" || j.status !== "succeeded")
    );
    expect(queued.map((j) => j.resource_ref)).toEqual(["movie:m-c"]);

    const open = await runtime.attention.list({ state: "open" });
    expect(open.filter((i) => i.fingerprint === "enrichment:no-provider")).toHaveLength(0);
  });
});
