import { nowIso, type Db } from "@mediarr/database";
import type { RecoveryService } from "@mediarr/acquisition";
import { toClientConfig, type AdapterRegistry } from "@mediarr/download-clients";
import type { EffectBroker } from "../effects/broker.js";
import type { SecretBox } from "@mediarr/config";
import { contentHashAdapters } from "./downloadPauseControl.js";

/**
 * FE069 — replace a stalled download automatically. Opt-in (default OFF). It reuses the existing
 * pieces only: the poller's stall detection (grab failed with reason `stalled`), the exact-release
 * strike ledger (the failed grab already keeps that release out of the next decision), the bounded
 * re-Hunt counter (backoff + exhaustion, so this never loops) and the normal guarded
 * `acquire.search` job. The stalled job is PAUSED in the client when the client supports it and the
 * job's identity is proven — never removed: deleting client data stays an operator decision.
 */

export const STALL_AUTO_REPLACE_SETTING = "downloads.autoReplaceStalled";

export async function stallAutoReplaceEnabled(db: Db): Promise<boolean> {
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", STALL_AUTO_REPLACE_SETTING)
    .executeTakeFirst();
  return row?.value === "1";
}

/**
 * Radarr/Sonarr "Redownload failed": when the download client itself reports a download as failed,
 * keep that release out and search again, per library. Off unless set; the donor's choice is offered.
 */
export const REDOWNLOAD_FAILED_SETTING = "downloads.redownloadFailed";
export const REDOWNLOAD_FAILURE_REASON = "client_reported_failure";

export interface RedownloadFailed {
  movie: boolean;
  series: boolean;
}

export function parseRedownloadFailed(value: string | null | undefined): RedownloadFailed {
  let raw: unknown = null;
  try {
    raw = value ? JSON.parse(value) : null;
  } catch {
    raw = null;
  }
  const record = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  return { movie: record.movie === true, series: record.series === true };
}

export async function readRedownloadFailed(db: Db): Promise<RedownloadFailed> {
  const row = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", REDOWNLOAD_FAILED_SETTING)
    .executeTakeFirst();
  return parseRedownloadFailed(row?.value);
}

/** The Radarr/Sonarr library a grab belongs to; other media types are not covered. */
export function redownloadLibrary(resourceRef: string | null | undefined): keyof RedownloadFailed | null {
  const kind = resourceRef?.split(":")[0];
  if (kind === "movie") return "movie";
  if (kind === "episode" || kind === "season" || kind === "series") return "series";
  return null;
}

export async function redownloadFailedApplies(db: Db, resourceRef: string | null | undefined): Promise<boolean> {
  const library = redownloadLibrary(resourceRef);
  return library !== null && (await readRedownloadFailed(db))[library];
}

/**
 * The redownload setting each Radarr/Sonarr donor used, from its newest preview or import that
 * recorded one, so the operator can adopt it.
 */
export async function donorRedownloadFailed(db: Db): Promise<{ app: string; location: string; enabled: boolean; at: string }[]> {
  const rows = await db.selectFrom("migration_reports").select(["source_app", "source_location", "plan", "created_at"])
    .where("source_app", "in", ["radarr", "sonarr"]).where("mode", "in", ["preview", "apply"])
    .orderBy("created_at", "desc").limit(200).execute();
  const seen = new Set<string>();
  const donors: { app: string; location: string; enabled: boolean; at: string }[] = [];
  for (const row of rows) {
    const key = `${row.source_app}\u0000${row.source_location}`;
    if (seen.has(key)) continue;
    let enabled: unknown;
    try {
      enabled = (JSON.parse(row.plan) as { redownloadFailed?: unknown } | null)?.redownloadFailed;
    } catch {
      continue;
    }
    if (typeof enabled !== "boolean") continue;
    seen.add(key);
    donors.push({ app: row.source_app, location: row.source_location, enabled, at: row.created_at });
  }
  return donors;
}

export type StallPauseOutcome =
  | "paused"
  | "already_paused"
  | "unsupported"
  | "denied"
  | "identity_unproven"
  | "unavailable"
  | "failed";

export type StallReplaceResult =
  | { status: "skipped"; reason: "disabled" | "not_stalled" | "no_item" | "superseded" }
  // FE069 covers stalled downloads; "Redownload failed" covers a client-reported failure.
  | {
      status: "replaced" | "exhausted";
      pause: StallPauseOutcome;
      attempts: number;
      jobId: string | null;
    };

interface Deps {
  recovery: Pick<RecoveryService, "recordFailure" | "scheduleRehunt">;
  enqueueSearch: (input: { resourceRef: string; representationSlot: string | null; grabId: string }, tx: Db) => Promise<string>;
  pause: (grabId: string) => Promise<StallPauseOutcome>;
  log: (payload: Record<string, unknown>, resourceRef: string) => Promise<void>;
}

/**
 * An immediate replacement and the periodic sweep share one durable attempt. Only the worker
 * that consumes its due time may enqueue, and admission failure rolls both changes back.
 * The counter stays intact so repeated failures still reach the recovery ceiling.
 */
export async function queueRehuntOnce(
  db: Db,
  attempt: { resourceRef: string; representation: string | null; attempts: number; nextAttemptAt?: string },
  enqueue: (tx: Db) => Promise<string>
): Promise<string | null> {
  return db.transaction().execute(async (tx) => {
    const now = nowIso();
    let update = tx
      .updateTable("recovery_rehunts")
      .set({ next_attempt_at: null, updated_at: now })
      .where("resource_ref", "=", attempt.resourceRef)
      .where("attempts", "=", attempt.attempts)
      .where("exhausted_at", "is", null)
      .where("representation", attempt.representation === null ? "is" : "=", attempt.representation);
    // Early dispatch requires the exact deadline returned by scheduleRehunt. A sweep only
    // claims a still-due row, even if a replacement won after the sweep read its snapshot.
    update = attempt.nextAttemptAt === undefined
      ? update.where("next_attempt_at", "<=", now)
      : update.where("next_attempt_at", "=", attempt.nextAttemptAt);
    const result = await update.executeTakeFirst();
    if (Number(result.numUpdatedRows) !== 1) return null;
    return enqueue(tx);
  });
}

/** The stall-replace decision, kept free of HTTP and client code so it is tested directly. */
export async function replaceStalledDownload(db: Db, grabId: string, deps: Deps): Promise<StallReplaceResult> {
  const grab = await db
    .selectFrom("grabs")
    .select(["id", "status", "failure_reason", "resource_ref", "release_title", "indexer_id", "representation_slot_key"])
    .where("id", "=", grabId)
    .executeTakeFirst();
  const stored = grab?.status === "failed" ? grab.failure_reason : null;
  // the poller stores the client's own message after the reason ("client_reported_failure: ...")
  const failure = stored === "stalled"
    ? "stalled"
    : stored === REDOWNLOAD_FAILURE_REASON || stored?.startsWith(`${REDOWNLOAD_FAILURE_REASON}: `)
      ? REDOWNLOAD_FAILURE_REASON
      : null;
  if (failure === null)
    return { status: "skipped", reason: "not_stalled" };
  const enabled = failure === "stalled"
    ? await stallAutoReplaceEnabled(db)
    : await redownloadFailedApplies(db, grab!.resource_ref);
  if (!enabled) return { status: "skipped", reason: "disabled" };
  if (!grab!.resource_ref) return { status: "skipped", reason: "no_item" };
  const reason = failure === "stalled" ? "stalled" : REDOWNLOAD_FAILURE_REASON;
  const target = grab!;
  const resourceRef = target.resource_ref!;
  // stop the dead download first (a failed client job is left as it is); the replacement stands
  const pause = failure === "stalled"
    ? await deps.pause(target.id).catch((): StallPauseOutcome => "failed")
    : ("unavailable" as const);
  await deps.recovery.recordFailure({
    releaseTitle: target.release_title ?? "unknown release",
    indexerId: target.indexer_id ?? null,
    resourceRef,
    reason,
  });
  const scheduled = await deps.recovery.scheduleRehunt({
    resourceRef,
    representation: target.representation_slot_key ?? null,
    reason,
    category: failure === "stalled" ? "stalled" : "unknown",
  });
  let jobId: string | null = null;
  if (!scheduled.exhausted) {
    if (!scheduled.nextAttemptAt) return { status: "skipped", reason: "superseded" };
    const representation = target.representation_slot_key ?? null;
    jobId = await queueRehuntOnce(
      db,
      { resourceRef, representation, attempts: scheduled.attempts, nextAttemptAt: scheduled.nextAttemptAt },
      (tx) => deps.enqueueSearch({ resourceRef, representationSlot: representation, grabId: target.id }, tx)
    );
    if (jobId === null) return { status: "skipped", reason: "superseded" };
  }
  const result = {
    status: scheduled.exhausted ? ("exhausted" as const) : ("replaced" as const),
    pause,
    attempts: scheduled.attempts,
    jobId,
  };
  await deps.log(
    { grabId: target.id, releaseTitle: target.release_title, trigger: reason, ...result, at: nowIso() },
    resourceRef
  );
  return result;
}

/** Pause one stalled client job, only with proven identity and a granted EXTERNAL_MUTATION. */
export async function pauseStalledClientJob(
  db: Db,
  grabId: string,
  deps: { clientRegistry: AdapterRegistry; effectBroker: EffectBroker; secretBox?: SecretBox | undefined }
): Promise<StallPauseOutcome> {
  const grab = await db
    .selectFrom("grabs")
    .select(["id", "download_client_id", "external_client_job_id"])
    .where("id", "=", grabId)
    .executeTakeFirst();
  if (!grab?.download_client_id || !grab.external_client_job_id) return "unavailable";
  const client = await db
    .selectFrom("download_clients")
    .selectAll()
    .where("id", "=", grab.download_client_id)
    .executeTakeFirst();
  if (!client || client.enabled !== 1) return "unavailable";
  let adapter;
  try {
    adapter = deps.clientRegistry.get(client.kind);
  } catch {
    return "unavailable";
  }
  if (!adapter.capabilities.supportsPause || !adapter.pause) return "unsupported";
  const grant = await deps.effectBroker.authorize("EXTERNAL_MUTATION", "download.pause");
  if (!grant.granted) return "denied";
  const config = toClientConfig(client, deps.secretBox);
  const jobs = await adapter.getJobs(config);
  const matches = jobs.filter((job) => job.externalId === grab.external_client_job_id);
  if (matches.length !== 1) return "identity_unproven";
  const job = matches[0]!;
  // a hex-shaped opaque id or a same-title job is never ownership evidence
  const immutableHash =
    contentHashAdapters.has(adapter.kind) && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/i.test(job.externalId);
  if (!immutableHash && !(job.tags ?? []).includes(grab.id) && job.category !== grab.id) return "identity_unproven";
  if (job.state === "paused") return "already_paused";
  if (job.state !== "queued" && job.state !== "downloading") return "unavailable";
  await adapter.pause(grant.capability, config, job.externalId);
  return "paused";
}
