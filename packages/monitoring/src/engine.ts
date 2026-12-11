import { randomUUID } from "node:crypto";
import type { Db, MonitorableSourcesTable, MonitoringMode } from "@mediarr/database";
import { nowIso } from "@mediarr/database";
import {
  actionForMode,
  type ItemAction,
  passesFilter,
  needsFormatDetails,
  type BackfillMode,
  type BackfillState,
  type DiscoveredItem,
  type MonitorCursor,
  type MonitorFilter,
  type MonitorProvider,
} from "./types.js";

function filterMetadata(
  filter: MonitorFilter
): ("publishedAt" | "durationSeconds" | "formatDetails")[] {
  // Format-level filters always need probed details; unknown details never pass them.
  const details = needsFormatDetails(filter) ? (["formatDetails"] as const) : [];
  if (!filter.requireKnownMetadata) return [...details];
  return [
    ...details,
    ...(filter.sinceDate ? ["publishedAt" as const] : []),
    ...(filter.minDurationSeconds != null || filter.maxDurationSeconds != null
      ? ["durationSeconds" as const]
      : []),
  ];
}

/**
 * MonitorEngine (M26) — the ONE durable machinery for every recurring source. It owns the
 * schedule (a single monitor.tick, never per-domain loops), the durable cursor, the monitoring
 * modes, the filters, downtime catch-up (via the cursor) and the discovery ledger. Domains plug
 * in only a MonitorProvider (discover) and an `onAcquire` callback (how their items become
 * acquisitions). Future monitoring and historical backfill are SEPARATE operations.
 */

export interface MonitorEngineCallbacks {
  /** invoked when a discovered item should be acquired (mode auto/future). Return acquired=true
   *  when acquisition was initiated. Domain-specific; the engine stays generic. */
  onAcquire?: (input: {
    source: MonitorableSourcesTable;
    item: DiscoveredItem;
    discoveredItemId: string;
  }) => Promise<{
    acquired: boolean;
    /** the item was handed to another lifecycle (e.g. waiting for a final VOD): never re-driven */
    handedOff?: boolean;
    reason?: string;
  }>;
}

export interface CreateSourceInput {
  kind: string;
  provider: string;
  locator: string;
  label: string;
  mode: MonitoringMode;
  identityRef?: string | null;
  filter?: MonitorFilter;
  policy?: Record<string, unknown>;
  pollIntervalSeconds?: number;
  /** start the future cursor at "now" so future_only ignores pre-existing history */
  startAtNow?: boolean;
}

export interface TickReport {
  sourceId: string | null;
  checked: number;
  discovered: number;
  acquired: number;
  reviewed: number;
  reason: string | null;
}

/** A17: wait after the n-th failed monitor acquisition attempt: 5, 10, 20, then 40 minutes. */
export function monitorRetryBackoffMs(attempts: number): number {
  return 5 * 60_000 * 2 ** Math.min(3, Math.max(0, attempts - 1));
}

function parsePolicy(raw: string | null | undefined): Record<string, unknown> {
  try {
    const value = JSON.parse(raw ?? "{}") as unknown;
    return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export class MonitorEngine {
  readonly #providers = new Map<string, MonitorProvider>();

  constructor(
    private readonly db: Db,
    private readonly callbacks: MonitorEngineCallbacks = {}
  ) {}

  register(provider: MonitorProvider): void {
    if (this.#providers.has(provider.key))
      throw new Error(`monitor provider "${provider.key}" already registered`);
    this.#providers.set(provider.key, provider);
  }

  async createSource(input: CreateSourceInput): Promise<string> {
    const id = randomUUID();
    const now = nowIso();
    const cursor: MonitorCursor | null = input.startAtNow ? { lastPublishedAt: now } : null;
    await this.db
      .insertInto("monitorable_sources")
      .values({
        id,
        kind: input.kind,
        provider: input.provider,
        locator: input.locator,
        label: input.label,
        identity_ref: input.identityRef ?? null,
        mode: input.mode,
        filter: JSON.stringify(input.filter ?? {}),
        policy: JSON.stringify(input.policy ?? {}),
        cursor: cursor ? JSON.stringify(cursor) : null,
        backfill_state: null,
        paused: input.mode === "paused" ? 1 : 0,
        poll_interval_seconds: input.pollIntervalSeconds ?? 3600,
        next_check_at: now,
        last_check_at: null,
        last_success_at: null,
        last_change_at: null,
        last_error: null,
        check_generation: 0,
        backfill_generation: 0,
        created_at: now,
        updated_at: now,
      })
      .execute();
    return id;
  }

  /**
   * Bring an unpaused source's next poll forward to now (a WebSub push, TODO 21). A claimed source's
   * lease is never more than 5 minutes ahead, so only a schedule further out is moved: a running or
   * imminent check is left alone and the claim/generation fence is untouched.
   */
  async nudge(sourceId: string): Promise<boolean> {
    const now = Date.now();
    const result = await this.db
      .updateTable("monitorable_sources")
      .set({ next_check_at: new Date(now).toISOString() })
      .where("id", "=", sourceId)
      .where("paused", "=", 0)
      .where("next_check_at", ">", new Date(now + 5 * 60_000).toISOString())
      .executeTakeFirst();
    return Number(result.numUpdatedRows ?? 0n) > 0;
  }

  async setPaused(sourceId: string, paused: boolean): Promise<void> {
    await this.db
      .updateTable("monitorable_sources")
      .set({ paused: paused ? 1 : 0, updated_at: nowIso() })
      .where("id", "=", sourceId)
      .execute();
  }

  /** Requests a backfill (history walk) — SEPARATE from future monitoring. */
  async requestBackfill(sourceId: string, mode: BackfillMode): Promise<void> {
    const state: BackfillState = {
      request: mode,
      cursor: null,
      processed: 0,
      done: mode.kind === "none",
    };
    await this.db
      .updateTable("monitorable_sources")
      .set({ backfill_state: JSON.stringify(state), updated_at: nowIso() })
      .where("id", "=", sourceId)
      .execute();
  }

  /**
   * EXECUTE one batch of a requested backfill (R10.2). Previously `requestBackfill` only recorded the
   * request and nothing ever walked history. This drives the history walk (direction "backfill"),
   * materializing + acquiring items exactly like a future tick (mode-aware, unique-index-deduped,
   * acquire fires only for the row this call materialized), advancing the independent backfill cursor,
   * and honoring the requested bound (newest-N / since-date / all). Idempotent and resumable: call
   * repeatedly (via the monitor.backfill job) until `done`. Returns done=true when there is nothing
   * pending, so the caller can stop.
   */
  async runBackfill(
    sourceId: string
  ): Promise<{
    sourceId: string;
    processed: number;
    acquired: number;
    done: boolean;
    reason: string | null;
  }> {
    const source = await this.db
      .selectFrom("monitorable_sources")
      .selectAll()
      .where("id", "=", sourceId)
      .executeTakeFirst();
    if (!source || !source.backfill_state)
      return { sourceId, processed: 0, acquired: 0, done: true, reason: "no backfill requested" };
    if (source.paused === 1 || source.mode === "paused")
      return { sourceId, processed: 0, acquired: 0, done: false, reason: "source paused" };
    const state = JSON.parse(source.backfill_state) as BackfillState;
    if (state.done || state.request.kind === "none")
      return {
        sourceId,
        processed: state.processed,
        acquired: 0,
        done: true,
        reason: "backfill complete",
      };

    // V3-H10b — CLAIM the backfill by bumping its own generation (CAS on the value we read). A second
    // concurrent backfill worker loses the CAS and backs off; every finalizing write below is fenced by
    // the generation we captured, so a stale worker whose source was re-claimed under a higher
    // generation updates ZERO rows and cannot regress the backfill cursor / processed / done.
    const generation = source.backfill_generation + 1;
    const claim = await this.db
      .updateTable("monitorable_sources")
      .set({ backfill_generation: generation })
      .where("id", "=", sourceId)
      .where("backfill_generation", "=", source.backfill_generation)
      .executeTakeFirst();
    if (Number(claim.numUpdatedRows ?? 0n) === 0) {
      return {
        sourceId,
        processed: state.processed,
        acquired: 0,
        done: false,
        reason: "backfill claimed by another worker",
      };
    }

    const provider = this.#providers.get(source.provider);
    if (!provider) {
      await this.#saveBackfill(sourceId, { ...state, done: true }, generation);
      return {
        sourceId,
        processed: state.processed,
        acquired: 0,
        done: true,
        reason: `no provider "${source.provider}"`,
      };
    }
    const filter = state.request.filter ?? (JSON.parse(source.filter) as MonitorFilter);
    const historySource = state.request.mode ? { ...source, mode: state.request.mode } : source;

    let result;
    try {
      result = await provider.discover({
        locator: source.locator,
        cursor: state.cursor,
        direction: "backfill",
        limit: 100,
        requiredMetadata: filterMetadata(filter),
        policy: parsePolicy(source.policy),
      });
    } catch (err) {
      // leave the state un-done so a later backfill job retries; surface the error on the source
      await this.db
        .updateTable("monitorable_sources")
        .set({
          last_error: (err instanceof Error ? err.message : String(err)).slice(0, 500),
          updated_at: nowIso(),
        })
        .where("id", "=", sourceId)
        .execute();
      return {
        sourceId,
        processed: state.processed,
        acquired: 0,
        done: false,
        reason: "provider error",
      };
    }

    const now = nowIso();
    let processed = state.processed;
    let acquired = 0;
    let reachedCutoff = false;
    for (const item of result.items) {
      if (state.request.kind === "newest" && processed >= state.request.count) break;
      if (
        state.request.kind === "since" &&
        item.publishedAt &&
        item.publishedAt < state.request.date
      ) {
        reachedCutoff = true; // walked past the requested horizon
        break;
      }
      const materialized = await this.#materialize(historySource, item, filter, now);
      processed++;
      if (!materialized) continue; // already existed / lost the unique-index race
      if (materialized.acquired) acquired++;
    }

    // done when: the provider is exhausted, the newest-N quota is met, or we crossed the since-cutoff
    const exhausted = result.items.length === 0;
    const reachedCount = state.request.kind === "newest" && processed >= state.request.count;
    const done = exhausted || reachedCount || reachedCutoff;
    await this.#saveBackfill(
      sourceId,
      { ...state, cursor: result.cursor, processed, done },
      generation
    );
    return { sourceId, processed, acquired, done, reason: null };
  }

  /** Persist backfill state, FENCED by the backfill generation the run claimed (V3-H10b). A stale
   * worker whose generation was superseded updates ZERO rows. */
  async #saveBackfill(sourceId: string, state: BackfillState, generation: number): Promise<void> {
    await this.db
      .updateTable("monitorable_sources")
      .set({ backfill_state: JSON.stringify(state), updated_at: nowIso() })
      .where("id", "=", sourceId)
      .where("backfill_generation", "=", generation)
      .execute();
  }

  /**
   * Materialize ONE discovered item (dedupe via the unique index) and, for an acquire-mode source, run
   * the acquisition exactly once — only for the call that actually inserted the row. Shared by future
   * ticks and backfill so both paths behave identically. Returns null if the row already existed.
   */
  async #materialize(
    source: MonitorableSourcesTable,
    item: DiscoveredItem,
    filter: MonitorFilter,
    now: string
  ): Promise<{ action: ItemAction; acquired: boolean } | null> {
    const existing = await this.db
      .selectFrom("discovered_items")
      .select("id")
      .where("source_id", "=", source.id)
      .where("external_id", "=", item.externalId)
      .executeTakeFirst();
    if (existing) return null;
    const filterResult = passesFilter(item, filter);
    const action = filterResult.ok ? actionForMode(source.mode) : "skip";
    const state =
      action === "acquire"
        ? "accepted"
        : action === "review"
          ? "review"
          : action === "skip"
            ? "skipped"
            : "discovered";
    const itemId = randomUUID();

    // V3-H10a — DURABLE HANDOFF: the discovered item AND (for acquire) its acquisition intent are
    // persisted in ONE transaction, so a crash before onAcquire cannot lose the acquisition. The
    // intent's UNIQUE(discovered_item_id) makes the handoff exactly-once; the dispatcher recovers any
    // intent whose onAcquire never completed.
    const inserted = await this.db.transaction().execute(async (trx): Promise<boolean> => {
      const insert = await trx
        .insertInto("discovered_items")
        .values({
          id: itemId,
          source_id: source.id,
          external_id: item.externalId,
          title: item.title,
          published_at: item.publishedAt ?? null,
          metadata: JSON.stringify(item.metadata ?? {}),
          state,
          reason: filterResult.ok ? null : (filterResult.reason ?? "filtered"),
          discovered_at: now,
          updated_at: now,
        })
        .onConflict((oc) => oc.columns(["source_id", "external_id"]).doNothing())
        .executeTakeFirst();
      if (Number(insert?.numInsertedOrUpdatedRows ?? 0n) === 0) return false; // lost the unique-index race
      if (action === "acquire") {
        await trx
          .insertInto("monitor_acquisitions")
          .values({
            id: randomUUID(),
            discovered_item_id: itemId,
            source_id: source.id,
            status: "pending",
            reason: null,
            attempts: 0,
            created_at: now,
            updated_at: now,
          })
          .execute();
      }
      return true;
    });
    if (!inserted) return null;

    if (action === "acquire" && this.callbacks.onAcquire) {
      // fast path: run the intent inline now (preserving tick/backfill semantics). If the process
      // crashes before/within this, the pending intent above is recovered by dispatchAcquisitions().
      return { action, acquired: (await this.#runIntent(source, item, itemId)).acquired };
    }
    return { action, acquired: false };
  }

  /** Execute one persisted acquisition intent via onAcquire and record the terminal state. */
  async #runIntent(
    source: MonitorableSourcesTable,
    item: DiscoveredItem,
    discoveredItemId: string
  ): Promise<{ acquired: boolean; reason?: string }> {
    const outcome: { acquired: boolean; handedOff?: boolean; reason?: string } =
      await this.callbacks.onAcquire!({ source, item, discoveredItemId }).catch(() => ({
        acquired: false,
        reason: "acquire callback failed",
      }));
    const settled = outcome.acquired || outcome.handedOff === true;
    const MAX_ATTEMPTS = 5;
    await this.db
      .updateTable("discovered_items")
      .set({
        state: settled ? "acquiring" : "accepted",
        ...(outcome.reason ? { reason: outcome.reason } : {}),
        updated_at: nowIso(),
      })
      .where("id", "=", discoveredItemId)
      .execute();
    const cur = await this.db
      .selectFrom("monitor_acquisitions")
      .select(["attempts"])
      .where("discovered_item_id", "=", discoveredItemId)
      .executeTakeFirst();
    const attempts = (cur?.attempts ?? 0) + 1;
    const status = settled ? "done" : attempts >= MAX_ATTEMPTS ? "failed" : "pending";
    await this.db
      .updateTable("monitor_acquisitions")
      .set({ status, reason: outcome.reason ?? null, attempts, updated_at: nowIso() })
      .where("discovered_item_id", "=", discoveredItemId)
      .execute();
    return { acquired: outcome.acquired, ...(outcome.reason ? { reason: outcome.reason } : {}) };
  }

  /**
   * V3-H10a dispatcher — drives any acquisition intent whose onAcquire never completed (crash between
   * the discovered-item commit and onAcquire, or an onAcquire that failed and is retryable). Each row
   * is CAS-claimed (pending → dispatching) so two concurrent dispatchers never double-acquire; stale
   * `dispatching` rows (a dispatcher that itself crashed) are reclaimed after a grace. onAcquire's own
   * downstream idempotency keys make a re-drive safe. Returns how many acquisitions it completed.
   */
  async dispatchAcquisitions(
    limit = 50,
    staleMs = 5 * 60_000
  ): Promise<{ claimed: number; acquired: number }> {
    if (!this.callbacks.onAcquire) return { claimed: 0, acquired: 0 };
    const staleBefore = new Date(Date.now() - staleMs).toISOString();
    // reclaim intents abandoned by a crashed dispatcher
    await this.db
      .updateTable("monitor_acquisitions")
      .set({ status: "pending", updated_at: nowIso() })
      .where("status", "=", "dispatching")
      .where("updated_at", "<", staleBefore)
      .execute();

    // A17: a failed attempt is retried after an exponential backoff measured from its last
    // attempt (`updated_at`), not re-driven on every tick. Never-attempted intents (a crash before
    // onAcquire ran) are due at once.
    const now = Date.now();
    const pending = await this.db
      .selectFrom("monitor_acquisitions")
      .selectAll()
      .where("status", "=", "pending")
      .where((eb) =>
        eb.or([
          eb("attempts", "<=", 0),
          ...[1, 2, 3, 4].map((attempts) =>
            eb.and([
              attempts === 4 ? eb("attempts", ">=", attempts) : eb("attempts", "=", attempts),
              eb(
                "updated_at",
                "<=",
                new Date(now - monitorRetryBackoffMs(attempts)).toISOString()
              ),
            ])
          ),
        ])
      )
      .orderBy("created_at")
      .limit(limit)
      .execute();
    let claimed = 0;
    let acquired = 0;
    for (const row of pending) {
      const claim = await this.db
        .updateTable("monitor_acquisitions")
        .set({ status: "dispatching", updated_at: nowIso() })
        .where("id", "=", row.id)
        .where("status", "=", "pending")
        .executeTakeFirst();
      if (Number(claim.numUpdatedRows ?? 0n) === 0) continue; // another dispatcher won this row
      claimed++;
      const di = await this.db
        .selectFrom("discovered_items")
        .selectAll()
        .where("id", "=", row.discovered_item_id)
        .executeTakeFirst();
      const src = await this.db
        .selectFrom("monitorable_sources")
        .selectAll()
        .where("id", "=", row.source_id)
        .executeTakeFirst();
      if (!di || !src) {
        await this.db
          .updateTable("monitor_acquisitions")
          .set({
            status: "failed",
            reason: "discovered item or source missing",
            updated_at: nowIso(),
          })
          .where("id", "=", row.id)
          .execute();
        continue;
      }
      const item: DiscoveredItem = {
        externalId: di.external_id,
        title: di.title,
        publishedAt: di.published_at,
        metadata: JSON.parse(di.metadata) as Record<string, unknown>,
      };
      if ((await this.#runIntent(src, item, di.id)).acquired) acquired++;
    }
    return { claimed, acquired };
  }

  /** Processes ONE due source (future direction). Called repeatedly by the monitor.tick job. */
  async tick(): Promise<TickReport> {
    const now = nowIso();
    const source = await this.db
      .selectFrom("monitorable_sources")
      .selectAll()
      .where("paused", "=", 0)
      .where("next_check_at", "<=", now)
      .orderBy("next_check_at")
      .executeTakeFirst();
    if (!source)
      return {
        sourceId: null,
        checked: 0,
        discovered: 0,
        acquired: 0,
        reviewed: 0,
        reason: "no due sources",
      };

    // R10.1 — CLAIM the source atomically before processing it. Two concurrent monitor.tick jobs
    // would otherwise both select the same due source, both discover the same items, and both fire
    // onAcquire (the discovered_items unique index dedupes the ROW, but not the acquisition side
    // effect → a double download). The compare-and-swap on the exact next_check_at we read lets
    // exactly one tick win and pushes the source to a short lease; a crash mid-tick simply retries
    // once the lease elapses. The final cursor/next_check_at write below supersedes the lease.
    // H-monitor — the claim also BUMPS a durable execution generation. Every finalizing write below
    // is fenced by the generation we captured here, so a stale worker that overran its lease (its
    // source since re-claimed under a higher generation) updates ZERO rows and cannot regress the
    // cursor / schedule / health / backfill. The CAS on the exact next_check_at guarantees a single
    // winner, so the increment happens exactly once.
    const generation = source.check_generation + 1;
    const leaseUntil = new Date(Date.now() + 5 * 60_000).toISOString();
    const claim = await this.db
      .updateTable("monitorable_sources")
      .set({ next_check_at: leaseUntil, check_generation: generation })
      .where("id", "=", source.id)
      .where("next_check_at", "=", source.next_check_at)
      .where("check_generation", "=", source.check_generation)
      .executeTakeFirst();
    if (Number(claim.numUpdatedRows ?? 0n) === 0) {
      return {
        sourceId: source.id,
        checked: 0,
        discovered: 0,
        acquired: 0,
        reviewed: 0,
        reason: "source claimed by another tick",
      };
    }

    const provider = this.#providers.get(source.provider);
    if (!provider) {
      await this.#reschedule(source, `no provider "${source.provider}"`, generation);
      return {
        sourceId: source.id,
        checked: 1,
        discovered: 0,
        acquired: 0,
        reviewed: 0,
        reason: "provider missing",
      };
    }

    const cursor: MonitorCursor | null = source.cursor
      ? (JSON.parse(source.cursor) as MonitorCursor)
      : null;
    const filter: MonitorFilter = JSON.parse(source.filter) as MonitorFilter;
    const report: TickReport = {
      sourceId: source.id,
      checked: 1,
      discovered: 0,
      acquired: 0,
      reviewed: 0,
      reason: null,
    };

    let result;
    try {
      result = await provider.discover({
        locator: source.locator,
        cursor,
        direction: "future",
        limit: 100,
        requiredMetadata: filterMetadata(filter),
        policy: parsePolicy(source.policy),
      });
    } catch (err) {
      await this.#reschedule(source, err instanceof Error ? err.message : String(err), generation);
      report.reason = "provider error";
      return report;
    }

    // ledger-dedupe + durable handoff: #materialize records each new item AND (for acquire) its
    // durable acquisition intent in ONE transaction, then runs onAcquire inline. R10.1 concurrent-tick
    // safety is preserved by the discovered_items unique index (a conflicting insert returns null and
    // fires no acquisition). V3-H10a: the intent survives a crash before onAcquire (recovered by the
    // dispatcher), so a monitored acquisition can never be silently lost.
    for (const item of result.items) {
      const outcome = await this.#materialize(source, item, filter, now);
      if (!outcome) continue; // already recorded / lost the unique-index race
      report.discovered++;
      if (outcome.action === "review") report.reviewed++;
      if (outcome.acquired) report.acquired++;
    }

    // advance the durable cursor + health + next check — FENCED by our claimed generation. If a newer
    // worker re-claimed this source while we were slow, its generation is higher and this write is a
    // no-op: a stale worker can never regress the cursor or overwrite the newer schedule/health.
    await this.db
      .updateTable("monitorable_sources")
      .set({
        cursor: JSON.stringify(result.cursor),
        last_check_at: now,
        last_success_at: now,
        ...(report.discovered > 0 ? { last_change_at: now } : {}),
        last_error: null,
        next_check_at: this.#nextCheck(source, result.nextPollAfter),
        updated_at: now,
      })
      .where("id", "=", source.id)
      .where("check_generation", "=", generation)
      .execute();
    return report;
  }

  /**
   * Accept a reviewed item from the queue and RUN the acquisition exactly once (R10.3 / V4-M1). The old
   * "accept" merely relabeled the row and never acquired; the interim version CAS-ed the item to
   * `acquiring` and ran onAcquire inline WITHOUT first persisting a durable acquisition intent — so a
   * crash after the CAS but before/within onAcquire left the item stuck in `acquiring` with no pending
   * `monitor_acquisitions` row, and dispatchAcquisitions() (which only drives pending intents) could
   * never recover it → the acquisition was LOST.
   *
   * V4-M1 — DURABLE HANDOFF, identical to #materialize: the CAS (review/accepted → acquiring) AND the
   * durable pending intent are written in ONE transaction. A double-click/concurrent accept loses the
   * CAS and acquires nothing. A crash before dispatch leaves the pending intent, which
   * dispatchAcquisitions() drives to EXACTLY ONE acquisition (its own CAS + onAcquire's downstream
   * idempotency key). onAcquire only ever runs AFTER the intent is durable.
   */
  async acceptItem(
    discoveredItemId: string
  ): Promise<{ acquired: boolean; reason?: string; state: string }> {
    const claimed = await this.db.transaction().execute(async (trx): Promise<boolean> => {
      // CAS straight to "acquiring": only an un-acquired item (review, or an accepted-but-never-acquired
      // legacy row) qualifies. A concurrent accept that lost this CAS updates zero rows.
      const claim = await trx
        .updateTable("discovered_items")
        .set({ state: "acquiring", updated_at: nowIso() })
        .where("id", "=", discoveredItemId)
        .where("state", "in", ["review", "accepted"])
        .executeTakeFirst();
      if (Number(claim.numUpdatedRows ?? 0n) === 0) return false;
      // durable acquisition intent in the SAME transaction. Idempotent on the UNIQUE discovered_item_id:
      // a legacy acquire-mode row may already have a (terminal) intent — reset it to pending so the
      // dispatcher re-drives it. onAcquire's own idempotency keeps the actual acquisition exactly-once.
      await trx
        .insertInto("monitor_acquisitions")
        .values({
          id: randomUUID(),
          discovered_item_id: discoveredItemId,
          source_id: (
            await trx
              .selectFrom("discovered_items")
              .select("source_id")
              .where("id", "=", discoveredItemId)
              .executeTakeFirstOrThrow()
          ).source_id,
          status: "pending",
          reason: null,
          attempts: 0,
          created_at: nowIso(),
          updated_at: nowIso(),
        })
        .onConflict((oc) =>
          oc
            .column("discovered_item_id")
            .doUpdateSet({ status: "pending", reason: null, updated_at: nowIso() })
        )
        .execute();
      return true;
    });
    if (!claimed) {
      const cur = await this.db
        .selectFrom("discovered_items")
        .select("state")
        .where("id", "=", discoveredItemId)
        .executeTakeFirst();
      return { acquired: false, reason: "already handled", state: cur?.state ?? "unknown" };
    }

    const item = await this.db
      .selectFrom("discovered_items")
      .selectAll()
      .where("id", "=", discoveredItemId)
      .executeTakeFirstOrThrow();
    const source = await this.db
      .selectFrom("monitorable_sources")
      .selectAll()
      .where("id", "=", item.source_id)
      .executeTakeFirstOrThrow();
    if (!this.callbacks.onAcquire) {
      // no acquisition wired: settle the durable intent so it is not left dangling for the dispatcher.
      await this.db
        .updateTable("discovered_items")
        .set({ state: "accepted", updated_at: nowIso() })
        .where("id", "=", discoveredItemId)
        .execute();
      await this.db
        .updateTable("monitor_acquisitions")
        .set({
          status: "failed",
          reason: "no acquisition wired for this domain",
          updated_at: nowIso(),
        })
        .where("discovered_item_id", "=", discoveredItemId)
        .execute();
      return { acquired: false, reason: "no acquisition wired for this domain", state: "accepted" };
    }
    // fast path: run the now-durable intent inline. A crash here is recovered by dispatchAcquisitions().
    const monitorItem = {
      externalId: item.external_id,
      title: item.title,
      publishedAt: item.published_at,
      metadata: JSON.parse(item.metadata) as Record<string, unknown>,
    };
    const outcome = await this.#runIntent(source, monitorItem, discoveredItemId);
    return {
      acquired: outcome.acquired,
      ...(outcome.reason ? { reason: outcome.reason } : {}),
      state: outcome.acquired ? "acquiring" : "accepted",
    };
  }

  async #reschedule(
    source: MonitorableSourcesTable,
    error: string,
    generation: number
  ): Promise<void> {
    const now = nowIso();
    await this.db
      .updateTable("monitorable_sources")
      .set({
        last_check_at: now,
        last_error: error.slice(0, 500),
        next_check_at: this.#nextCheck(source, null),
        updated_at: now,
      })
      .where("id", "=", source.id)
      .where("check_generation", "=", generation) // H-monitor: a stale worker cannot reschedule
      .execute();
  }

  #nextCheck(source: MonitorableSourcesTable, providerHint: string | null | undefined): string {
    const base = Date.now() + source.poll_interval_seconds * 1000;
    const hint = providerHint ? new Date(providerHint).getTime() : 0;
    return new Date(Math.max(base, hint)).toISOString();
  }
}
