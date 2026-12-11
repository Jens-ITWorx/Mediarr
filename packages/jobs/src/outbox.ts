import { randomUUID } from "node:crypto";
import type { Db, OutboxTable } from "@mediarr/database";
import { nowIso, runAsActor } from "@mediarr/database";
import { sanitizeForEgress } from "@mediarr/networking";

/**
 * A deliverer resolves when the item is done. `{ notSent }` says it was settled without sending
 * (for example a paused target): nothing is retried, and the history shows why instead of a delivery.
 */
export type OutboxDeliverer = (
  kind: string,
  payload: unknown
) => Promise<void | { notSent: string }>;

/**
 * V4-C1b — re-authorization gate. Every outbox delivery is an EXTERNAL effect; before it is
 * dispatched the runtime re-evaluates the current mode (via the EffectBroker/MutationGuard). A
 * delivery enqueued under Normal but dispatched under DENY_ALL/Paused/Maintenance/Drain is NOT
 * delivered — it stays pending (no external call, no attempt consumed), and is retried when the mode
 * allows. Returns granted=false to withhold.
 */
export type OutboxAuthorizer = (
  kind: string,
  payload: unknown
) => Promise<{ granted: boolean; reason?: string; mode?: string }>;

/** Runs in the same transaction as dead-lettering; expose no delivery payload or secret error. */
export type OutboxDeadLetterObserver = (
  transaction: Db,
  delivery: Pick<OutboxTable, "id" | "kind">
) => Promise<void>;

/**
 * Integration outbox: external deliveries (notifications, webhooks) are enqueued durably and
 * dispatched with bounded retries + dead-lettering, so a crashed process or a down endpoint
 * never silently loses a delivery. Delivery adapters register per `kind` (M13 fills them in).
 */
export class Outbox {
  readonly #deliverers = new Map<string, OutboxDeliverer>();
  #authorize: OutboxAuthorizer | null = null;
  #onDeadLetter: OutboxDeadLetterObserver | null = null;
  /** A11: rows this dispatcher withheld under the current (denying) mode state. */
  readonly #withheld = new Set<string>();
  #timer: NodeJS.Timeout | null = null;
  #stopped = true;
  #activeTick: Promise<unknown> = Promise.resolve();
  #generation = 0;

  constructor(
    private readonly db: Db,
    private readonly options: {
      pollMs?: number;
      backoffBaseMs?: number;
      maxBackoffMs?: number;
      leaseMs?: number;
      /** A11: how long a delivery the current mode withholds waits before it is re-authorized. */
      deniedRetryMs?: number;
    } = {}
  ) {}

  /** V4-C1b: install the effect re-authorizer (the runtime binds it to the EffectBroker after setup). */
  setAuthorizer(authorize: OutboxAuthorizer | null): void {
    this.#authorize = authorize;
  }

  setDeadLetterObserver(observer: OutboxDeadLetterObserver | null): void {
    this.#onDeadLetter = observer;
  }

  registerDeliverer(kind: string, deliver: OutboxDeliverer): void {
    if (this.#deliverers.has(kind)) throw new Error(`Deliverer for "${kind}" already registered`);
    this.#deliverers.set(kind, deliver);
  }

  /** Enqueues a delivery; a matching pending dedupe_key coalesces instead of duplicating. */
  async enqueue(
    kind: string,
    payload: unknown,
    options: { dedupeKey?: string; maxAttempts?: number } = {}
  ): Promise<string> {
    const safePayload = sanitizeForEgress(payload ?? null).value;
    const safeDedupeKey = sanitizeForEgress(options.dedupeKey ?? null).value;
    if (safeDedupeKey) {
      const existing = await this.db
        .selectFrom("outbox")
        .select(["id"])
        .where("kind", "=", kind)
        .where("dedupe_key", "=", safeDedupeKey)
        .where("status", "=", "pending")
        .executeTakeFirst();
      if (existing) return existing.id;
    }
    const id = randomUUID();
    const now = nowIso();
    await this.db
      .insertInto("outbox")
      .values({
        id,
        kind,
        payload: JSON.stringify(safePayload),
        dedupe_key: safeDedupeKey,
        status: "pending",
        attempt: 0,
        max_attempts: options.maxAttempts ?? 8,
        next_attempt_at: now,
        last_error: null,
        created_at: now,
        delivered_at: null,
        claimed_at: null,
      })
      .execute();
    return id;
  }

  /**
   * Requeues deliveries stranded in "delivering" because the dispatching process died between claim
   * and outcome (the pickup query only sees "pending", so without this the row is stuck forever).
   * A claim older than the lease window is stale; a live claim (fresh `claimed_at`) is never stolen,
   * and both updates are guarded by status + cutoff so the recovery is idempotent across concurrent
   * outbox instances. The attempt consumed by the crashed claim is NOT refunded — a crash-looping
   * deliverer still converges to "dead" at max_attempts: a stale claim whose retry budget is already
   * spent dead-letters directly (its normal dead-letter path never ran — the process crashed).
   * Rows with a NULL `claimed_at` (claimed before migration 0060 added the column) count as stale.
   * Runs at the start of every dispatch tick.
   */
  async recoverStalled(): Promise<number> {
    const cutoff = new Date(Date.now() - (this.options.leaseMs ?? 60_000)).toISOString();
    const dead = await this.db.transaction().execute(async (trx) => {
      const rows = await trx
        .updateTable("outbox")
        .set({
          status: "dead",
          claimed_at: null,
          last_error: "Delivery claim expired mid-delivery with retry budget exhausted",
        })
        .where("status", "=", "delivering")
        .where((eb) => eb.or([eb("claimed_at", "is", null), eb("claimed_at", "<", cutoff)]))
        .where((eb) => eb("attempt", ">=", eb.ref("max_attempts")))
        .returning(["id", "kind"])
        .execute();
      for (const row of rows) await this.#onDeadLetter?.(trx, row);
      return rows.length;
    });
    const requeued = await this.db
      .updateTable("outbox")
      .set({
        status: "pending",
        claimed_at: null,
        last_error: "Recovered after expired delivery claim (dispatcher died mid-delivery)",
      })
      .where("status", "=", "delivering")
      .where((eb) => eb.or([eb("claimed_at", "is", null), eb("claimed_at", "<", cutoff)]))
      .where((eb) => eb("attempt", "<", eb.ref("max_attempts")))
      .executeTakeFirst();
    return dead + Number(requeued.numUpdatedRows ?? 0);
  }

  /**
   * A11: while the mode withholds deliveries, withheld rows wait out `deniedRetryMs` so they never
   * pin the batch head. Each dispatch re-authorizes only the OLDEST withheld row; once it is
   * granted (the mode opened) every withheld row becomes due again at once, so the creation-order
   * dispatch below sends them before anything enqueued later. (After a process restart the set is
   * empty and withheld rows simply become due when their short retry window passes.)
   */
  async #reopenWithheld(): Promise<void> {
    if (!this.#authorize || this.#withheld.size === 0) return;
    const ids = [...this.#withheld];
    const oldest = await this.db
      .selectFrom("outbox")
      .selectAll()
      .where("id", "in", ids.slice(0, 500))
      .where("status", "=", "pending")
      .orderBy("created_at", "asc")
      .limit(1)
      .executeTakeFirst();
    if (!oldest) {
      if (ids.length <= 500) this.#withheld.clear();
      else for (const id of ids.slice(0, 500)) this.#withheld.delete(id);
      return;
    }
    let granted = false;
    try {
      const payload = sanitizeForEgress(JSON.parse(oldest.payload)).value;
      granted = (await this.#authorize(oldest.kind, payload)).granted;
    } catch {
      granted = false;
    }
    if (!granted) return;
    const now = nowIso();
    for (let i = 0; i < ids.length; i += 500)
      await this.db
        .updateTable("outbox")
        .set({ next_attempt_at: now })
        .where("id", "in", ids.slice(i, i + 500))
        .where("status", "=", "pending")
        .execute();
    this.#withheld.clear();
  }

  async dispatchOnce(shouldContinue: () => boolean = () => true): Promise<number> {
    await this.recoverStalled();
    await this.#reopenWithheld();
    const now = nowIso();
    const due = await this.db
      .selectFrom("outbox")
      .selectAll()
      .where("status", "=", "pending")
      .where("next_attempt_at", "<=", now)
      // Creation order: withheld rows are not due while the mode denies, and are made due again
      // together when it opens, so they keep their place ahead of later rows.
      .orderBy("created_at", "asc")
      .limit(20)
      .execute();

    let delivered = 0;
    for (const item of due) {
      if (!shouldContinue()) break;
      // Rows created before the egress boundary may contain raw diagnostics. Never hand them to an
      // authorizer or external deliverer without applying the current sanitizer.
      let payload: unknown;
      try {
        payload = sanitizeForEgress(JSON.parse(item.payload)).value;
      } catch {
        // A corrupt legacy row is not deliverable and must not starve every valid row behind it in
        // the same bounded batch. Fail it closed without echoing the malformed payload, then keep
        // dispatching the rest of the batch.
        await this.db.transaction().execute(async (trx) => {
          const rows = await trx
            .updateTable("outbox")
            .set({
              status: "dead",
              attempt: item.max_attempts,
              last_error: "Invalid persisted Outbox payload (malformed JSON)",
            })
            .where("id", "=", item.id)
            .where("status", "=", "pending")
            .returning(["id", "kind"])
            .execute();
          for (const row of rows) await this.#onDeadLetter?.(trx, row);
        });
        continue;
      }
      // V4-C1b: re-authorize the EXTERNAL effect against the CURRENT runtime mode IMMEDIATELY before
      // dispatch. Denied (DENY_ALL/Paused/Maintenance/Drain) → leave the item PENDING (no claim, no
      // attempt consumed, no external call); it is retried when the mode allows. Fail-closed if the
      // authorizer itself errors.
      if (this.#authorize) {
        let decision: { granted: boolean } = { granted: false };
        try {
          decision = await this.#authorize(item.kind, payload);
        } catch {
          decision = { granted: false };
        }
        if (!decision.granted) {
          // A11: withheld, not failed — no attempt is consumed, but the row steps out of the head
          // of the queue until the next re-authorization instead of being re-authorized every poll.
          await this.db
            .updateTable("outbox")
            .set({
              next_attempt_at: new Date(
                Date.now() + (this.options.deniedRetryMs ?? 60_000)
              ).toISOString(),
            })
            .where("id", "=", item.id)
            .where("status", "=", "pending")
            .execute();
          this.#withheld.add(item.id);
          continue;
        }
      }

      if (!shouldContinue()) break;
      const claimedAt = nowIso();
      const claim = await this.db
        .updateTable("outbox")
        .set({ status: "delivering", attempt: item.attempt + 1, claimed_at: claimedAt })
        .where("id", "=", item.id)
        .where("status", "=", "pending")
        .executeTakeFirst();
      if (Number(claim.numUpdatedRows) !== 1) continue;

      const deliver = this.#deliverers.get(item.kind);
      try {
        if (!deliver) throw new Error(`No deliverer registered for kind "${item.kind}"`);
        const outcome = await deliver(item.kind, payload);
        const notSent = outcome && typeof outcome === "object" ? outcome.notSent : null;
        const settled = await this.db
          .updateTable("outbox")
          .set(
            notSent
              ? {
                  status: "delivered",
                  delivered_at: null,
                  claimed_at: null,
                  last_error: `not sent: ${notSent}`.slice(0, 500),
                }
              : { status: "delivered", delivered_at: nowIso(), claimed_at: null }
          )
          .where("id", "=", item.id)
          .where("status", "=", "delivering")
          .where("attempt", "=", item.attempt + 1)
          .where("claimed_at", "=", claimedAt)
          .executeTakeFirst();
        if (Number(settled.numUpdatedRows) === 1) delivered++;
      } catch (err) {
        const attempt = item.attempt + 1;
        const failedForGood = attempt >= item.max_attempts;
        const backoff = Math.min(
          this.options.maxBackoffMs ?? 3_600_000,
          (this.options.backoffBaseMs ?? 30_000) * 2 ** Math.min(attempt - 1, 20)
        );
        await this.db.transaction().execute(async (trx) => {
          const changed = await trx
            .updateTable("outbox")
            .set({
              status: failedForGood ? "dead" : "pending",
              claimed_at: null,
              next_attempt_at: new Date(Date.now() + backoff).toISOString(),
              last_error: sanitizeForEgress(err instanceof Error ? err.message : String(err)).value,
            })
            .where("id", "=", item.id)
            .where("status", "=", "delivering")
            .where("attempt", "=", attempt)
            .where("claimed_at", "=", claimedAt)
            .executeTakeFirst();
          if (failedForGood && Number(changed.numUpdatedRows) === 1)
            await this.#onDeadLetter?.(trx, { id: item.id, kind: item.kind });
        });
      }
    }
    return delivered;
  }

  async start(): Promise<void> {
    if (!this.#stopped) return;
    this.#stopped = false;
    const generation = ++this.#generation;
    const active = () => !this.#stopped && this.#generation === generation;
    // SN098 defence in depth: delivery is system work, even when start() is reached from a
    // signed-in request, so every dispatch tick runs without an actor.
    const loop = async (): Promise<void> => {
      if (!active()) return;
      this.#activeTick = runAsActor(null, () => this.dispatchOnce(active)).catch(() => undefined);
      await this.#activeTick;
      if (active())
        this.#timer = setTimeout(() => void runAsActor(null, loop), this.options.pollMs ?? 2_000);
    };
    await runAsActor(null, loop);
  }

  /** Drain the already-started database work before callers close its connection pool. */
  async stop(): Promise<void> {
    this.#stopped = true;
    this.#generation++;
    if (this.#timer) clearTimeout(this.#timer);
    await this.#activeTick;
  }

  /**
   * Delivery history, newest first: status, attempts and the sanitized last error, plus a short
   * sanitized summary of what was delivered. Payloads themselves never leave this boundary.
   */
  async list(
    options: { status?: OutboxTable["status"]; kind?: string; limit?: number } = {}
  ): Promise<OutboxDeliverySummary[]> {
    let query = this.db
      .selectFrom("outbox")
      .select([
        "id",
        "kind",
        "payload",
        "status",
        "attempt",
        "max_attempts",
        "next_attempt_at",
        "last_error",
        "created_at",
        "delivered_at",
      ])
      .orderBy("created_at", "desc")
      .orderBy("id", "desc")
      .limit(Math.max(1, Math.min(200, options.limit ?? 100)));
    if (options.status) query = query.where("status", "=", options.status);
    if (options.kind) query = query.where("kind", "=", options.kind);
    return (await query.execute()).map((row) => ({
      id: row.id,
      kind: row.kind,
      status: row.status,
      attempt: Number(row.attempt),
      maxAttempts: Number(row.max_attempts),
      nextAttemptAt: row.next_attempt_at,
      lastError: sanitizeForEgress(row.last_error).value as string | null,
      createdAt: row.created_at,
      deliveredAt: row.delivered_at,
      summary: deliverySummary(row.payload),
    }));
  }

  /**
   * Retry a dead-lettered delivery with a fresh attempt budget. Only `dead` rows move; delivery
   * is still re-authorized against the runtime mode when it is dispatched. A dead row whose
   * dedupe key already has a newer live or delivered row (for example a later occurrence of the
   * same incident) is superseded: retrying it would notify twice.
   */
  async retryDead(id: string, db: Db = this.db): Promise<"retried" | "not_dead" | "superseded"> {
    const row = await db
      .selectFrom("outbox")
      .select(["kind", "dedupe_key", "created_at", "status"])
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row || row.status !== "dead") return "not_dead";
    // Atomic: the row moves only while it is still dead AND no other delivery with its dedupe key
    // (of any status, including a later dead letter) is as new or newer.
    const result = await db
      .updateTable("outbox")
      .set({ status: "pending", attempt: 0, next_attempt_at: nowIso(), claimed_at: null })
      .where("id", "=", id)
      .where("status", "=", "dead")
      .$if(row.dedupe_key !== null, (query) =>
        query.where((eb) =>
          eb.not(
            eb.exists(
              eb
                .selectFrom("outbox as newer")
                .select("newer.id")
                .where("newer.kind", "=", row.kind)
                .where("newer.dedupe_key", "=", row.dedupe_key!)
                .where("newer.created_at", ">=", row.created_at)
                .where("newer.id", "!=", id)
            )
          )
        )
      )
      .executeTakeFirst();
    if (Number(result.numUpdatedRows ?? 0) === 1) return "retried";
    return (await db.selectFrom("outbox").select("status").where("id", "=", id).executeTakeFirst())
      ?.status === "dead"
      ? "superseded"
      : "not_dead";
  }

  /** Resend a delivered or dead-lettered item as a new delivery (the history row stays as it was). */
  async resend(id: string, db: Db = this.db): Promise<string | null> {
    const row = await db
      .selectFrom("outbox")
      .select(["kind", "payload", "max_attempts", "status"])
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row || (row.status !== "delivered" && row.status !== "dead")) return null;
    const newId = randomUUID();
    const now = nowIso();
    await db
      .insertInto("outbox")
      .values({
        id: newId,
        kind: row.kind,
        payload: row.payload,
        dedupe_key: null,
        status: "pending",
        attempt: 0,
        max_attempts: Number(row.max_attempts),
        next_attempt_at: now,
        last_error: null,
        created_at: now,
        delivered_at: null,
        claimed_at: null,
      })
      .execute();
    return newId;
  }

  async get(id: string): Promise<OutboxTable | undefined> {
    const row = await this.db
      .selectFrom("outbox")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
    if (!row) return undefined;
    let safePayload: unknown;
    try {
      safePayload = sanitizeForEgress(JSON.parse(row.payload)).value;
    } catch {
      // Readback is an egress boundary too. Preserve evidence that the row is malformed, but never
      // expose the raw value (which can contain a credential and is not trusted JSON).
      safePayload = { error: "Invalid persisted Outbox payload (malformed JSON)" };
    }
    return {
      ...row,
      payload: JSON.stringify(safePayload),
      last_error: sanitizeForEgress(row.last_error).value,
    };
  }
}

export interface OutboxDeliverySummary {
  id: string;
  kind: string;
  status: OutboxTable["status"];
  attempt: number;
  maxAttempts: number;
  nextAttemptAt: string;
  lastError: string | null;
  createdAt: string;
  deliveredAt: string | null;
  /** short sanitized description (title/event/target name), never the payload */
  summary: string | null;
}

/** A bounded, sanitized one-line description of a delivery payload. */
function deliverySummary(raw: string): string | null {
  try {
    const value = sanitizeForEgress(JSON.parse(raw)).value as Record<string, unknown> | null;
    if (!value || typeof value !== "object") return null;
    const nested = (key: string) =>
      value[key] && typeof value[key] === "object" ? (value[key] as Record<string, unknown>) : null;
    const pick = (source: Record<string, unknown> | null, keys: string[]) => {
      for (const key of keys)
        if (source && typeof source[key] === "string") return source[key] as string;
      return null;
    };
    const title =
      pick(value, ["title", "eventClass", "event", "name"]) ??
      pick(nested("message"), ["title"]) ??
      pick(nested("event"), ["title", "eventClass"]);
    return title ? title.slice(0, 160) : null;
  } catch {
    return null;
  }
}
