import { describe, expect, it } from "vitest";
import { sql } from "kysely";
import { testDialects } from "./testing.js";

const dialects = await testDialects();

/** Migration 0330: byte counts above 2 GiB overflowed 4-byte PostgreSQL integer columns. */
describe.each(dialects)("job progress and Tdarr output sizes hold real byte counts [$name]", ({ create }) => {
  it("stores 5 GiB in jobs.progress_current/progress_total and tdarr_derivations.output_size", async () => {
    const ctx = await create();
    try {
      const fiveGiB = 5 * 1024 ** 3; // beyond a 4-byte integer
      const now = "2026-12-24T00:00:00.000Z";
      await ctx.handle.db
        .insertInto("jobs")
        .values({
          id: "job-large", type: "library.copy", status: "running", priority: 0, resource_ref: null,
          payload: "{}", idempotency_key: null, attempt: 1, max_attempts: 1, backoff_base_ms: 1000,
          run_at: now, timeout_ms: null, queued_at: now, started_at: now, finished_at: null,
          lease_expires_at: null, heartbeat_at: null, worker_id: null, cancel_requested: 0,
          parent_job_id: null, progress_current: fiveGiB - 1, progress_total: fiveGiB,
          progress_unit: "bytes", phase: null, result: null, error: null, correlation_id: "c",
          workload: null, waiting_reason: null, execution_generation: 0,
        })
        .execute();
      await ctx.handle.db
        .insertInto("tdarr_derivations")
        .values({
          id: "derivation-large", integration_id: "tdarr", movie_id: "movie", slot_key: "2160p",
          source_file_asset_id: "asset", stage_path: "/stage/big.mkv", state: "requested",
          output_path: "/stage/out/big.mkv", output_size: fiveGiB, output_seen_at: now,
          imported_file_asset_id: null, error: null, created_at: now, updated_at: now,
        })
        .execute();
      const job = await sql<{ progress_current: number | string; progress_total: number | string }>`
        select progress_current, progress_total from jobs where id = 'job-large'`.execute(ctx.handle.db);
      expect(Number(job.rows[0]!.progress_current)).toBe(fiveGiB - 1);
      expect(Number(job.rows[0]!.progress_total)).toBe(fiveGiB);
      const derivation = await sql<{ output_size: number | string }>`
        select output_size from tdarr_derivations where id = 'derivation-large'`.execute(ctx.handle.db);
      expect(Number(derivation.rows[0]!.output_size)).toBe(fiveGiB);
    } finally {
      await ctx.cleanup();
    }
  });
});
