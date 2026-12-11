import { randomUUID } from "node:crypto";
import type { CampaignsTable, Db } from "@mediarr/database";
import { nowIso, sql } from "@mediarr/database";

/** A5: cooldown after a dispatched search that failed or was cancelled (capped by the campaign's). */
export const HUNT_FAILURE_COOLDOWN_MS = 60 * 60_000;

export interface HuntTarget {
  /** stable resource reference, e.g. "movie:<uuid>" or "episode:<uuid>" */
  resourceRef: string;
  /** ordering key for the durable cursor (stable, monotonic per campaign query) */
  cursorKey: string;
  /** exact canonical representation slot to search; absent means the legacy item-wide scope */
  representationSlot?: string | null;
}

export interface HuntTargetPage {
  targets: HuntTarget[];
  nextCursor: string | null;
  complete: boolean;
}

export type HuntTargetResult = HuntTarget[] | HuntTargetPage;

export interface HuntTickResult {
  campaignId: string | null;
  searched: HuntTarget[];
  skipped: { resourceRef: string; representationSlot?: string; reason: string }[];
  reason: string | null; // why nothing/less happened (backpressure, no campaigns, exhausted)
}

export interface HuntPreviewItem extends HuntTarget {
  /** Whether this target could be searched at the instant the preview was made. */
  eligible: boolean;
  /** Human-readable cooldown/eligibility explanation for the operator. */
  reason: string;
  nextEligibleAt: string | null;
}

export interface HuntPreviewResult {
  campaignId: string;
  campaign: {
    name: string;
    type: CampaignsTable["type"];
    domain: string | null;
    state: CampaignsTable["state"];
    batchSize: number;
    cooldownHours: number;
    maxQueueDepth: number;
  };
  /** The persisted cursor used as the starting point. The preview never advances it. */
  cursorAfter: string | null;
  /** True when the preview had to continue from the beginning after reaching the end. */
  wrapped: boolean;
  queueDepth: number;
  queueBlocked: boolean;
  items: HuntPreviewItem[];
  /** The first currently eligible targets a real tick would search, subject to queue state. */
  selected: HuntTarget[];
  counts: {
    inspected: number;
    eligibleNow: number;
    coolingDown: number;
    selected: number;
  };
  /** A bounded preview is deliberately honest when more targets remain than were inspected. */
  truncated: boolean;
  reason: string | null;
}

export interface HuntCallbacks {
  /** eligible targets after the cursor, in cursor order; pages advance over scanned targets */
  listTargets: (
    campaign: CampaignsTable,
    afterCursorKey: string | null,
    limit: number
  ) => Promise<HuntTargetResult>;
  /** current downstream queue depth (active grabs) for backpressure */
  queueDepth: () => Promise<number>;
  /** run one item's search+decision; returns whether a grabbable candidate was found */
  searchOne: (
    campaign: CampaignsTable,
    target: HuntTarget,
    /** the tick's abort signal (job cancellation/timeout); the search should observe it */
    signal?: AbortSignal
  ) => Promise<{ found: boolean; deferredUntil?: string; searched?: boolean }>;
}

/**
 * Search Campaign / Hunt Engine. Durable campaigns iterate their eligible targets in small
 * batches with a persisted cursor. Guarantees:
 * - fairness: each tick services the LEAST-recently-serviced active campaign only;
 * - backpressure: a tick is skipped entirely while the downstream queue is above the campaign's
 *   depth limit;
 * - cooldown: an item searched within its campaign's cooldown window (per the attempt ledger)
 *   is skipped with a recorded reason and revisited on a later pass;
 * - restart safety: cursor/state live in the campaigns row — a restart resumes mid-list;
 * - no startup storm: work happens only inside scheduled ticks, one batch per tick.
 */
export class HuntEngine {
  #lastStamp = 0;

  static readonly MAX_PREVIEW_TARGETS = 200;

  constructor(
    private readonly db: Db,
    private readonly callbacks: HuntCallbacks
  ) {}

  /** strictly monotonic ISO stamp so same-millisecond ticks still rotate fairly */
  #serviceStamp(): string {
    const now = Math.max(Date.now(), this.#lastStamp + 1);
    this.#lastStamp = now;
    return new Date(now).toISOString();
  }

  async createCampaign(input: {
    name: string;
    type: CampaignsTable["type"];
    domain?: string;
    batchSize?: number;
    cooldownHours?: number;
    maxQueueDepth?: number;
  }): Promise<string> {
    const id = randomUUID();
    const now = nowIso();
    await this.db
      .insertInto("campaigns")
      .values({
        id,
        name: input.name,
        type: input.type,
        domain: input.domain ?? null,
        state: "active",
        batch_size: input.batchSize ?? 5,
        cooldown_hours: input.cooldownHours ?? 24,
        max_queue_depth: input.maxQueueDepth ?? 10,
        cursor: null,
        last_serviced_at: null,
        items_searched: 0,
        items_found: 0,
        created_at: now,
        updated_at: now,
      })
      .execute();
    return id;
  }

  async setState(campaignId: string, state: CampaignsTable["state"]): Promise<void> {
    await this.db
      .updateTable("campaigns")
      .set({ state, updated_at: nowIso() })
      .where("id", "=", campaignId)
      .execute();
  }

  /** Why is this item not being searched right now? (G09 explainability) */
  async itemStatus(
    campaign: CampaignsTable,
    resourceRef: string,
    representationSlot?: string
  ): Promise<{ eligible: boolean; reason: string; nextEligibleAt: string | null }> {
    const cooldownMs = campaign.cooldown_hours * 3_600_000;
    // A5: an attempt that dispatched to no indexer (all skipped: rate limit, disabled,
    // unavailable) searched nothing and is free. A completed dispatched search starts the campaign
    // cooldown; a failed/cancelled one that did reach indexers starts the shorter failure cooldown,
    // so a broken indexer is not hammered on a small wanted list.
    const latest = async (completed: boolean) => {
      let attempts = this.db
        .selectFrom("search_attempts")
        .select(["started_at", "result_count", "outcome"])
        .where("resource_ref", "=", resourceRef)
        .where("dispatched_count", ">", 0)
        .where("outcome", completed ? "=" : "!=", "completed")
        .orderBy("started_at", "desc")
        .limit(1);
      attempts = representationSlot
        ? attempts.where("representation_slot", "=", representationSlot)
        : attempts.where("representation_slot", "is", null);
      return attempts.executeTakeFirst();
    };
    const [completedAttempt, failedAttempt] = [await latest(true), await latest(false)];
    if (!completedAttempt && !failedAttempt)
      return { eligible: true, reason: "never searched", nextEligibleAt: null };
    const now = Date.now();
    if (completedAttempt) {
      const startedAt = new Date(completedAttempt.started_at).getTime();
      const elapsed = now - startedAt;
      if (elapsed < cooldownMs)
        return {
          eligible: false,
          reason: `searched ${Math.round(elapsed / 60000)}m ago with ${completedAttempt.result_count} results; campaign cooldown ${campaign.cooldown_hours}h`,
          nextEligibleAt: new Date(startedAt + cooldownMs).toISOString(),
        };
    }
    if (failedAttempt) {
      const failureCooldownMs = Math.min(cooldownMs, HUNT_FAILURE_COOLDOWN_MS);
      const startedAt = new Date(failedAttempt.started_at).getTime();
      const elapsed = now - startedAt;
      if (elapsed < failureCooldownMs)
        return {
          eligible: false,
          reason: `search ${failedAttempt.outcome} ${Math.round(elapsed / 60000)}m ago after reaching indexers; retry cooldown ${Math.round(failureCooldownMs / 60000)}m`,
          nextEligibleAt: new Date(startedAt + failureCooldownMs).toISOString(),
        };
    }
    return { eligible: true, reason: "cooldown elapsed", nextEligibleAt: null };
  }

  /**
   * Read-only campaign simulation. It uses the same target provider, cursor and cooldown logic as
   * tick(), but never calls searchOne() and never writes campaign, job or attempt state. The limit
   * is bounded so an operator can safely preview a large library without accidentally turning the
   * preview into an unmetered search or full-library operation.
   */
  async preview(campaignId: string, requestedLimit?: number): Promise<HuntPreviewResult | null> {
    const campaign = await this.db
      .selectFrom("campaigns")
      .selectAll()
      .where("id", "=", campaignId)
      .executeTakeFirst();
    if (!campaign) return null;

    const limit = Math.min(
      HuntEngine.MAX_PREVIEW_TARGETS,
      Math.max(
        1,
        Number.isFinite(requestedLimit)
          ? Math.trunc(requestedLimit as number)
          : campaign.batch_size * 4
      )
    );
    const cursorAfter = cursorFrom(campaign.cursor);
    let wrapped = false;
    const providerLimit = Math.min(HuntEngine.MAX_PREVIEW_TARGETS, limit + 1);
    let result = normalizeTargetResult(
      await this.callbacks.listTargets(campaign, cursorAfter, providerLimit),
      cursorAfter,
      providerLimit
    );
    if (result.targets.length === 0 && result.complete && cursorAfter !== null) {
      wrapped = true;
      result = normalizeTargetResult(
        await this.callbacks.listTargets(campaign, null, providerLimit),
        null,
        providerLimit
      );
    }

    const truncated = !result.complete || result.targets.length > limit;
    const items: HuntPreviewItem[] = [];
    for (const target of result.targets.slice(0, limit)) {
      const status = await this.itemStatus(
        campaign,
        target.resourceRef,
        target.representationSlot ?? undefined
      );
      items.push({ ...target, ...status });
    }

    const queueDepth = await this.callbacks.queueDepth();
    const queueBlocked = campaign.state === "active" && queueDepth >= campaign.max_queue_depth;
    const eligible = items.filter((item) => item.eligible);
    const selected =
      queueBlocked || campaign.state !== "active" ? [] : eligible.slice(0, campaign.batch_size);
    const coolingDown = items.length - eligible.length;

    let reason: string | null = null;
    if (campaign.state !== "active") reason = `campaign is ${campaign.state}`;
    else if (queueBlocked)
      reason = `backpressure: queue depth ${queueDepth} >= ${campaign.max_queue_depth}`;
    else if (items.length === 0 && !result.complete)
      reason = "bounded scan incomplete; more library entries remain to inspect";
    else if (items.length === 0) reason = "no eligible library targets";
    else if (selected.length === 0 && coolingDown === items.length)
      reason = "all inspected targets are inside the campaign cooldown";
    else if (selected.length === 0) reason = "no currently eligible targets in the preview";
    else if (truncated) reason = `preview limited to ${limit} targets`;

    return {
      campaignId: campaign.id,
      campaign: {
        name: campaign.name,
        type: campaign.type,
        domain: campaign.domain,
        state: campaign.state,
        batchSize: campaign.batch_size,
        cooldownHours: campaign.cooldown_hours,
        maxQueueDepth: campaign.max_queue_depth,
      },
      cursorAfter,
      wrapped,
      queueDepth,
      queueBlocked,
      items,
      selected,
      counts: {
        inspected: items.length,
        eligibleNow: eligible.length,
        coolingDown,
        selected: selected.length,
      },
      truncated,
      reason,
    };
  }

  /**
   * One scheduler tick: pick ONE campaign (fairness), process ONE batch. An aborted `signal`
   * stops the batch before the next target; targets already searched still advance the cursor
   * and counters, so a cancelled or timed-out tick never repeats finished work.
   */
  async tick(signal?: AbortSignal): Promise<HuntTickResult> {
    signal?.throwIfAborted();
    const campaign = await this.db
      .selectFrom("campaigns")
      .selectAll()
      .where("state", "=", "active")
      .orderBy((eb) => eb.fn.coalesce("last_serviced_at", eb.val("0000")), "asc")
      .limit(1)
      .executeTakeFirst();
    if (!campaign)
      return { campaignId: null, searched: [], skipped: [], reason: "no active campaigns" };

    const depth = await this.callbacks.queueDepth();
    if (depth >= campaign.max_queue_depth) {
      // still rotate fairness so one blocked campaign doesn't pin the scheduler
      await this.db
        .updateTable("campaigns")
        .set({ last_serviced_at: this.#serviceStamp() })
        .where("id", "=", campaign.id)
        .execute();
      return {
        campaignId: campaign.id,
        searched: [],
        skipped: [],
        reason: `backpressure: queue depth ${depth} >= ${campaign.max_queue_depth}`,
      };
    }

    const cursor = campaign.cursor
      ? (JSON.parse(campaign.cursor) as { after: string | null })
      : { after: null };
    // Over-fetch so cooldown skips still let the batch fill, without an unbounded provider page.
    const providerLimit = Math.min(HuntEngine.MAX_PREVIEW_TARGETS, campaign.batch_size * 4);
    let result = normalizeTargetResult(
      await this.callbacks.listTargets(campaign, cursor.after, providerLimit),
      cursor.after,
      providerLimit
    );
    let wrapped = false;
    if (result.targets.length === 0 && result.complete && cursor.after !== null) {
      // end of list: wrap the cursor and continue from the top within this tick
      cursor.after = null;
      wrapped = true;
      result = normalizeTargetResult(
        await this.callbacks.listTargets(campaign, null, providerLimit),
        null,
        providerLimit
      );
    }

    const searched: HuntTarget[] = [];
    const skipped: { resourceRef: string; representationSlot?: string; reason: string }[] = [];
    let found = 0;
    let consumed = 0;
    let interrupted: unknown = null;
    for (const target of result.targets) {
      if (searched.length >= campaign.batch_size) break;
      if (signal?.aborted) {
        interrupted = signal.reason ?? new Error("Hunt tick aborted");
        break;
      }
      const status = await this.itemStatus(
        campaign,
        target.resourceRef,
        target.representationSlot ?? undefined
      );
      consumed++;
      if (!status.eligible) {
        skipped.push({
          resourceRef: target.resourceRef,
          ...(target.representationSlot ? { representationSlot: target.representationSlot } : {}),
          reason: status.reason,
        });
        continue;
      }
      let outcome: { found: boolean; deferredUntil?: string; searched?: boolean };
      try {
        outcome = await this.callbacks.searchOne(campaign, target, signal);
      } catch (error) {
        // An interrupted target is re-offered on the next tick (cursor stays before it). A target
        // whose search failed is passed: the cursor and service time are stored before the error is
        // reported, so one failing item cannot hold the whole campaign on the same spot.
        if (signal?.aborted) consumed--;
        interrupted = error;
        break;
      }
      if (outcome.deferredUntil) skipped.push({
        resourceRef: target.resourceRef,
        ...(target.representationSlot ? { representationSlot: target.representationSlot } : {}),
        reason: `deferred until ${outcome.deferredUntil}`,
      });
      if (outcome.searched !== false) searched.push(target);
      if (outcome.found) found++;
    }

    const batchStoppedEarly = consumed < result.targets.length;
    const exhausted = result.targets.length === 0 && result.complete;
    const nextAfter = batchStoppedEarly
      ? (result.targets[consumed - 1]?.cursorKey ?? cursor.after)
      : result.targets.length > 0
        ? result.nextCursor
        : result.complete
          ? null
          : result.nextCursor;
    await this.db
      .updateTable("campaigns")
      .set({
        cursor: JSON.stringify({ after: nextAfter }),
        last_serviced_at: this.#serviceStamp(),
        // A21: concurrent ticks/preview edits must not lose counts — increment in SQL.
        items_searched: sql<number>`items_searched + ${searched.length}`,
        items_found: sql<number>`items_found + ${found}`,
        updated_at: nowIso(),
        ...(exhausted &&
        campaign.type === "missing" &&
        searched.length === 0 &&
        skipped.length === 0
          ? {} // stays active; the list may repopulate (new monitored items)
          : {}),
      })
      .where("id", "=", campaign.id)
      .execute();
    if (interrupted !== null) throw interrupted;

    return {
      campaignId: campaign.id,
      searched,
      skipped,
      reason:
        exhausted && !wrapped
          ? "list exhausted; cursor wrapped"
          : result.targets.length === 0 && !result.complete
            ? "scan incomplete; cursor advanced"
            : null,
    };
  }
}

function normalizeTargetResult(
  value: HuntTargetResult,
  after: string | null,
  limit: number
): HuntTargetPage {
  const isLegacyArray = Array.isArray(value);
  const page: HuntTargetPage = isLegacyArray
    ? {
        targets: value,
        nextCursor: value.at(-1)?.cursorKey ?? null,
        // A full legacy window cannot prove that the scan reached the end.
        complete: value.length < limit,
      }
    : value;

  // Legacy callbacks predate the page contract; keep their ordering and cursor behavior intact.
  if (isLegacyArray) return page;

  if (
    !page ||
    !Array.isArray(page.targets) ||
    typeof page.complete !== "boolean" ||
    (page.nextCursor !== null && typeof page.nextCursor !== "string") ||
    page.targets.length > limit
  ) {
    throw new Error("Hunt target provider returned a malformed or oversized page");
  }

  let previous = isLegacyArray ? null : after;
  for (const target of page.targets) {
    if (
      !target ||
      typeof target.resourceRef !== "string" ||
      target.resourceRef.length === 0 ||
      typeof target.cursorKey !== "string" ||
      target.cursorKey.length === 0 ||
      (target.representationSlot !== undefined &&
        target.representationSlot !== null &&
        (typeof target.representationSlot !== "string" ||
          target.representationSlot.length === 0)) ||
      (previous !== null && target.cursorKey <= previous)
    ) {
      throw new Error("Hunt target provider returned malformed or non-monotonic targets");
    }
    previous = target.cursorKey;
  }

  if (!isLegacyArray && page.nextCursor !== null && after !== null && page.nextCursor < after) {
    throw new Error("Hunt target provider cursor regressed");
  }
  if (
    page.targets.length > 0 &&
    (page.nextCursor === null || page.nextCursor < page.targets.at(-1)!.cursorKey)
  ) {
    throw new Error("Hunt target provider cursor precedes the last target");
  }
  if (
    !isLegacyArray &&
    !page.complete &&
    (page.nextCursor === null || (after !== null && page.nextCursor <= after))
  ) {
    throw new Error("Hunt target provider returned a non-progressing incomplete page");
  }

  return page;
}

function cursorFrom(raw: string | null): string | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === "object" && parsed !== null && "after" in parsed) {
      const after = (parsed as { after?: unknown }).after;
      return typeof after === "string" ? after : null;
    }
  } catch {
    // A malformed cursor is treated as an unadvanced cursor for a safe read-only preview.
  }
  return null;
}
