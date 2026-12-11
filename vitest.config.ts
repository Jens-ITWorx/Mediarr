import { configDefaults, defineConfig } from "vitest/config";

// Both lanes include temporary server/database integration tests and native media helpers. At the
// host's full worker count (e.g. 16), concurrent PDF canvas subprocesses can starve their deliberate
// hard timeout even though the renderer is healthy in isolation. A shared eight-worker cap keeps the
// default command deterministic without serializing the suite. The PostgreSQL lane additionally
// starts its workers from one so Vitest can scale up against the shared container deliberately.
// Combined with the harness fsync-tuning + DDL semaphore (database/testing.ts), the full PG lane is
// deterministically green. (An earlier bare maxForks cap was reverted because ALONE — before the
// template/fsync/semaphore fixes — did not fix the storm.)
const pgLane = !!process.env["TEST_POSTGRES_URL"];

export default defineConfig({
  test: {
    include: ["packages/*/src/**/*.test.ts", "apps/*/src/**/*.test.ts", "scripts/**/*.test.mjs"],
    // These contracts use node:test and remain required via explicit node --test CI stages.
    exclude: [...configDefaults.exclude, "scripts/verify-web-bundle-budget.test.mjs", "scripts/native-flac-sbom.test.mjs"],
    // Vitest 4 removed `poolOptions.forks.maxForks` (it is silently ignored); the cap lives at the
    // top-level `maxWorkers`/`minWorkers`. Eight workers is enough parallelism for the SQLite lane and
    // matches the disposable PostgreSQL container's capacity. The PG lane starts from one worker so
    // it can scale up deliberately rather than creating a burst of DDL connections.
    maxWorkers: 8,
    ...(pgLane ? { minWorkers: 1 } : {}),
    // The two STRUCTURAL causes of PG-lane slowness are fixed in database/testing.ts, not masked here:
    //   (1) per-file migration cost → a migrated TEMPLATE database copied per context;
    //   (2) create/drop-DATABASE I/O contention when many forks churn DDL against one shared container →
    //       the ephemeral server is tuned for throughput (fsync/synchronous_commit/full_page_writes off,
    //       reloadable) AND concurrent DDL is bounded by a cross-fork advisory-lock semaphore.
    // With the fork cap applied, the full parallel PG lane is deterministically green; the timeouts are
    // insurance against a genuine host hitch, not a mask for a hung test. The PG lane gets extra hook
    // headroom because DB provisioning is I/O-bound under shared-container load. See OPEN_RISKS.md.
    testTimeout: pgLane ? 60_000 : 30_000,
    hookTimeout: pgLane ? 60_000 : 30_000,
  },
});
