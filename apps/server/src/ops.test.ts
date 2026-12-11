import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@mediarr/config";
import {
  createSqliteDb,
  migrateToLatest,
  migrations,
  nowIso,
  type DbHandle,
} from "@mediarr/database";
import { MovieRepository, MusicRepository, SeriesRepository } from "@mediarr/domain";
import { buildApp } from "./app.js";
import { createRuntime, type Runtime } from "./services/runtime.js";
import { pruneRetention } from "./services/retention.js";

/**
 * M15 operations suite: backup/verify/corrupt-detection/restore-drill, retention, support
 * bundle redaction, the Tdarr post-processing race guard, and a 10k-library scale gate.
 * Runs against a FILE-backed SQLite (VACUUM INTO needs a real database file).
 */

let app: FastifyInstance;
let handle: DbHandle;
let runtime: Runtime;
let tmp: string;
let cookie: string;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(tmpdir(), "mediarr-ops-"));
  const dbPath = path.join(tmp, "mediarr.db");
  handle = createSqliteDb(dbPath);
  await migrateToLatest(handle.db);
  const config = loadConfig({
    MEDIARR_ENV: "test",
    MEDIARR_DATA_DIR: tmp,
    MEDIARR_DB_SQLITE_PATH: dbPath,
    MEDIARR_LOG_LEVEL: "error",
  });
  runtime = createRuntime(handle.db, { pollMs: 25, dataDir: tmp, appConfig: config });
  app = await buildApp({
    config,
    dbHandle: handle,
    runtime,
    webDistDir: path.join(tmp, "no-dist"),
  });
  await app.ready();
  const setup = await app.inject({
    method: "POST",
    url: "/api/v1/auth/setup",
    payload: { username: "admin", password: "correct-horse-battery" },
  });
  cookie = `mediarr_session=${setup.cookies.find((c) => c.name === "mediarr_session")!.value}`;
}, 60_000);

afterAll(async () => {
  await runtime.stop();
  await app.close();
  await handle.destroy();
  rmSync(tmp, { recursive: true, force: true });
});

describe("onboarding", () => {
  it("counts a unified library rather than only movies", async () => {
    const before = await app.inject({
      method: "GET",
      url: "/api/v1/system/onboarding",
      headers: { cookie },
    });
    expect(before.statusCode).toBe(200);
    const beforeItems = before.json<{ steps: { libraryItems: number } }>().steps.libraryItems;

    await new SeriesRepository(handle.db).create({ title: "Onboarding TV witness" });
    await new MusicRepository(handle.db).createArtist({ name: "Onboarding music witness" });

    const after = await app.inject({
      method: "GET",
      url: "/api/v1/system/onboarding",
      headers: { cookie },
    });
    expect(after.statusCode).toBe(200);
    expect(after.json<{ steps: { libraryItems: number } }>().steps.libraryItems).toBe(
      beforeItems + 2
    );
  });
});

describe("backups", () => {
  let backupName: string;

  it("creates a consistent online backup with a manifest", async () => {
    const movies = new MovieRepository(handle.db);
    await movies.create({ title: "Backup Witness", year: 2021, monitored: true });

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/system/backups",
      headers: { cookie },
    });
    expect(res.statusCode).toBe(201);
    const backup = res.json();
    backupName = backup.name;
    expect(backup.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(backup.schemaVersion).toBe(Object.keys(migrations).sort().at(-1));
  });

  it("verifies a healthy backup and drills a disposable restore", async () => {
    const verify = await app.inject({
      method: "POST",
      url: `/api/v1/system/backups/${backupName}/verify`,
      headers: { cookie },
    });
    expect(verify.json().ok).toBe(true);
    expect(verify.json().checks.map((c: { name: string }) => c.name)).toEqual([
      "files-present",
      "checksum",
      "sqlite-integrity",
      "schema-present",
      "schema-label",
      "key-fingerprint-label",
    ]);

    const drill = await app.inject({
      method: "POST",
      url: `/api/v1/system/backups/${backupName}/restore-drill`,
      headers: { cookie },
    });
    expect(drill.json().ok).toBe(true);
    expect(drill.json().counts.movies).toBeGreaterThanOrEqual(1);
    expect(drill.json().counts.users).toBe(1);

    const inventory = await app.inject({
      method: "GET",
      url: "/api/v1/system/backups",
      headers: { cookie },
    });
    expect(inventory.json().restorability).toMatchObject({
      lastAttempt: { backupName, ok: true },
      lastRestorable: { backupName, ok: true },
      newestBackup: backupName,
      newestBackupProven: true,
    });
  });

  it("does not count an unproven newer backup as restorable", async () => {
    const newer = await app.inject({
      method: "POST",
      url: "/api/v1/system/backups",
      headers: { cookie },
    });
    const inventory = await app.inject({
      method: "GET",
      url: "/api/v1/system/backups",
      headers: { cookie },
    });
    expect(inventory.json().restorability).toMatchObject({
      lastRestorable: { backupName },
      newestBackup: newer.json().name,
      newestBackupProven: false,
    });
    rmSync(path.join(tmp, "backups", `${newer.json().name}.db`), { force: true });
    rmSync(path.join(tmp, "backups", `${newer.json().name}.manifest.json`), { force: true });
  });

  it("DETECTS a corrupted backup and refuses to drill it", async () => {
    const dbFile = path.join(tmp, "backups", `${backupName}.db`);
    const bytes = readFileSync(dbFile);
    bytes[Math.floor(bytes.length / 2)] = bytes[Math.floor(bytes.length / 2)]! ^ 0xff; // flip one bit in the middle
    writeFileSync(dbFile, bytes);

    const verify = await app.inject({
      method: "POST",
      url: `/api/v1/system/backups/${backupName}/verify`,
      headers: { cookie },
    });
    expect(verify.json().ok).toBe(false);
    const checksum = verify.json().checks.find((c: { name: string }) => c.name === "checksum")!;
    expect(checksum.ok).toBe(false);

    const drill = await app.inject({
      method: "POST",
      url: `/api/v1/system/backups/${backupName}/restore-drill`,
      headers: { cookie },
    });
    expect(drill.json().ok).toBe(false);
    expect(drill.json().detail).toContain("refusing");

    // A failing drill withdraws that backup's proof; the stored evidence carries no error text.
    const inventory = await app.inject({
      method: "GET",
      url: "/api/v1/system/backups",
      headers: { cookie },
    });
    expect(inventory.json().restorability).toMatchObject({
      lastAttempt: { backupName, ok: false, counts: {} },
      lastRestorable: null,
      newestBackupProven: false,
    });
    const stored = readFileSync(path.join(tmp, "backups", "restorability.json"), "utf8");
    expect(stored).not.toContain("refusing");
    expect(stored).not.toContain(tmp);
  });
});

describe("retention", () => {
  it("prunes aged rows and respects app_settings overrides", async () => {
    const old = new Date(Date.now() - 400 * 86_400_000).toISOString();
    await handle.db
      .insertInto("events")
      .values({
        id: randomUUID(),
        type: "ancient.event",
        occurred_at: old,
        correlation_id: null,
        resource_ref: null,
        job_id: null,
        payload: "null",
      })
      .execute();
    const report = await pruneRetention(handle.db);
    expect(report.events).toBeGreaterThanOrEqual(1);

    const remaining = await handle.db
      .selectFrom("events")
      .selectAll()
      .where("type", "=", "ancient.event")
      .execute();
    expect(remaining).toHaveLength(0);
  });

  it("prunes aged TERMINAL jobs but never queued/running or recent ones", async () => {
    const now = Date.now();
    const old = new Date(now - 60 * 86_400_000).toISOString();
    const jobRow = (
      id: string,
      overrides: Partial<{
        status: "queued" | "running" | "succeeded" | "failed" | "cancelled";
        run_at: string;
        started_at: string | null;
        finished_at: string | null;
        lease_expires_at: string | null;
      }>
    ) => ({
      id,
      type: "retention.test-fixture", // unregistered type: the live engine can never claim it
      status: "succeeded" as const,
      priority: 0,
      resource_ref: null,
      payload: "null",
      idempotency_key: null,
      attempt: 1,
      max_attempts: 1,
      backoff_base_ms: 1000,
      run_at: old,
      timeout_ms: null,
      queued_at: old,
      started_at: old,
      finished_at: old,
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
      execution_generation: 0,
      ...overrides,
    });
    await handle.db
      .insertInto("jobs")
      .values([
        jobRow("ret-job-old-succeeded", {}),
        jobRow("ret-job-old-failed", { status: "failed" }),
        jobRow("ret-job-old-cancelled", { status: "cancelled" }),
        // active work must survive regardless of age (run_at/lease in the future keep the engine off them)
        jobRow("ret-job-old-queued", {
          status: "queued",
          run_at: new Date(now + 3_600_000).toISOString(),
          started_at: null,
          finished_at: null,
        }),
        jobRow("ret-job-running", {
          status: "running",
          finished_at: null,
          lease_expires_at: new Date(now + 3_600_000).toISOString(),
        }),
        jobRow("ret-job-fresh-succeeded", { finished_at: new Date(now).toISOString() }),
      ])
      .execute();

    const report = await pruneRetention(handle.db);
    expect(report.jobs).toBeGreaterThanOrEqual(3);

    const survivors = (
      await handle.db.selectFrom("jobs").select("id").where("id", "like", "ret-job-%").execute()
    )
      .map((r) => r.id)
      .sort();
    expect(survivors).toEqual(["ret-job-fresh-succeeded", "ret-job-old-queued", "ret-job-running"]);

    // the retention.jobsDays override widens the window and rescues a 60-day-old terminal row
    await handle.db.insertInto("jobs").values(jobRow("ret-job-override-kept", {})).execute();
    await handle.db
      .insertInto("app_settings")
      .values({ key: "retention.jobsDays", value: "90", updated_at: nowIso() })
      .execute();
    await pruneRetention(handle.db);
    const kept = await handle.db
      .selectFrom("jobs")
      .select("id")
      .where("id", "=", "ret-job-override-kept")
      .execute();
    expect(kept).toHaveLength(1);
    await handle.db.deleteFrom("app_settings").where("key", "=", "retention.jobsDays").execute();
  });

  it("prunes lapsed login lockouts and expired auth challenges, keeping live ones", async () => {
    const now = Date.now();
    const staleIso = new Date(now - 30 * 86_400_000).toISOString();
    await handle.db
      .insertInto("login_lockouts")
      .values([
        // counting-window rows and long-lapsed lockouts are inert → pruned
        {
          lock_key: "10.0.0.1 stale-counter",
          failures: 2,
          locked_until: null,
          updated_at: staleIso,
        },
        {
          lock_key: "10.0.0.1 stale-locked",
          failures: 5,
          locked_until: staleIso,
          updated_at: staleIso,
        },
        // recent failures and an ACTIVE lockout must survive
        {
          lock_key: "10.0.0.1 fresh-counter",
          failures: 2,
          locked_until: null,
          updated_at: nowIso(),
        },
        {
          lock_key: "10.0.0.1 active-lock",
          failures: 5,
          locked_until: new Date(now + 600_000).toISOString(),
          updated_at: nowIso(),
        },
      ])
      .execute();

    const admin = await handle.db
      .selectFrom("users")
      .select("id")
      .where("username", "=", "admin")
      .executeTakeFirstOrThrow();
    const expired = new Date(now - 3_600_000).toISOString();
    const live = new Date(now + 300_000).toISOString();
    await handle.db
      .insertInto("mfa_challenges")
      .values([
        {
          token_hash: "ret-mfa-expired",
          user_id: admin.id,
          created_at: staleIso,
          expires_at: expired,
          consumed_at: null,
          attempts: 0,
          ip: null,
        },
        {
          token_hash: "ret-mfa-live",
          user_id: admin.id,
          created_at: nowIso(),
          expires_at: live,
          consumed_at: null,
          attempts: 0,
          ip: null,
        },
      ])
      .execute();
    await handle.db
      .insertInto("webauthn_challenges")
      .values([
        {
          id: "ret-wa-expired",
          user_id: admin.id,
          purpose: "registration",
          challenge: "c1",
          mfa_challenge_hash: null,
          rp_id: "localhost",
          origin: "http://localhost",
          created_at: staleIso,
          expires_at: expired,
          consumed_at: null,
        },
        {
          id: "ret-wa-live",
          user_id: admin.id,
          purpose: "registration",
          challenge: "c2",
          mfa_challenge_hash: null,
          rp_id: "localhost",
          origin: "http://localhost",
          created_at: nowIso(),
          expires_at: live,
          consumed_at: null,
        },
      ])
      .execute();

    const report = await pruneRetention(handle.db);
    expect(report.loginLockouts).toBeGreaterThanOrEqual(2);
    expect(report.mfaChallenges).toBeGreaterThanOrEqual(1);
    expect(report.webauthnChallenges).toBeGreaterThanOrEqual(1);

    const lockouts = (await handle.db.selectFrom("login_lockouts").select("lock_key").execute())
      .map((r) => r.lock_key)
      .filter((k) => k.startsWith("10.0.0.1 "))
      .sort();
    expect(lockouts).toEqual(["10.0.0.1 active-lock", "10.0.0.1 fresh-counter"]);

    const mfa = (
      await handle.db
        .selectFrom("mfa_challenges")
        .select("token_hash")
        .where("token_hash", "like", "ret-mfa-%")
        .execute()
    ).map((r) => r.token_hash);
    expect(mfa).toEqual(["ret-mfa-live"]);
    const webauthn = (
      await handle.db
        .selectFrom("webauthn_challenges")
        .select("id")
        .where("id", "like", "ret-wa-%")
        .execute()
    ).map((r) => r.id);
    expect(webauthn).toEqual(["ret-wa-live"]);
  });
});

describe("support bundle", () => {
  it("contains diagnostics but NO secrets", async () => {
    await handle.db
      .insertInto("integrations")
      .values({
        id: randomUUID(),
        kind: "seerr",
        name: "portal",
        settings: JSON.stringify({ url: "http://seerr:5055", apiKey: "super-secret-seerr-key" }),
        enabled: 1,
        last_health: JSON.stringify({ ok: true, version: "2.7.3" }),
        last_health_at: nowIso(),
        created_at: nowIso(),
        updated_at: nowIso(),
      })
      .execute();
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/system/support-bundle",
      headers: { cookie },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-disposition"]).toContain("mediarr-support-bundle.json");
    const raw = res.body;
    expect(raw).not.toContain("super-secret-seerr-key");
    expect(raw).not.toContain("correct-horse-battery");
    const bundle = res.json();
    expect(bundle.app.version).toBeTruthy();
    expect(bundle.integrations[0]).toMatchObject({ kind: "seerr", name: "portal", enabled: true });
    expect(bundle.library.movies).toBeGreaterThanOrEqual(1);
    expect(bundle.backups.length).toBeGreaterThanOrEqual(1);
  });
});

describe("post-processing race guard", () => {
  it("holds acquisition while a file is being post-processed and releases after", async () => {
    const movies = new MovieRepository(handle.db);
    const movieId = await movies.create({ title: "Transcoding Now", year: 2024, monitored: true });
    const edition = await handle.db
      .selectFrom("movie_editions")
      .select("id")
      .where("movie_identity_id", "=", movieId)
      .executeTakeFirstOrThrow();
    const assetId = randomUUID();
    await handle.db
      .insertInto("file_assets")
      .values({
        id: assetId,
        path: "/library/Transcoding Now (2024)/movie.mkv",
        size_bytes: 1000,
        mtime: null,
        media_info: null,
        discovered_at: nowIso(),
        verified_at: null,
        missing_since: null,
        created_at: nowIso(),
        updated_at: nowIso(),
        device_id: null,
        inode: null,
        link_count: null,
        quick_hash: null,
        import_quality: "WEBDL-1080p",
        post_processing_until: new Date(Date.now() + 3_600_000).toISOString(),
      })
      .execute();
    await handle.db
      .insertInto("movie_edition_files")
      .values({ edition_id: edition.id, file_asset_id: assetId })
      .execute();

    const { loadDefaultPolicy, ensureDefaultPolicies } = await import("./services/policy.js");
    await ensureDefaultPolicies(handle.db);
    const held = await runtime.orchestrator.acquire(
      `movie:${movieId}`,
      await loadDefaultPolicy(handle.db),
      {
        trigger: "auto",
      }
    );
    expect(held.grabbed).toBe(false);
    expect(held.reason).toContain("post-processing");

    const heldEvents = await runtime.events.list({ type: "acquire.held" });
    expect(heldEvents.length).toBe(1);

    // hold expired → the same call proceeds into a normal (empty) search
    await handle.db
      .updateTable("file_assets")
      .set({ post_processing_until: new Date(Date.now() - 1000).toISOString() })
      .where("id", "=", assetId)
      .execute();
    const released = await runtime.orchestrator.acquire(
      `movie:${movieId}`,
      await loadDefaultPolicy(handle.db),
      {
        trigger: "auto",
      }
    );
    expect(released.reason ?? "").not.toContain("post-processing");
  });
});

describe("10k-library scale gate", () => {
  it("bulk listing endpoints stay flat with 10k movies", async () => {
    const now = nowIso();
    // seed 10k movies + identities + tmdb aliases in bulk transactions (no repo round-trips)
    await handle.db.transaction().execute(async (trx) => {
      for (let batch = 0; batch < 10; batch++) {
        const identities = [];
        const movieRows = [];
        const aliases = [];
        for (let i = 0; i < 1000; i++) {
          const n = batch * 1000 + i;
          const id = `perf-${n.toString().padStart(5, "0")}`;
          identities.push({ id, kind: "movie" as const, created_at: now, updated_at: now });
          movieRows.push({
            identity_id: id,
            title: `Perf Movie ${n}`,
            sort_title: `perf movie ${n.toString().padStart(5, "0")}`,
            year: 2000 + (n % 25),
            status: "released" as const,
            monitored: 1,
            monitor_policy: null,
            representation_profile_id: null,
            added_at: now,
            updated_at: now,
          });
          aliases.push({
            id: randomUUID(),
            identity_id: id,
            provider: "tmdb",
            namespace: "movie",
            value: String(100000 + n),
            confidence: 1,
            verified_at: null,
            created_at: now,
          });
        }
        await trx.insertInto("media_identities").values(identities).execute();
        await trx.insertInto("movies").values(movieRows).execute();
        await trx.insertInto("external_aliases").values(aliases).execute();
      }
    });

    // paginated library listing: must be instant
    const t0 = Date.now();
    const page = await app.inject({
      method: "GET",
      url: "/api/v1/movies?limit=100",
      headers: { cookie },
    });
    const pageMs = Date.now() - t0;
    expect(page.statusCode).toBe(200);
    expect(page.json().movies).toHaveLength(100);
    expect(page.json().total).toBeGreaterThanOrEqual(10_000);
    expect(pageMs).toBeLessThan(2_000);

    // full Seerr availability scan (all 10k, first call allocates 10k compat ids)
    const token = await app.inject({
      method: "POST",
      url: "/api/v1/tokens",
      headers: { cookie },
      payload: { name: "perf-radarr", scopes: ["compat:radarr"] },
    });
    const key = token.json().token as string;
    const t1 = Date.now();
    const scan = await app.inject({
      method: "GET",
      url: "/compat/radarr/api/v3/movie",
      headers: { "x-api-key": key },
    });
    const coldMs = Date.now() - t1;
    expect(scan.statusCode).toBe(200);
    expect(scan.json().length).toBeGreaterThanOrEqual(10_000);
    expect(coldMs).toBeLessThan(30_000); // cold: includes 10k id allocations

    const t2 = Date.now();
    const warm = await app.inject({
      method: "GET",
      url: "/compat/radarr/api/v3/movie",
      headers: { "x-api-key": key },
    });
    const warmMs = Date.now() - t2;
    expect(warm.json().length).toBeGreaterThanOrEqual(10_000);
    expect(warmMs).toBeLessThan(5_000); // warm scan: a handful of batched queries
  }, 120_000);
});
