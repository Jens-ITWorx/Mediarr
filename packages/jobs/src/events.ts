import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { Db, EventsTable } from "@mediarr/database";
import { nowIso, sql } from "@mediarr/database";
import { sanitizeForEgress } from "@mediarr/networking";
import {
  registerPrivacyCorrelation,
  type PrivacyClassifier,
  type PrivacyRegistrationListener,
} from "./privacy.js";

export interface DomainEvent {
  id: string;
  type: string;
  occurredAt: string;
  correlationId: string | null;
  resourceRef: string | null;
  jobId: string | null;
  payload: unknown;
}

/**
 * Durable domain event log — the storage behind the Activity Trace. Append-only; every event is
 * also emitted live ("event") for SSE fan-out. Not event sourcing: aggregates remain the truth,
 * events are evidence.
 */
/** Awaited hook run inside `append` AFTER the event is persisted, BEFORE append resolves. The
 * notification fan-out registers here so delivery is durable (survives a crash after append)
 * and deterministic (a caller that awaits `append` knows fan-out completed). Must not throw. */
export type AppendHook = (event: DomainEvent) => Promise<void>;

export class EventLog {
  readonly live = new EventEmitter();
  #appendHook: AppendHook | null = null;
  #privacyClassifier: PrivacyClassifier | null = null;
  #privacyListener: PrivacyRegistrationListener | null = null;
  /** Process default for transaction-local logs (`new EventLog(trx)`), which never get a setter call. */
  static #defaultPrivacyClassifier: PrivacyClassifier | null = null;

  static setDefaultPrivacyClassifier(classifier: PrivacyClassifier | null): void {
    EventLog.#defaultPrivacyClassifier = classifier;
  }

  constructor(private readonly db: Db) {}

  /** Registers the awaited post-persist hook (e.g. notification fan-out). One hook; replaces any. */
  setAppendHook(hook: AppendHook | null): void {
    this.#appendHook = hook;
  }

  /**
   * Classifies appended events into a privacy scope (adult domain). A classified event registers
   * its correlation BEFORE the event row is written, so ref-less siblings are never briefly public.
   */
  setPrivacyClassifier(
    classifier: PrivacyClassifier | null,
    onRegistered: PrivacyRegistrationListener | null = null
  ): void {
    this.#privacyClassifier = classifier;
    this.#privacyListener = onRegistered;
  }

  async append(
    type: string,
    options: {
      correlationId?: string;
      resourceRef?: string;
      jobId?: string;
      payload?: unknown;
    } = {}
  ): Promise<DomainEvent> {
    const safeType = sanitizeForEgress(type).value;
    const correlationId = sanitizeForEgress(options.correlationId ?? null).value;
    const resourceRef = sanitizeForEgress(options.resourceRef ?? null).value;
    const jobId = sanitizeForEgress(options.jobId ?? null).value;
    const payload = sanitizeForEgress(options.payload ?? null).value;
    const event: DomainEvent = {
      id: randomUUID(),
      type: safeType,
      occurredAt: nowIso(),
      correlationId,
      resourceRef,
      jobId,
      payload,
    };
    const classify = this.#privacyClassifier ?? EventLog.#defaultPrivacyClassifier;
    const privacy = classify?.(event.resourceRef, event.type) ?? null;
    if (privacy && event.correlationId) {
      await registerPrivacyCorrelation(this.db, event.correlationId, privacy);
      this.#privacyListener?.(event.correlationId, privacy);
    }
    await this.db
      .insertInto("events")
      .values({
        id: event.id,
        type: event.type,
        occurred_at: event.occurredAt,
        correlation_id: event.correlationId,
        resource_ref: event.resourceRef,
        job_id: event.jobId,
        payload: JSON.stringify(event.payload),
      })
      .execute();
    await this.publishCommitted(event);
    return event;
  }

  /**
   * A16 — a transient, live-only event (SSE): sanitized like `append`, but never persisted and
   * never handed to the notification fan-out. For high-frequency observations (download progress)
   * whose history adds no evidence; listeners apply their own privacy filtering as for any event.
   */
  publishTransient(
    type: string,
    options: { correlationId?: string; resourceRef?: string; jobId?: string; payload?: unknown } = {}
  ): DomainEvent {
    const event: DomainEvent = {
      id: randomUUID(),
      type: sanitizeForEgress(type).value,
      occurredAt: nowIso(),
      correlationId: sanitizeForEgress(options.correlationId ?? null).value,
      resourceRef: sanitizeForEgress(options.resourceRef ?? null).value,
      jobId: sanitizeForEgress(options.jobId ?? null).value,
      payload: sanitizeForEgress(options.payload ?? null).value,
    };
    this.live.emit("event", event);
    return event;
  }

  /** Publish an event already committed by a transaction-local EventLog; never inserts it again. */
  async publishCommitted(event: DomainEvent): Promise<void> {
    // Persist-then-fan-out, awaited: notification delivery is enqueued before append resolves,
    // so it is never lost to a detached promise and is observable to callers/tests.
    if (this.#appendHook) {
      try {
        await this.#appendHook(event);
      } catch {
        // fan-out must never break event recording
      }
    }
    this.live.emit("event", event); // in-memory listeners (SSE) — best-effort, non-durable
  }

  async list(filter: {
    correlationId?: string;
    resourceRef?: string;
    type?: string;
    limit?: number;
    /** Omit adult-ref events and every event of a private correlation (adult domain). */
    hidePrivate?: boolean;
  }): Promise<DomainEvent[]> {
    let q = this.db.selectFrom("events").selectAll();
    if (filter.correlationId) {
      q = q.where("correlation_id", "=", sanitizeForEgress(filter.correlationId).value);
    }
    if (filter.resourceRef) {
      q = q.where("resource_ref", "=", sanitizeForEgress(filter.resourceRef).value);
    }
    if (filter.type) q = q.where("type", "=", sanitizeForEgress(filter.type).value);
    if (filter.hidePrivate) {
      q = q
        .where(sql<boolean>`(resource_ref is null or substr(resource_ref, 1, 6) <> 'adult-')`)
        .where(sql<boolean>`substr(type, 1, 6) <> 'adult.'`)
        .where(
          sql<boolean>`(correlation_id is null or not exists (select 1 from privacy_correlations pc where pc.correlation_id = events.correlation_id))`
        );
    }
    const rows = await q
      .orderBy("occurred_at", "desc")
      .limit(filter.limit ?? 100)
      .execute();
    return rows.map(toEvent);
  }
}

function toEvent(row: EventsTable): DomainEvent {
  return {
    id: row.id,
    type: sanitizeForEgress(row.type).value,
    occurredAt: row.occurred_at,
    correlationId: sanitizeForEgress(row.correlation_id).value,
    resourceRef: sanitizeForEgress(row.resource_ref).value,
    jobId: sanitizeForEgress(row.job_id).value,
    // Re-sanitize on read as well: old rows predate the structural boundary and must not become a
    // historical bypass through Activity/SSE/support output.
    payload: sanitizeForEgress(JSON.parse(row.payload)).value,
  };
}
