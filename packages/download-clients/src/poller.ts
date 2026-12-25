import type { Db, GrabsTable } from "@mediarr/database";
import { isPostgresDb, nowIso, sql } from "@mediarr/database";
import type { ClientRouter } from "./router.js";
import { grabSeedObligations, SeedContractStore } from "./seedContracts.js";
import { configuredClientCapabilities, type ClientJob, type ClientProtocol } from "./types.js";
import { isDelugeUrlRateLimit } from "./deluge-url-rejection.js";

const LEGACY_UNKNOWN_ABSENCE = "dispatch_unknown_unprovable_absence";

export type FailureReason =
  | "transport_failure" // client unreachable
  | "client_unavailable"
  | "external_completion_unverified"
  | "client_job_missing" // grab has an id but the client no longer knows it
  | "stalled" // no progress across the strike threshold
  | "client_reported_failure"
  | "intent_unconfirmed" // R4: durable intent never confirmed and no matching download exists
  | "proven_absent_by_external_id" // V3-H9: known infohash absent from a complete client query → safe to retry
  | "deluge_url_fetch_rate_limited" // exact historical RPC response proves the add never began
  | "dispatch_unknown_unprovable_absence" // V3-H9: unknown external id → cannot prove absence → reconciliation_required
  | "dispatching_crash_unprovable_absence" // V4-A1: crashed mid-add() with no external id → add may have taken effect → reconciliation_required
  | "awaiting_external_completion"; // blackhole-class client: invisible mid-download phase, hold — not a failure

export interface PollOutcome {
  grabId: string;
  transition: "none" | "adopted" | "downloading" | "progress" | "completed" | "failed";
  reason?: FailureReason;
  outputPath?: string;
  /** 0..1 client-reported progress for downloading/progress transitions */
  progress?: number;
  /** Operational hold exceeded its deadline. Ownership/status stay active; never auto-retry. */
  reviewRequired?: boolean;
  heldSince?: string;
}

export interface PollerOptions {
  /** Trusted runtime scope, rechecked after the external observation before canonical transitions. */
  authorizeGrab?: (grabId: string) => Promise<boolean>;
  /** consecutive no-progress polls before a stall strike converts to failure */
  stallStrikeLimit?: number;
  /** minimum minutes between progress observations to count a strike */
  stallWindowMinutes?: number;
  /** R4: how long a `pending` intent may stay unconfirmed before it is failed (retryable) */
  intentGraceMs?: number;
  /** User seeding policy merged into the contract of an adopted torrent (as at dispatch). */
  userSeedPolicy?: { minRatio?: number | null; minSeedTimeSeconds?: number | null };
}

/**
 * Completed/failed download handling. One pass per configured client: match active grabs to
 * client jobs by external id, apply reason-specific transitions, keep a permanent audit trail on
 * the grab row. Duplicate completion observations are idempotent (grab already completed →
 * transition "none"). This engine never removes anything — cleanup is the seed-contract gate's
 * job, and only for imported grabs.
 */
export class DownloadPoller {
  constructor(
    private readonly db: Db,
    private readonly router: ClientRouter,
    private readonly options: PollerOptions = {}
  ) {}

  async pollOnce(): Promise<PollOutcome[]> {
    await this.#pruneAbsenceMarkers();
    const outcomes = await this.#resolveLegacyDelugeRejections();
    const activeGrabs = await this.db
      .selectFrom("grabs")
      .selectAll()
      // Intents (C2/B4) are reconciled here too. `pending` = crashed before dispatch; `dispatching` =
      // crashed mid-add; `dispatch_unknown` = add() threw a non-rejection so the client MAY hold the
      // download. All three are adopted if the download exists, or failed (retryable) only once the
      // grace window proves the download is absent at the client.
      .where("status", "in", ["pending", "dispatching", "dispatch_unknown", "sent", "downloading"])
      .execute();
    if (activeGrabs.length === 0) return outcomes;

    const byClient = new Map<string, GrabsTable[]>();
    for (const grab of activeGrabs) {
      if (this.options.authorizeGrab && !await this.options.authorizeGrab(grab.id)) continue;
      if (!grab.download_client_id) {
        outcomes.push(await this.#holdUnavailable(grab, "client_unavailable"));
        continue;
      }
      const list = byClient.get(grab.download_client_id) ?? [];
      list.push(grab);
      byClient.set(grab.download_client_id, list);
    }

    const clients = await this.router.listConfigured();
    for (const [clientId, grabs] of byClient) {
      const client = clients.find((c) => c.config.id === clientId);
      if (!client) {
        for (const grab of grabs) {
          outcomes.push(await this.#holdUnavailable(grab, "client_unavailable"));
        }
        continue;
      }

      let jobs: ClientJob[];
      try {
        jobs = await client.adapter.getJobs(client.config, {
          externalIds: [...new Set(grabs.flatMap((grab) => grab.external_client_job_id ? [grab.external_client_job_id] : []))],
        });
      } catch {
        // transport failure: do NOT fail grabs — clients go down transiently
        for (const grab of grabs) {
          outcomes.push(await this.#holdUnavailable(grab, "transport_failure"));
        }
        continue;
      }
      const jobsById = new Map(jobs.map((j) => [j.externalId, j]));

      const intentStates = new Set(["pending", "dispatching", "dispatch_unknown"]);
      // Blackhole-class clients cannot enumerate in-flight jobs, so for them a job's ABSENCE is
      // never evidence of anything: completion detection is positive-only.
      const reportsInFlight = client.adapter.capabilities.reportsInFlightJobs !== false;
      const protocol = configuredClientCapabilities(client.adapter, client.config).protocol;
      for (const grab of grabs) {
        if (this.options.authorizeGrab && !await this.options.authorizeGrab(grab.id)) continue;
        const job = grab.external_client_job_id ? jobsById.get(grab.external_client_job_id.toLowerCase()) ?? jobsById.get(grab.external_client_job_id) : undefined;
        if (!reportsInFlight && job?.state !== "completed") {
          const held = await this.#holdUnavailable(grab, "external_completion_unverified");
          if (held.reviewRequired) { outcomes.push(held); continue; }
        } else await this.#clearHold(grab.id);
        outcomes.push(
          intentStates.has(grab.status)
            ? await this.#reconcileIntent(grab, jobsById, jobs, reportsInFlight, protocol)
            : await this.#reconcile(grab, jobsById, reportsInFlight)
        );
      }
    }
    return outcomes;
  }

  /** Older Deluge adapters recorded URL fetch rejections as unknown dispatches. Only a
   * server-recorded RPC response for this grab proves rejection without a client identity. */
  async #resolveLegacyDelugeRejections(): Promise<PollOutcome[]> {
    const candidates = await this.db.selectFrom("grabs as g")
      .innerJoin("download_clients as c", "c.id", "g.download_client_id")
      .innerJoin("events as e", join => join.onRef("e.correlation_id", "=", "g.correlation_id")
        .onRef("e.resource_ref", "=", "g.resource_ref"))
      .select(["g.id", "g.download_client_id", "e.payload"])
      .where("g.status", "=", "reconciliation_required")
      .where("g.failure_reason", "=", LEGACY_UNKNOWN_ABSENCE)
      .where("g.external_client_job_id", "is", null)
      .where("g.import_plan_id", "is", null)
      .where("c.kind", "=", "deluge")
      .where("e.type", "=", "grab.dispatch_unknown")
      .where("e.payload", "like", "%twisted.web.error.Error: 429%")
      .execute();
    const outcomes: PollOutcome[] = [];
    for (const row of candidates) {
      let payload: { grabId?: unknown; reason?: unknown } | null;
      try { payload = JSON.parse(row.payload); } catch { continue; }
      if (payload?.grabId !== row.id || typeof payload.reason !== "string" ||
          !payload.reason.startsWith('Deluge "') || !isDelugeUrlRateLimit(payload.reason)) continue;
      if (this.options.authorizeGrab && !await this.options.authorizeGrab(row.id)) continue;
      const reason = "deluge_url_fetch_rate_limited";
      const updated = await this.db.updateTable("grabs")
        .set({ status: "failed", failure_reason: reason, completed_at: nowIso() })
        .where("id", "=", row.id)
        .where("download_client_id", "=", row.download_client_id)
        .where("status", "=", "reconciliation_required")
        .where("failure_reason", "=", LEGACY_UNKNOWN_ABSENCE)
        .where("external_client_job_id", "is", null)
        .where("import_plan_id", "is", null)
        .executeTakeFirst();
      if (updated.numUpdatedRows > 0n) outcomes.push({ grabId: row.id, transition: "failed", reason });
    }
    return outcomes;
  }

  /**
   * C2/B4 durable-intent reconciliation across `pending`, `dispatching`, and `dispatch_unknown`.
   * Resolve the intent truthfully against what the CLIENT actually holds:
   *  - the download exists (matched by external id, or by normalized release name) → ADOPT it → `sent`,
   *    persisting the client's id/hash so it continues normally (never a duplicate add);
   *  - it does not exist and the grace window has elapsed → PROVEN ABSENT → FAIL (retryable — the
   *    idempotency key frees once the grab leaves the active states); never blindly retry before then;
   *  - otherwise hold (the download may still be materializing at the client).
   * A `dispatch_unknown` intent is treated identically: only a PROVEN absence turns it terminal. The
   * client being unreachable is handled by the caller (transport failure holds all its grabs).
   */
  async #reconcileIntent(
    grab: GrabsTable,
    jobsById: Map<string, ClientJob>,
    jobs: ClientJob[],
    reportsInFlight: boolean,
    protocol: ClientProtocol
  ): Promise<PollOutcome> {
    // V3-H9 — CORRELATION-FIRST adoption. Adopt ONLY by the stable external job identity (infohash /
    // NZO id) or the Mediarr correlation id carried in the client job's category/tag. NEVER by
    // normalized release title: two unrelated downloads can share a title, so a title match could bind
    // the intent to the WRONG job (double import/delete). If we cannot identify OUR job, we do not guess.
    const correlationTag = grab.id;
    const byId = grab.external_client_job_id
      ? (jobsById.get(grab.external_client_job_id.toLowerCase()) ??
        jobsById.get(grab.external_client_job_id))
      : undefined;
    const byCorrelation = jobs.find(
      (j) => (j.category ?? "").includes(correlationTag) || (j.tags ?? []).includes(correlationTag)
    );
    const match = byId ?? byCorrelation;

    if (match) {
      await this.#clearAbsence(grab.id);
      // atomic adoption claim — fenced on the intent state AND guarded by the (client, external_job)
      // unique index, so an external job can never be adopted by two intents.
      const adopted = await this.db
        .updateTable("grabs")
        .set({
          status: "sent",
          external_client_job_id: match.externalId,
          grabbed_at: nowIso(),
          failure_reason: null,
        })
        .where("id", "=", grab.id)
        .where("status", "in", ["pending", "dispatching", "dispatch_unknown"])
        .executeTakeFirst()
        .catch(() => ({ numUpdatedRows: 0n })); // unique-index conflict: another intent already owns it
      const adoptedNow = Number(adopted.numUpdatedRows ?? 0n) > 0;
      // The dispatch that would have recorded the seeding obligation never confirmed; an adopted
      // torrent gets the same contract so import keeps its source and cleanup waits for seeding.
      if (adoptedNow && protocol === "torrent") await this.#ensureSeedContract(grab);
      return { grabId: grab.id, transition: adoptedNow ? "adopted" : "none" };
    }

    const ageMs = Date.now() - new Date(grab.grabbed_at).getTime();
    if (ageMs < (this.options.intentGraceMs ?? 120_000))
      return { grabId: grab.id, transition: "none" };

    // Grace elapsed with no correlation/id match. The safe outcome depends on whether a side effect may
    // have occurred that we cannot rule out:
    //  - `dispatch_unknown` OR `dispatching` with an UNKNOWN external id: the process reached add() (the
    //    `dispatching` transition happens BEFORE add is called), so add() MAY have taken effect, and we
    //    have nothing to look the resulting download up by → absence is UNPROVABLE →
    //    reconciliation_required (NEVER auto-retry: that risks a duplicate download). V4-A1: a
    //    `dispatching` grab that crashed mid-add() must land here, not in the retryable branch below.
    //  - a `pending` intent: it crashed BEFORE the `dispatching` transition, i.e. BEFORE add() was ever
    //    called → no download can exist → PROVEN absent → failed, safe to retry.
    //  - any intent WITH an external id (infohash) a complete client query definitively lacks: PROVEN
    //    absent by that id → failed, safe to retry.
    if (
      (!grab.external_client_job_id || !reportsInFlight) &&
      (grab.status === "dispatch_unknown" || grab.status === "dispatching")
    ) {
      // For a client that cannot enumerate in-flight jobs, holding an external id proves nothing:
      // the download may be running invisibly, so its absence is exactly as unprovable as having
      // no id at all — reconciliation, never an auto-retry that could drop a duplicate.
      const reason: FailureReason =
        grab.status === "dispatching"
          ? "dispatching_crash_unprovable_absence"
          : "dispatch_unknown_unprovable_absence";
      await this.db
        .updateTable("grabs")
        .set({ status: "reconciliation_required", failure_reason: reason, completed_at: nowIso() })
        .where("id", "=", grab.id)
        .where("status", "in", ["pending", "dispatching", "dispatch_unknown"])
        .execute();
      await this.#clearAbsence(grab.id);
      return { grabId: grab.id, transition: "failed", reason };
    }
    const reason: FailureReason = grab.external_client_job_id
      ? "proven_absent_by_external_id"
      : "intent_unconfirmed";
    if (grab.external_client_job_id && reportsInFlight && !await this.#observeAbsence(grab))
      return { grabId: grab.id, transition: "none" };
    await this.db
      .updateTable("grabs")
      .set({ status: "failed", failure_reason: reason, completed_at: nowIso() })
      .where("id", "=", grab.id)
      .where("status", "in", ["pending", "dispatching", "dispatch_unknown"])
      .execute();
    await this.#clearAbsence(grab.id);
    return { grabId: grab.id, transition: "failed", reason };
  }

  async #ensureSeedContract(grab: GrabsTable): Promise<void> {
    const indexer = grab.indexer_id
      ? await this.db
          .selectFrom("indexers")
          .select(["seed_ratio", "seed_time_minutes", "pack_seed_time_minutes"])
          .where("id", "=", grab.indexer_id)
          .executeTakeFirst()
      : undefined;
    await new SeedContractStore(this.db).ensure(
      grab.id,
      grabSeedObligations(indexer, this.options.userSeedPolicy),
      "merged"
    );
  }

  async #reconcile(
    grab: GrabsTable,
    jobs: Map<string, ClientJob>,
    reportsInFlight: boolean
  ): Promise<PollOutcome> {
    const job = grab.external_client_job_id
      ? (jobs.get(grab.external_client_job_id.toLowerCase()) ??
        jobs.get(grab.external_client_job_id))
      : undefined;

    if (!job) {
      // A blackhole-class client goes dark between watch-consumption and payload appearance —
      // that invisible phase IS the download, so absence must hold, not fail. The grab stays
      // visible to the operator as sent/downloading until the payload proves completion.
      if (!reportsInFlight) {
        return { grabId: grab.id, transition: "none", reason: "awaiting_external_completion" };
      }
      // grace period: a just-sent grab may not be visible yet (client processing the add)
      const sentAgoMs = Date.now() - new Date(grab.grabbed_at).getTime();
      if (grab.status === "sent" && sentAgoMs < 10 * 60 * 1000) {
        return { grabId: grab.id, transition: "none" };
      }
      if (!await this.#observeAbsence(grab)) return { grabId: grab.id, transition: "none" };
      await this.#fail(grab, "client_job_missing");
      return { grabId: grab.id, transition: "failed", reason: "client_job_missing" };
    }

    await this.#clearAbsence(grab.id);

    if (job.state === "failed") {
      await this.#fail(grab, "client_reported_failure", job.errorMessage ?? undefined);
      return { grabId: grab.id, transition: "failed", reason: "client_reported_failure" };
    }

    if (job.busy === true) {
      // Verification and post-processing may legitimately keep a constant progress for hours.
      // Start a fresh stall window when actual downloading resumes, including a lower recheck baseline.
      await this.db.updateTable("grabs")
        .set({ status: "downloading", last_progress: job.progress, last_progress_at: nowIso(), stall_strikes: 0 })
        .where("id", "=", grab.id)
        .where("status", "in", ["sent", "downloading"])
        .execute();
      return { grabId: grab.id, transition: "none" };
    }

    if (job.state === "completed") {
      const updated = await this.db
        .updateTable("grabs")
        .set({
          status: "completed",
          completed_at: nowIso(),
          output_path: job.contentPath ?? job.savePath ?? null,
          last_progress: 1,
          last_progress_at: nowIso(),
        })
        .where("id", "=", grab.id)
        .where("status", "in", ["sent", "downloading"]) // fence: only the poll that flips it wins
        .executeTakeFirst();
      // R14: report "completed" (which triggers the import enqueue) ONLY for the poll that actually
      // made the transition. An overlapping poll that lost the fence sees status already "completed"
      // and reports "none" — never a second import trigger or a duplicate completion event.
      if (Number(updated.numUpdatedRows ?? 0n) === 0)
        return { grabId: grab.id, transition: "none" };
      return {
        grabId: grab.id,
        transition: "completed",
        ...((job.contentPath ?? job.savePath)
          ? { outputPath: (job.contentPath ?? job.savePath)! }
          : {}),
      };
    }

    // downloading/queued/paused: progress bookkeeping + stall strikes
    const windowMs = (this.options.stallWindowMinutes ?? 10) * 60 * 1000;
    const limit = this.options.stallStrikeLimit ?? 3;
    const progressed = grab.last_progress == null || job.progress > grab.last_progress + 0.0001;
    const reset = grab.last_progress != null && job.progress < grab.last_progress;
    const windowElapsed =
      grab.last_progress_at == null ||
      Date.now() - new Date(grab.last_progress_at).getTime() >= windowMs;

    if (progressed || reset) {
      await this.db
        .updateTable("grabs")
        .set({
          status: "downloading",
          last_progress: job.progress,
          last_progress_at: nowIso(),
          stall_strikes: 0,
        })
        .where("id", "=", grab.id)
        // fence: never revive a grab released or abandoned since this poll read it
        .where("status", "in", ["sent", "downloading"])
        .execute();
      return {
        grabId: grab.id,
        transition: grab.status === "sent" ? "downloading" : "progress",
        progress: job.progress,
      };
    }

    if (job.state === "paused" || job.state === "queued") {
      // paused is a user decision; queued means the CLIENT has not given the job a download slot
      // yet (queue position, connection/slot limits). Neither is a stall — a stall is a job the
      // client IS trying to download that makes no progress. Counting queued time as stall strikes
      // failed and blocklisted healthy releases that were simply waiting their turn.
      return { grabId: grab.id, transition: "none" };
    }

    if (windowElapsed) {
      const strikes = (grab.stall_strikes ?? 0) + 1;
      if (strikes >= limit) {
        await this.#fail(grab, "stalled");
        return { grabId: grab.id, transition: "failed", reason: "stalled" };
      }
      await this.db
        .updateTable("grabs")
        .set({ stall_strikes: strikes, last_progress_at: nowIso() })
        .where("id", "=", grab.id)
        .execute();
    }
    return { grabId: grab.id, transition: "none" };
  }

  async #fail(grab: GrabsTable, reason: FailureReason, detail?: string): Promise<void> {
    await this.db
      .updateTable("grabs")
      .set({
        status: "failed",
        failure_reason: detail ? `${reason}: ${detail}` : reason,
        completed_at: nowIso(),
      })
      .where("id", "=", grab.id)
      .where("status", "in", ["sent", "downloading"])
      .execute();
    await this.#clearAbsence(grab.id);
  }

  async #clearAbsence(grabId: string): Promise<void> {
    const key = `client-job.absence:${grabId}`;
    if (await this.db.selectFrom("app_settings").select("key").where("key", "=", key).executeTakeFirst())
      await this.db.deleteFrom("app_settings").where("key", "=", key).execute();
  }

  async #clearHold(grabId: string): Promise<void> {
    const key = `client-job.hold:${grabId}`;
    if (await this.db.selectFrom("app_settings").select("key").where("key", "=", key).executeTakeFirst())
      await this.db.deleteFrom("app_settings").where("key", "=", key).execute();
  }

  async #holdUnavailable(grab: GrabsTable, reason: "client_unavailable" | "transport_failure" | "external_completion_unverified"): Promise<PollOutcome> {
    const key = `client-job.hold:${grab.id}`;
    const saved = await this.db.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirst();
    let previous: { firstObservedAt?: string; clientId?: string | null; externalId?: string | null } = {};
    try { if (saved) previous = JSON.parse(saved.value); } catch { /* malformed evidence starts a new hold */ }
    const now = Date.now();
    const first = typeof previous?.firstObservedAt === "string" ? Date.parse(previous.firstObservedAt) : NaN;
    const valid = previous?.clientId === grab.download_client_id && previous.externalId === grab.external_client_job_id &&
      Number.isFinite(first) && first <= now;
    const heldSince = valid ? previous.firstObservedAt! : new Date(now).toISOString();
    if (!valid) {
      const value = JSON.stringify({ firstObservedAt: heldSince, clientId: grab.download_client_id, externalId: grab.external_client_job_id });
      await this.db.insertInto("app_settings").values({ key, value, updated_at: heldSince })
        .onConflict((conflict) => conflict.column("key").doUpdateSet({ value, updated_at: heldSince })).execute();
    }
    // Keep the original canonical state and identity fence: unknown external payloads cannot
    // authorize a replacement grab merely because their client stopped answering.
    return { grabId: grab.id, transition: "none", reason,
      ...(now - Date.parse(heldSince) >= 7 * 86_400_000 ? { reviewRequired: true, heldSince } : {}) };
  }

  /** Two successful listings separated in time, durable across poller restarts. Transport failures
   * neither create nor increment this observation. It is bookkeeping, never client ownership proof.
   */
  async #observeAbsence(grab: GrabsTable): Promise<boolean> {
    return this.db.transaction().execute(async (trx) => {
      let current = trx.selectFrom("grabs").select(["status", "external_client_job_id", "download_client_id"]).where("id", "=", grab.id);
      if (isPostgresDb(trx)) current = current.forUpdate();
      const row = await current.executeTakeFirst();
      if (!row || row.status !== grab.status || row.external_client_job_id !== grab.external_client_job_id || row.download_client_id !== grab.download_client_id)
        return false;
      const key = `client-job.absence:${grab.id}`;
      const saved = await trx.selectFrom("app_settings").select("value").where("key", "=", key).executeTakeFirst();
      let previous: { count?: number; firstObservedAt?: string; lastObservedAt?: string; clientId?: string; externalId?: string } = {};
      try { if (saved) previous = JSON.parse(saved.value); } catch { /* invalid bookkeeping restarts the hold */ }
      const now = Date.now();
      const last = typeof previous?.lastObservedAt === "string" ? Date.parse(previous.lastObservedAt) : NaN;
      const first = typeof previous?.firstObservedAt === "string" ? Date.parse(previous.firstObservedAt) : NaN;
      const valid = previous?.count === 1 && previous.clientId === grab.download_client_id && previous.externalId === grab.external_client_job_id &&
        Number.isFinite(first) && first <= last && last <= now && now - first < 86_400_000;
      if (valid && now - last < 1000) return false;
      const confirmed = valid && now - last >= 1000;
      const at = new Date(now).toISOString();
      const value = JSON.stringify({ count: confirmed ? 2 : 1, firstObservedAt: valid ? previous.firstObservedAt : at, lastObservedAt: at,
        clientId: grab.download_client_id, externalId: grab.external_client_job_id });
      await trx.insertInto("app_settings").values({ key, value, updated_at: at })
        .onConflict((conflict) => conflict.column("key").doUpdateSet({ value, updated_at: at })).execute();
      return confirmed;
    });
  }

  async #pruneAbsenceMarkers(): Promise<void> {
    const prefix = "client-job.absence:";
    const holdPrefix = "client-job.hold:";
    const cutoff = new Date(Date.now() - 86_400_000).toISOString();
    const markers = await this.db.selectFrom("app_settings").select("key")
      .where((eb) => eb.or([eb("key", "like", `${prefix}%`), eb("key", "like", `${holdPrefix}%`)]))
      // Filter before LIMIT: old still-active holds cannot starve newer terminal-marker cleanup.
      .where((eb) => eb.or([
        eb.and([eb("key", "like", `${prefix}%`), eb("updated_at", "<", cutoff)]),
        eb.not(eb.exists(eb.selectFrom("grabs").select("id")
          .where("status", "in", ["pending", "dispatching", "dispatch_unknown", "sent", "downloading"])
          .where((inner) => inner.or([
            inner("app_settings.key", "=", sql<string>`${prefix} || grabs.id`),
            inner("app_settings.key", "=", sql<string>`${holdPrefix} || grabs.id`),
          ])))),
      ]))
      .orderBy("updated_at").limit(200).execute();
    if (markers.length) await this.db.deleteFrom("app_settings").where("key", "in", markers.map((marker) => marker.key)).execute();
  }
}

/** Global backpressure only counts clients with recent positive reachability evidence. A held
 * resource keeps its own grab/ownership fence and cannot block unrelated campaigns indefinitely.
 */
export async function reachableDownloadQueueDepth(db: Db, now = new Date()): Promise<number> {
  const fresh = new Date(now.getTime() - 5 * 60_000).toISOString();
  const row = await db.selectFrom("grabs")
    .innerJoin("download_clients", "download_clients.id", "grabs.download_client_id")
    .innerJoin("download_client_health", "download_client_health.client_id", "download_clients.id")
    .select((eb) => eb.fn.countAll<number>().as("n"))
    .where("grabs.status", "in", ["sent", "downloading"])
    .where("download_clients.enabled", "=", 1).where("download_client_health.state", "=", "healthy")
    .where("download_client_health.last_test_at", ">=", fresh)
    .where("download_client_health.last_test_at", "<=", now.toISOString())
    .where((eb) => eb.not(eb.exists(eb.selectFrom("app_settings").select("key")
      .where("key", "=", sql<string>`'client-job.hold:' || grabs.id`))))
    .executeTakeFirstOrThrow();
  return Number(row.n);
}
