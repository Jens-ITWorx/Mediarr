import { createHash } from "node:crypto";
import {
  nowIso,
  sql,
  type Db,
  type AcquisitionDelayRow,
  type AcquisitionDelaysTable,
} from "@mediarr/database";
import type { DecisionPolicy } from "@mediarr/release-engine";
import {
  assertBookIsbnIntentScope,
  BookIsbnIntentAdmissionError,
  isBookResource,
  withBookIsbnIntentAdmission,
  type BookIsbnIntentWitness,
} from "./book-isbn-intent-admission.js";
import {
  assertAudiobookIntentScope,
  AudiobookIntentAdmissionError,
  withAudiobookIntentAdmission,
  type AudiobookIntentWitness,
} from "./audiobook-intent-admission.js";
import {
  audiobookDelayBindingDigest,
  createAudiobookDelayBinding,
  serializeAudiobookDelayBinding,
  type AudiobookDelayBinding,
} from "./audiobook-delay-binding.js";

export interface DelayTarget {
  resourceRef: string;
  bookTargetId?: string | null;
  representationSlotId?: string | null;
  representationSlotKey?: string | null;
  representationTag?: string | null;
}

export type DelayOutcome =
  | { state: "completed" | "cancelled"; reason: string }
  | {
      state: "pending";
      reason: string;
      nextAt?: string;
      /**
       * A18 — the intent was not attempted because acquisition authority is currently suppressed
       * (Observe/deny-all, a tombstone, a lost lease). Not a failed search: it keeps its retry
       * budget and is re-checked after `SUPPRESSED_RECHECK_MS` unless `nextAt` says otherwise.
       */
      suppressed?: boolean;
    };

/** A18 — how long a suppressed intent waits before its authority is re-checked. */
export const SUPPRESSED_RECHECK_MS = 15 * 60_000;

type AcquisitionDelayInsert = Omit<AcquisitionDelaysTable, "audiobook_binding"> & {
  audiobook_binding: string | null;
};

/** Bounded target re-search, independent of RSS retention or Hunt cooldown. */
export class AcquisitionDelays {
  constructor(private readonly db: Db) {}

  async defer(
    target: DelayTarget,
    policy: DecisionPolicy,
    nextAt: string,
    correlationId: string,
    reason = "delay window active",
    bookIntent?: BookIsbnIntentWitness,
    audioWitness?: AudiobookIntentWitness
  ): Promise<string> {
    if (isBookResource(target.resourceRef)) {
      assertBookIsbnIntentScope(this.db, bookIntent, target.resourceRef, target.representationTag);
      if (
        (target.bookTargetId ?? null) !== bookIntent.intent.targetId ||
        (target.representationSlotKey != null && target.representationSlotKey !== bookIntent.format)
      )
        throw new BookIsbnIntentAdmissionError();
      return withBookIsbnIntentAdmission(this.db, bookIntent, (trx) =>
        this.#defer(trx, target, policy, nextAt, correlationId, reason)
      );
    }
    if (target.resourceRef.startsWith("audiobook-edition:")) {
      try {
        assertAudiobookIntentScope(this.db, audioWitness, target.resourceRef);
        if (
          audioWitness.payload.manual ||
          target.bookTargetId != null ||
          target.representationSlotId != null ||
          target.representationSlotKey != null ||
          target.representationTag != null ||
          createHash("sha256").update(JSON.stringify(policy)).digest("hex") !==
            audioWitness.payload.policySha256
        )
          throw new AudiobookIntentAdmissionError();
      } catch (error) {
        if (error instanceof AudiobookIntentAdmissionError) throw error;
        throw new AudiobookIntentAdmissionError();
      }
      const binding = createAudiobookDelayBinding(audioWitness.payload);
      return withAudiobookIntentAdmission(this.db, audioWitness, (trx) =>
        this.#defer(trx, target, policy, nextAt, correlationId, reason, binding)
      );
    }
    if (audioWitness) throw new AudiobookIntentAdmissionError();
    return this.#defer(this.db, target, policy, nextAt, correlationId, reason);
  }

  async #defer(
    db: Db,
    target: DelayTarget,
    policy: DecisionPolicy,
    nextAt: string,
    correlationId: string,
    reason: string,
    audioBinding?: AudiobookDelayBinding
  ): Promise<string> {
    const id = createHash("sha256")
      .update(
        JSON.stringify([
          target.resourceRef,
          target.representationSlotId ??
            target.representationSlotKey ??
            target.representationTag ??
            "",
          ...(target.bookTargetId != null ? [target.bookTargetId] : []),
          ...(audioBinding ? [audiobookDelayBindingDigest(audioBinding)] : []),
        ])
      )
      .digest("hex");
    const now = nowIso();
    const row: AcquisitionDelayInsert = {
      id,
      resource_ref: target.resourceRef,
      book_target_id: target.bookTargetId ?? null,
      audiobook_binding: audioBinding ? serializeAudiobookDelayBinding(audioBinding) : null,
      slot_id: target.representationSlotId ?? null,
      slot_key: target.representationSlotKey ?? null,
      representation_tag: target.representationTag ?? null,
      profile_id: policy.profileId,
      policy_fingerprint: createHash("sha256").update(JSON.stringify(policy)).digest("hex"),
      state: "pending",
      next_at: nextAt,
      lease_until: null,
      generation: 0,
      attempts: 0,
      reason,
      correlation_id: correlationId,
      created_at: now,
      updated_at: now,
      // ST041: a reopened intent (genuinely new trigger) starts with its hold intact again
      hold_ended_at: null,
      hold_ended_by: null,
    };
    await db
      .insertInto("acquisition_delays")
      .values(row)
      .onConflict((oc) => oc.column("id").doNothing())
      .execute();
    // Do not steal a running generation, extend an earlier pending deadline, or reset its retry budget.
    await db
      .updateTable("acquisition_delays")
      .set({ next_at: nextAt, updated_at: now })
      .where("id", "=", id)
      .where("state", "=", "pending")
      .where("next_at", ">", nextAt)
      .execute();
    // A genuinely new trigger may reopen completed/cancelled work; exhausted intent needs operator review.
    const { generation: _generation, ...reopened } = row;
    void _generation;
    await db
      .updateTable("acquisition_delays")
      .set(reopened)
      .where("id", "=", id)
      .where("state", "in", ["completed", "cancelled"])
      .execute();
    return id;
  }

  /** Fresh sweeps recover expired claims; CAS fences stale workers before external dispatch. */
  async sweep(
    run: (
      row: AcquisitionDelayRow,
      stillOwned: (transaction?: Db) => Promise<boolean>
    ) => Promise<DelayOutcome>,
    limit = 5,
    /** The owning job's abort signal (A9): no further intent is claimed once it fires. */
    signal?: AbortSignal
  ): Promise<{ processed: number }> {
    const now = nowIso();
    const rows = await this.db
      .selectFrom("acquisition_delays")
      .selectAll()
      .where((eb) =>
        eb.or([
          eb.and([eb("state", "=", "pending"), eb("next_at", "<=", now)]),
          eb.and([eb("state", "=", "running"), eb("lease_until", "<=", now)]),
        ])
      )
      .orderBy("next_at")
      .limit(Math.max(1, Math.min(limit, 20)))
      .execute();
    let processed = 0;
    for (const row of rows) {
      if (signal?.aborted) break;
      const generation = row.generation + 1;
      const leaseUntil = new Date(Date.now() + 15 * 60_000).toISOString();
      const claim = await this.db
        .updateTable("acquisition_delays")
        .set({ state: "running", generation, lease_until: leaseUntil, updated_at: nowIso() })
        .where("id", "=", row.id)
        .where("generation", "=", row.generation)
        .where("state", "=", row.state)
        .executeTakeFirst();
      if (Number(claim.numUpdatedRows) !== 1) continue;
      const stillOwned = async (transaction?: Db): Promise<boolean> => {
        const db = transaction ?? this.db;
        if (transaction?.isTransaction) {
          try {
            const fenced = await transaction
              .updateTable("acquisition_delays")
              .set({ generation: sql.ref("generation") })
              .where("id", "=", row.id)
              .where("generation", "=", generation)
              .where("state", "=", "running")
              .where("lease_until", ">", nowIso())
              .executeTakeFirst();
            return Number(fenced.numUpdatedRows) === 1;
          } catch (error) {
            if (
              error &&
              typeof error === "object" &&
              "code" in error &&
              ["SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT", "40001", "40P01", "55P03"].includes(
                String(error.code)
              )
            )
              return false;
            throw error;
          }
        }
        return Boolean(
          await db
            .selectFrom("acquisition_delays")
            .select("id")
            .where("id", "=", row.id)
            .where("generation", "=", generation)
            .where("state", "=", "running")
            .where("lease_until", ">", nowIso())
            .executeTakeFirst()
        );
      };
      let outcome: DelayOutcome;
      try {
        outcome = await run({ ...row, generation }, stillOwned);
      } catch {
        // Do not store arbitrary provider exception text: it may contain an authenticated URL.
        // An interrupted (cancelled/timed-out) sweep is not this intent's failure: it keeps its
        // retry budget and resumes on the next sweep.
        outcome = signal?.aborted
          ? {
              state: "pending",
              reason: "sweep interrupted; resumes on the next sweep",
              nextAt: new Date(Date.now() + 60_000).toISOString(),
            }
          : { state: "pending", reason: "fresh search failed; bounded retry scheduled" };
      }
      // Waiting for a known policy deadline is successful scheduling, not a failed retry.
      // Repeated active-profile edits must not exhaust an otherwise valid delayed release.
      // A18 — neither does suppression (Observe, tombstones): nothing was searched.
      const suppressed = outcome.state === "pending" && outcome.suppressed === true;
      const attempts =
        row.attempts + (outcome.state === "pending" && !outcome.nextAt && !suppressed ? 1 : 0);
      const next =
        outcome.state === "pending"
          ? (outcome.nextAt ??
            (suppressed ? new Date(Date.now() + SUPPRESSED_RECHECK_MS).toISOString() : undefined))
          : undefined;
      const nextAt = new Date(
        Math.max(
          Date.now() + 60_000,
          next
            ? new Date(next).getTime()
            : Date.now() + Math.min(6 * 3600_000, 60_000 * 2 ** Math.min(attempts, 8))
        )
      ).toISOString();
      const exhausted = outcome.state === "pending" && !suppressed && attempts >= 12;
      await this.db
        .updateTable("acquisition_delays")
        .set({
          state: exhausted ? "exhausted" : outcome.state,
          attempts,
          reason: exhausted ? `retry budget exhausted: ${outcome.reason}` : outcome.reason,
          next_at: nextAt,
          lease_until: null,
          updated_at: nowIso(),
        })
        .where("id", "=", row.id)
        .where("generation", "=", generation)
        .where("state", "=", "running")
        .execute();
      processed++;
    }
    return { processed };
  }
}
