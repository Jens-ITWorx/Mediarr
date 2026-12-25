import type { Db } from "@mediarr/database";
import { sql } from "@mediarr/database";
import { MfaService } from "./mfa.js";
import { PasskeyService } from "./passkeys.js";
import { pruneMigrationReports } from "./migrationReportRetention.js";

/**
 * Retention & pruning (M15): bounded growth for append-heavy tables. Defaults are deliberately
 * conservative — diagnosis history is a product feature (G04 depends on decision snapshots),
 * so windows are long and overridable via app_settings ("retention.<key>Days").
 *
 * Every step deletes Mediarr's OWN bookkeeping rows only — no media file, no filesystem path and no
 * external system is touched (recycle FILE purging stays with the RecycleBin). That is why the job
 * and the manual route run under the reviewed MAINTENANCE effect (see effects/maintenance.ts).
 *
 * Hardening (audit D2/A1, A6, A24):
 * - each step runs in its own try/catch, so one failing table can never starve the later steps
 *   (previously a single FK-blocked jobs delete aborted the whole run forever);
 * - every delete is bounded (`RETENTION_BATCH_SIZE` rows per statement, `RETENTION_MAX_BATCHES`
 *   statements per step per run) so a large backlog never holds the SQLite writer lock or a Postgres
 *   statement for long — the remainder is picked up by the next run;
 * - job rows still referenced by `music_add_requests.current_job_id` (ON DELETE RESTRICT; the
 *   completion replay needs the job) are kept.
 */

export const RETENTION_DEFAULTS = {
  eventsDays: 90,
  /**
   * A refused scheduled job writes one event per attempt; under Observe that was one a minute per
   * schedule (382,000 of 382,750 live events). Thirty days keeps the refusal evidence readable.
   */
  admissionDeniedEventsDays: 30,
  decisionSnapshotsDays: 90,
  searchAttemptsDays: 30,
  outboxDeliveredDays: 7,
  /** Dead-lettered outbox rows stay retryable from the UI for this long, then go. */
  outboxDeadDays: 30,
  jobsDays: 30,
  /**
   * A succeeded run of a job the scheduler starts every 15 minutes or more often (download and
   * client observation, sweeps). Those runs were 60k of 76k job rows on a live install and say
   * nothing a newer run does not; failed and manually started runs keep the full jobs window.
   */
  routineJobsDays: 3,
  /** Released resource leases are pure history (the governor only reads unreleased rows). */
  resourceLeasesDays: 7,
  loginLockoutsDays: 7,
  /** Indexer health reads the newest events only; the budget window is 24 hours. */
  indexerEventsDays: 30,
  /** A finished browser request is only replayed while its tab still retries it. */
  browserMutationReceiptsDays: 30,
  /**
   * Provider responses expired this long ago. An expired row is still served while the provider
   * is down, and any lookup that is still made refreshes it, so a row that stays expired for a
   * month belongs to a lookup nobody makes anymore.
   */
  metadataCacheExpiredDays: 30,
  /**
   * Soulseek candidate snapshots older than this go, except the newest search of each resource (the
   * one Explore and Explain show) and any snapshot a transfer names.
   */
  soulseekCandidateSnapshotsDays: 30,
  recycleExpired: true,
} as const;


/** Schedules at least this frequent count as routine for `routineJobsDays`. */
export const ROUTINE_JOB_MAX_INTERVAL_MS = 15 * 60 * 1000;

export const RETENTION_BATCH_SIZE = 2_000;
export const RETENTION_MAX_BATCHES = 100;

async function overrideDays(db: Db, key: string, fallback: number): Promise<number> {
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", `retention.${key}Days`)
    .executeTakeFirst();
  const parsed = Number(row?.value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function cutoff(days: number): string {
  return new Date(Date.now() - days * 86_400_000).toISOString();
}

export interface PruneReport {
  events: number;
  decisionSnapshots: number;
  searchAttempts: number;
  outbox: number;
  outboxDead: number;
  jobs: number;
  resourceLeases: number;
  loginLockouts: number;
  mfaChallenges: number;
  webauthnChallenges: number;
  recycleItems: number;
  indexerEvents: number;
  browserMutationReceipts: number;
  metadataCache: number;
  admissionDeniedEvents: number;
  routineJobs: number;
  remountedClaims: number;
  unclaimedPhysicalFiles: number;
  migrationReports: number;
  soulseekCandidateSnapshots: number;
  /** Steps that threw; every other step still ran. Messages are bounded. */
  failedSteps: { step: string; error: string }[];
}

export interface PruneOptions {
  batchSize?: number;
  maxBatches?: number;
}

/** Repeats one bounded delete until it deletes less than a full batch (or hits the per-run cap). */
async function batched(
  run: (limit: number) => Promise<{ numDeletedRows?: bigint | number }>,
  options: Required<PruneOptions>
): Promise<number> {
  let total = 0;
  for (let i = 0; i < options.maxBatches; i++) {
    const deleted = Number((await run(options.batchSize)).numDeletedRows ?? 0);
    total += deleted;
    if (deleted < options.batchSize) break;
    // SQLite runs each statement synchronously; awaiting a settled statement does not let requests
    // in. One macrotask between batches keeps a large first prune from holding the server.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return total;
}

export async function pruneRetention(db: Db, options: PruneOptions = {}): Promise<PruneReport> {
  const bounds: Required<PruneOptions> = {
    batchSize: Math.max(1, options.batchSize ?? RETENTION_BATCH_SIZE),
    maxBatches: Math.max(1, options.maxBatches ?? RETENTION_MAX_BATCHES),
  };
  const report: PruneReport = {
    events: 0,
    decisionSnapshots: 0,
    searchAttempts: 0,
    outbox: 0,
    outboxDead: 0,
    jobs: 0,
    resourceLeases: 0,
    loginLockouts: 0,
    mfaChallenges: 0,
    webauthnChallenges: 0,
    recycleItems: 0,
    indexerEvents: 0,
    browserMutationReceipts: 0,
    metadataCache: 0,
    admissionDeniedEvents: 0,
    routineJobs: 0,
    remountedClaims: 0,
    unclaimedPhysicalFiles: 0,
    migrationReports: 0,
    soulseekCandidateSnapshots: 0,
    failedSteps: [],
  };
  const step = async (
    name: Exclude<keyof PruneReport, "failedSteps">,
    work: () => Promise<number>
  ): Promise<void> => {
    try {
      report[name] = await work();
    } catch (error) {
      report.failedSteps.push({
        step: name,
        error: (error instanceof Error ? error.message : String(error)).slice(0, 300),
      });
    }
  };

  await step("events", async () => {
    const cut = cutoff(await overrideDays(db, "events", RETENTION_DEFAULTS.eventsDays));
    return batched(
      (limit) =>
        db
          .deleteFrom("events")
          .where(
            "id",
            "in",
            db.selectFrom("events").select("id").where("occurred_at", "<", cut).limit(limit)
          )
          .executeTakeFirst(),
      bounds
    );
  });

  await step("admissionDeniedEvents", async () => {
    const cut = cutoff(
      await overrideDays(db, "admissionDeniedEvents", RETENTION_DEFAULTS.admissionDeniedEventsDays)
    );
    return batched(
      (limit) =>
        db
          .deleteFrom("events")
          .where(
            "id",
            "in",
            db
              .selectFrom("events")
              .select("id")
              .where("type", "=", "job.admission_denied")
              .where("occurred_at", "<", cut)
              .limit(limit)
          )
          .executeTakeFirst(),
      bounds
    );
  });

  await step("decisionSnapshots", async () => {
    const cut = cutoff(
      await overrideDays(db, "decisionSnapshots", RETENTION_DEFAULTS.decisionSnapshotsDays)
    );
    return batched(
      (limit) =>
        db
          .deleteFrom("decision_snapshots")
          .where(
            "id",
            "in",
            db
              .selectFrom("decision_snapshots")
              .select("id")
              .where("decided_at", "<", cut)
              .limit(limit)
          )
          .executeTakeFirst(),
      bounds
    );
  });

  await step("searchAttempts", async () => {
    const cut = cutoff(
      await overrideDays(db, "searchAttempts", RETENTION_DEFAULTS.searchAttemptsDays)
    );
    return batched(
      (limit) =>
        db
          .deleteFrom("search_attempts")
          .where(
            "id",
            "in",
            db.selectFrom("search_attempts").select("id").where("started_at", "<", cut).limit(limit)
          )
          .executeTakeFirst(),
      bounds
    );
  });

  await step("outbox", async () => {
    const cut = cutoff(
      await overrideDays(db, "outboxDelivered", RETENTION_DEFAULTS.outboxDeliveredDays)
    );
    return batched(
      (limit) =>
        db
          .deleteFrom("outbox")
          .where(
            "id",
            "in",
            db
              .selectFrom("outbox")
              .select("id")
              .where("status", "=", "delivered")
              .where("delivered_at", "<", cut)
              .limit(limit)
          )
          .executeTakeFirst(),
      bounds
    );
  });

  // Dead letters are retryable by an operator (Outbox.retryDead), so they are kept for a month. A
  // dead row goes only when it was both CREATED and last scheduled before the window, so a long
  // retry chain that died recently stays visible.
  await step("outboxDead", async () => {
    const cut = cutoff(await overrideDays(db, "outboxDead", RETENTION_DEFAULTS.outboxDeadDays));
    return batched(
      (limit) =>
        db
          .deleteFrom("outbox")
          .where(
            "id",
            "in",
            db
              .selectFrom("outbox")
              .select("id")
              .where("status", "=", "dead")
              .where("created_at", "<", cut)
              .where("next_attempt_at", "<", cut)
              .limit(limit)
          )
          .executeTakeFirst(),
      bounds
    );
  });

  // Terminal job rows are diagnosis history, not queue state — the scheduler alone finishes
  // thousands per day, so unpruned they dwarf every other table. Only succeeded/failed/cancelled
  // rows with a finished_at inside the window go; queued/running work is NEVER touched, and
  // idempotency dedupe only consults active (queued|running) rows so deletion cannot re-arm it.
  // A job a Music Add request still points at is kept: the FK is ON DELETE RESTRICT and the
  // completion replay (readCommittedVerifiedMusicAdd) requires that exact job row.
  // A job named as the origin of a PENDING Book import fulfillment is kept too (no FK — the id lives
  // in the payload JSON `provenance.jobId`): Book review/recovery (books/fulfillment.ts
  // assertProvenance, bookImportRecovery assertStoppedOrigin) refuses with "Original Book job
  // provenance changed" when that row is gone, so a review pending beyond the window would become
  // unrecoverable. Likewise an in-flight Series search request (syncing/searching) needs its
  // follow-up job's success evidence. Every other stored job reference found (staged-derivation
  // execution_job_id, music catalog generations, title-copy/track-file journals, integrity repair
  // plans) treats a missing job as stopped, which a pruned terminal job is.
  await step("jobs", async () => {
    const cut = cutoff(await overrideDays(db, "jobs", RETENTION_DEFAULTS.jobsDays));
    return batched(
      (limit) =>
        db
          .deleteFrom("jobs")
          .where(
            "id",
            "in",
            db
              .selectFrom("jobs")
              .select("id")
              .where("status", "in", ["succeeded", "failed", "cancelled"])
              .where("finished_at", "is not", null)
              .where("finished_at", "<", cut)
              .where(
                sql<boolean>`not exists (select 1 from music_add_requests r where r.current_job_id = jobs.id)`
              )
              .where(
                sql<boolean>`not exists (select 1 from book_import_fulfillments b where b.status = 'pending' and b.payload like '%"jobId":"' || jobs.id || '"%')`
              )
              // an in-flight Series search request reads its follow-up job's success evidence
              .where(
                sql<boolean>`not exists (select 1 from series_search_requests s where s.status in ('syncing', 'searching') and (s.sync_job_id = jobs.id or s.job_id = jobs.id))`
              )
              .limit(limit)
          )
          .executeTakeFirst(),
      bounds
    );
  });

  await step("routineJobs", async () => {
    const cut = cutoff(await overrideDays(db, "routineJobs", RETENTION_DEFAULTS.routineJobsDays));
    const types = (await db.selectFrom("job_schedules").select(["job_type", "schedule"]).execute())
      .filter((row) => {
        try {
          const schedule = JSON.parse(row.schedule) as { kind?: unknown; everyMs?: unknown };
          return (
            schedule.kind === "interval" &&
            typeof schedule.everyMs === "number" &&
            schedule.everyMs <= ROUTINE_JOB_MAX_INTERVAL_MS
          );
        } catch {
          return false;
        }
      })
      .map((row) => row.job_type);
    if (types.length === 0) return 0;
    return batched(
      (limit) =>
        db
          .deleteFrom("jobs")
          .where(
            "id",
            "in",
            db
              .selectFrom("jobs")
              .select("id")
              .where("type", "in", [...new Set(types)])
              .where("status", "=", "succeeded")
              .where("actor_user_id", "is", null)
              .where("finished_at", "<", cut)
              // the newest success of each type stays, so a stopped schedule keeps its last evidence
              .where(
                sql<boolean>`exists (select 1 from jobs newer where newer.type = jobs.type and newer.status = 'succeeded' and newer.finished_at > jobs.finished_at)`
              )
              .where(
                sql<boolean>`not exists (select 1 from music_add_requests r where r.current_job_id = jobs.id)`
              )
              .limit(limit)
          )
          .executeTakeFirst(),
      bounds
    );
  });

  // Released leases are history: the governor, engine and heartbeat only ever read rows with
  // released_at IS NULL. A short window keeps recent diagnosis (who held what) visible.
  await step("resourceLeases", async () => {
    const cut = cutoff(
      await overrideDays(db, "resourceLeases", RETENTION_DEFAULTS.resourceLeasesDays)
    );
    return batched(
      (limit) =>
        db
          .deleteFrom("resource_leases")
          .where(
            "id",
            "in",
            db
              .selectFrom("resource_leases")
              .select("id")
              .where("released_at", "is not", null)
              .where("released_at", "<", cut)
              .limit(limit)
          )
          .executeTakeFirst(),
      bounds
    );
  });

  // login_lockouts is written by unauthenticated traffic, so it must be bounded. A row is inert
  // once its lockout (if any) has lapsed; a short grace window keeps recent abuse visible.
  await step("loginLockouts", async () => {
    const cut = cutoff(
      await overrideDays(db, "loginLockouts", RETENTION_DEFAULTS.loginLockoutsDays)
    );
    return batched(
      (limit) =>
        db
          .deleteFrom("login_lockouts")
          .where(
            "lock_key",
            "in",
            db
              .selectFrom("login_lockouts")
              .select("lock_key")
              .where("updated_at", "<", cut)
              .where((eb) => eb.or([eb("locked_until", "is", null), eb("locked_until", "<", cut)]))
              .limit(limit)
          )
          .executeTakeFirst(),
      bounds
    );
  });

  // Ceremony challenges (MFA + WebAuthn) expire within minutes; the owning services define the
  // delete criteria so the sweep cannot drift from their single-use/expiry semantics.
  await step("mfaChallenges", () => new MfaService(db).pruneChallenges());
  await step("webauthnChallenges", () => new PasskeyService(db).pruneChallenges());

  // recycle DB rows past retention whose files are already gone are pure bookkeeping; actual
  // file purging stays with the RecycleBin (verify-before-unlink) — never a blind delete here.
  await step("recycleItems", async () => {
    const now = new Date().toISOString();
    return batched(
      (limit) =>
        db
          .deleteFrom("recycle_items")
          .where(
            "id",
            "in",
            db
              .selectFrom("recycle_items")
              .select("id")
              .where("retention_until", "<", now)
              .where("purged_at", "is not", null)
              .limit(limit)
          )
          .executeTakeFirst(),
      bounds
    );
  });

  // Every search and grab writes an indexer event; nothing ever removed them, and the indexer page
  // read the whole history on each load.
  await step("indexerEvents", async () => {
    const cut = cutoff(await overrideDays(db, "indexerEvents", RETENTION_DEFAULTS.indexerEventsDays));
    return batched(
      (limit) =>
        db
          .deleteFrom("indexer_events")
          .where(
            "id",
            "in",
            db.selectFrom("indexer_events").select("id").where("occurred_at", "<", cut).limit(limit)
          )
          .executeTakeFirst(),
      bounds
    );
  });

  // Only completed receipts: an open one still guards a request whose outcome is unknown.
  await step("browserMutationReceipts", async () => {
    const cut = cutoff(
      await overrideDays(db, "browserMutationReceipts", RETENTION_DEFAULTS.browserMutationReceiptsDays)
    );
    // The key is (actor, request key), so there is no single id to batch on; one day's worth of
    // receipts per run is a small statement.
    const result =
      await sql`delete from browser_mutation_receipts where completed_at is not null and completed_at < ${cut}`.execute(
        db
      );
    return Number(result.numAffectedRows ?? 0);
  });

  await step("metadataCache", async () => {
    const cut = cutoff(
      await overrideDays(db, "metadataCacheExpired", RETENTION_DEFAULTS.metadataCacheExpiredDays)
    );
    return batched(
      (limit) =>
        db
          .deleteFrom("metadata_cache")
          .where(
            "cache_key",
            "in",
            db.selectFrom("metadata_cache").select("cache_key").where("expires_at", "<", cut).limit(limit)
          )
          .executeTakeFirst(),
      bounds
    );
  });

  // A remount can give a filesystem a new device number, and before the ownership graph followed
  // that it recorded every file again and kept the previous claim as inactive history: one full
  // copy of the graph per container restart. Such a claim says nothing its active successor does
  // not: same owner, same path, same inode and size. Other inactive claims are real history (a
  // replaced file, a removed torrent) that reconstruction and orphan repair read, and stay.
  await step("remountedClaims", async () =>
    batched(
      (limit) =>
        db
          .deleteFrom("ownership_claims")
          .where(
            "id",
            "in",
            db
              .selectFrom("ownership_claims as old")
              .innerJoin("physical_files as oldFile", "oldFile.id", "old.physical_file_id")
              .select("old.id")
              .where("old.active", "=", 0)
              .where((eb) =>
                eb.exists(
                  eb
                    .selectFrom("ownership_claims as cur")
                    .innerJoin("physical_files as curFile", "curFile.id", "cur.physical_file_id")
                    .select(sql`1`.as("one"))
                    .whereRef("cur.owner_kind", "=", "old.owner_kind")
                    .whereRef("cur.owner_ref", "=", "old.owner_ref")
                    .where("cur.active", "=", 1)
                    .whereRef("cur.path", "=", "old.path")
                    .whereRef("curFile.inode", "=", "oldFile.inode")
                    .whereRef("curFile.size_bytes", "=", "oldFile.size_bytes")
                    .whereRef("curFile.device_id", "!=", "oldFile.device_id")
                )
              )
              .limit(limit)
          )
          .executeTakeFirst(),
      bounds
    )
  );

  // A physical file is only ever written together with a claim, so one left without any claim (and
  // not named by torrent content) is the remainder of the step above. A day's grace keeps a row
  // that is being written right now.
  await step("unclaimedPhysicalFiles", async () => {
    const cut = cutoff(1);
    return batched(
      (limit) =>
        db
          .deleteFrom("physical_files")
          .where(
            "id",
            "in",
            db
              .selectFrom("physical_files as f")
              .select("f.id")
              .where("f.last_seen_at", "<", cut)
              .where((eb) =>
                eb.not(
                  eb.exists(
                    eb
                      .selectFrom("ownership_claims as c")
                      .select(sql`1`.as("one"))
                      .whereRef("c.physical_file_id", "=", "f.id")
                  )
                )
              )
              .where(
                sql<boolean>`f.id not in (select t.physical_file_id from torrent_content t where t.physical_file_id is not null)`
              )
              .limit(limit)
          )
          .executeTakeFirst(),
      bounds
    );
  });

  await step("migrationReports", () => pruneMigrationReports(db, { maxBatches: bounds.maxBatches }));

  // Every Soulseek search stores up to five immutable candidate snapshots and nothing removed them.
  // Kept: the newest search per resource (Explore/Explain read it), every snapshot a transfer names
  // (its import evidence), and everything inside the window.
  await step("soulseekCandidateSnapshots", async () => {
    const cut = cutoff(
      await overrideDays(db, "soulseekCandidateSnapshots", RETENTION_DEFAULTS.soulseekCandidateSnapshotsDays)
    );
    return batched(
      (limit) =>
        db
          .deleteFrom("soulseek_candidate_snapshots")
          .where(
            "id",
            "in",
            db
              .selectFrom("soulseek_candidate_snapshots as s")
              .select("s.id")
              .where("s.captured_at", "<", cut)
              .where(
                sql<boolean>`exists (select 1 from soulseek_candidate_snapshots newer where newer.resource_ref = s.resource_ref and newer.search_id <> s.search_id and newer.captured_at > s.captured_at)`
              )
              .where(
                sql<boolean>`not exists (select 1 from soulseek_transfers t where t.snapshot_id = s.id)`
              )
              .limit(limit)
          )
          .executeTakeFirst(),
      bounds
    );
  });

  // feed_seen (A24) is deliberately NOT pruned: FeedCatchup.process() re-checks every item still
  // on a feed page against it, and low-traffic indexers keep items on their RSS page indefinitely —
  // forgetting a key would re-acquire that release. It is bounded by (feeds × distinct releases).

  return report;
}
