import type { Db } from "@mediarr/database";
import { sql } from "@mediarr/database";
import { MfaService } from "./mfa.js";
import { PasskeyService } from "./passkeys.js";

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
  /** Released resource leases are pure history (the governor only reads unreleased rows). */
  resourceLeasesDays: 7,
  loginLockoutsDays: 7,
  /** Indexer health reads the newest events only; the budget window is 24 hours. */
  indexerEventsDays: 30,
  /** A finished browser request is only replayed while its tab still retries it. */
  browserMutationReceiptsDays: 30,
  recycleExpired: true,
} as const;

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
  admissionDeniedEvents: number;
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
    admissionDeniedEvents: 0,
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

  // feed_seen (A24) is deliberately NOT pruned: FeedCatchup.process() re-checks every item still
  // on a feed page against it, and low-traffic indexers keep items on their RSS page indefinitely —
  // forgetting a key would re-acquire that release. It is bounded by (feeds × distinct releases).

  return report;
}
