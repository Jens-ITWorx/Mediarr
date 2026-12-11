import { BookMonitoringService } from "@mediarr/books";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, type Db, type AcquisitionDelayRow } from "@mediarr/database";
import {
  AcquisitionDelays,
  matchesAudiobookDelayBinding,
  parseAudiobookDelayBinding,
  type AcquisitionOrchestrator,
  type DelayOutcome,
  type AudiobookDelayBinding,
} from "@mediarr/acquisition";
import {
  RepresentationProfileRepository,
  readEpisodeSlotMonitoring,
  readEpisodeSlotSeasonGates,
  seriesSlotFallback,
  readSeriesSlotSeasons,
} from "@mediarr/domain";
import type { DecisionPolicy } from "@mediarr/release-engine";
import { loadPolicyById, loadDefaultPolicy } from "./policy.js";

/** Re-resolve authority, monitoring, and stable slot identity rather than replaying a stale release. */
async function currentTarget(
  db: Db,
  row: AcquisitionDelayRow
): Promise<{
  profileId: string | null;
  tag: string | null;
  bookTargetId?: string;
  bookSnapshot?: string;
} | null> {
  const [kind, id, season] = row.resource_ref.split(":");
  if (!id) return null;
  let assignment: string | null = null;
  let video = false;
  let seriesOwner: string | null = null;
  if (kind === "movie") {
    const item = await db
      .selectFrom("movies")
      .selectAll()
      .where("identity_id", "=", id)
      .where("monitored", "=", 1)
      .executeTakeFirst();
    if (!item) return null;
    assignment = item.representation_profile_id;
    video = true;
    if (row.slot_id) {
      const rep = await db
        .selectFrom("movie_representations")
        .innerJoin("movie_editions", "movie_editions.id", "movie_representations.edition_id")
        .select(["movie_representations.slot_key", "movie_representations.monitored"])
        .where("movie_representations.id", "=", row.slot_id)
        .where("movie_editions.movie_identity_id", "=", id)
        .executeTakeFirst();
      if (!rep || rep.monitored !== 1 || rep.slot_key !== row.slot_key) return null;
    }
  } else if (kind === "episode" || kind === "season") {
    const episode =
      kind === "episode"
        ? await db
            .selectFrom("episodes")
            .selectAll()
            .where("identity_id", "=", id)
            .where("monitored", "=", 1)
            .executeTakeFirst()
        : null;
    if (kind === "episode" && !episode) return null;
    const series = await db
      .selectFrom("series")
      .selectAll()
      .where("identity_id", "=", episode?.series_identity_id ?? id)
      .where("monitored", "=", 1)
      .executeTakeFirst();
    if (!series) return null;
    seriesOwner = series.identity_id;
    const globalSeason = await db
      .selectFrom("seasons")
      .select("monitored")
      .where("series_identity_id", "=", series.identity_id)
      .where("season_number", "=", episode?.season_number ?? Number(season))
      .executeTakeFirst();
    if (globalSeason?.monitored === 0) return null;
    if (kind === "season") {
      const monitored = await db
        .selectFrom("episodes")
        .select("identity_id")
        .where("series_identity_id", "=", id)
        .where("season_number", "=", Number(season))
        .where("monitored", "=", 1)
        .executeTakeFirst();
      if (!monitored) return null;
    }
    assignment = series.representation_profile_id;
    video = true;
    if (row.slot_id) {
      const rep = await db
        .selectFrom("episode_representations")
        .selectAll()
        .where("id", "=", row.slot_id)
        .where("episode_identity_id", "=", id)
        .executeTakeFirst();
      if (!rep || rep.monitored !== 1 || rep.slot_key !== row.slot_key) return null;
    }
  } else if (kind === "book-work" || kind === "book-edition") {
    if (!row.representation_tag) return null;
    const monitoring = new BookMonitoringService(db);
    const id = await monitoring.wantedTargetId(
      row.resource_ref,
      row.representation_tag,
      row.book_target_id
    );
    const intent = id
      ? await monitoring.acquisitionIntent(row.resource_ref, row.representation_tag, id)
      : null;
    if (!intent) return null;
    return {
      profileId: intent.qualityProfileId,
      tag: row.representation_tag,
      bookTargetId: id!,
      bookSnapshot: intent.snapshot,
    };
  } else if (kind === "comic-issue" || kind === "comic-volume") {
    const issue =
      kind === "comic-issue"
        ? await db
            .selectFrom("comic_issues")
            .selectAll()
            .where("identity_id", "=", id)
            .where("monitored", "=", 1)
            .executeTakeFirst()
        : null;
    if (kind === "comic-issue" && !issue) return null;
    const series = await db
      .selectFrom("comic_series")
      .select("identity_id")
      .where("identity_id", "=", issue?.series_identity_id ?? id)
      .where("monitored", "=", 1)
      .executeTakeFirst();
    if (!series) return null;
  } else return null;
  if (video) {
    const profile = await new RepresentationProfileRepository(db).resolveForItem(
      kind === "movie" ? "movie" : "series",
      assignment
    );
    if (row.slot_id || row.slot_key) {
      const slot = profile?.slots.find((s) => s.key === row.slot_key);
      if (!slot) return null;
      if (seriesOwner) {
        const selection = (await readSeriesSlotSeasons(db, [seriesOwner]))
          .get(seriesOwner)
          ?.get(slot.key);
        const seasonNumber =
          kind === "season"
            ? Number(season)
            : (
                await db
                  .selectFrom("episodes")
                  .select("season_number")
                  .where("identity_id", "=", id)
                  .executeTakeFirst()
              )?.season_number;
        if (seasonNumber !== undefined && selection?.get(seasonNumber) === false) return null;
      }
      if (!row.slot_id) {
        // Legacy/season intents have only a canonical key. Respect every realized override;
        // absent realizations are eligible only when the current slot is required.
        if (kind === "movie") {
          const reps = await db
            .selectFrom("movie_representations")
            .innerJoin("movie_editions", "movie_editions.id", "movie_representations.edition_id")
            .select("movie_representations.monitored")
            .where("movie_editions.movie_identity_id", "=", id)
            .where("slot_key", "=", slot.key)
            .execute();
          if (reps.some((r) => r.monitored !== 1) || (!reps.length && !slot.required)) return null;
        } else {
          const episodeIds =
            kind === "episode"
              ? [id]
              : (
                  await db
                    .selectFrom("episodes")
                    .select("identity_id")
                    .where("series_identity_id", "=", id)
                    .where("season_number", "=", Number(season))
                    .where("monitored", "=", 1)
                    .execute()
                ).map((e) => e.identity_id);
          if (!episodeIds.length) return null;
          const reps = await db
            .selectFrom("episode_representations")
            .select(["episode_identity_id", "monitored"])
            .where("episode_identity_id", "in", episodeIds)
            .where("slot_key", "=", slot.key)
            .execute();
          const wishes = await readEpisodeSlotMonitoring(db, episodeIds);
          const gates = await readEpisodeSlotSeasonGates(db, episodeIds);
          if (
            reps.some((r) => r.monitored !== 1) ||
            episodeIds.some(
              (episodeId) =>
                !seriesSlotFallback(gates, episodeId, slot.key, true) ||
                (!reps.some((rep) => rep.episode_identity_id === episodeId) &&
                  !seriesSlotFallback(wishes, episodeId, slot.key, slot.required))
            )
          )
            return null;
        }
      }
      return { profileId: slot.qualityProfileId, tag: slot.clientTag ?? slot.key };
    }
    // Unslotted work must never silently fan out after a representation-profile change.
    if (profile && profile.slots.some((s) => s.key !== "default")) return null;
    return {
      profileId: profile?.slots.find((s) => s.key === "default")?.qualityProfileId ?? null,
      tag: row.representation_tag,
    };
  }
  return { profileId: null, tag: row.representation_tag };
}

const TOMBSTONED: DelayOutcome = {
  state: "cancelled",
  reason: "target is tombstoned (removed on purpose); delayed intent retired",
};

export async function resumeAcquisitionDelays(
  db: Db,
  orchestrator: Pick<AcquisitionOrchestrator, "acquire"> &
    Partial<Pick<AcquisitionOrchestrator, "captureAudiobookIntent" | "acquireAudiobook">>,
  authorize: (resourceRef: string, slot: string | null, transaction?: Db) => Promise<boolean>,
  /** The owning job's abort signal; the sweep and each fresh search observe it. */
  signal?: AbortSignal,
  /**
   * P3-6 — a tombstone is a deliberate, durable "do not re-acquire": the delayed intent is retired
   * (cancelled; a genuinely new trigger may reopen it) instead of being re-checked forever. Only
   * transient states (Observe/deny-all, authority) keep it pending as suppressed.
   */
  isTombstoned?: (resourceRef: string, slot: string | null) => Promise<boolean>
): Promise<{ processed: number }> {
  return new AcquisitionDelays(db).sweep(
    async (row, stillOwned): Promise<DelayOutcome> => {
      if (row.resource_ref.startsWith("audiobook-edition:")) {
        if (await isTombstoned?.(row.resource_ref, null)) return TOMBSTONED;
        return resumeAudiobookDelay(db, row, stillOwned, authorize, orchestrator, signal);
      }
      const target = await currentTarget(db, row);
      if (!target)
        return {
          state: "cancelled",
          reason: "target, monitoring, format, or representation changed",
        };
      if (await isTombstoned?.(row.resource_ref, target.tag)) return TOMBSTONED;
      if (!(await authorize(row.resource_ref, target.tag)))
        // A18 — Observe/deny-all or a tombstone: re-check later without consuming the retry budget.
        return { state: "pending", reason: "acquisition authority suppressed", suppressed: true };
      // A crash after dispatch but before settling this ledger must not select a DIFFERENT fresh
      // candidate on retry. Existing dispatch/recovery owns the slot from this point onward.
      let grabs = db
        .selectFrom("grabs")
        .select("id")
        .where("resource_ref", "=", row.resource_ref)
        .where((eb) =>
          eb.or([
            eb("status", "in", [
              "pending",
              "dispatching",
              "dispatch_unknown",
              "sent",
              "downloading",
              "completed",
            ]),
            eb.and([eb("status", "=", "imported"), eb("grabbed_at", ">=", row.created_at)]),
          ])
        );
      grabs = row.slot_id
        ? grabs.where("representation_slot_id", "=", row.slot_id)
        : row.slot_key
          ? grabs.where("representation_slot_key", "=", row.slot_key)
          : row.representation_tag !== null
            ? grabs.where("representation_slot", "=", row.representation_tag)
            : grabs.where("representation_slot", "is", null);
      if (await grabs.executeTakeFirst())
        return { state: "completed", reason: "existing acquisition owns this target" };
      if (
        target.profileId &&
        !(await db
          .selectFrom("quality_profiles")
          .select("id")
          .where("id", "=", target.profileId)
          .executeTakeFirst())
      ) {
        return { state: "cancelled", reason: "assigned quality profile no longer exists" };
      }
      // ST041: an operator ended this hold ("Grab now"): the same normal acquisition path runs, with
      // the delay window treated as elapsed for this intent only (recorded in the decision policy).
      const holdEnded = (policy: DecisionPolicy): DecisionPolicy =>
        row.hold_ended_at ? { ...policy, delayHoldEndedByOperator: true } : policy;
      const policy = holdEnded(
        target.profileId ? await loadPolicyById(db, target.profileId) : await loadDefaultPolicy(db)
      );
      const result = await orchestrator.acquire(row.resource_ref, policy, {
        trigger: "auto",
        correlationId: row.correlation_id,
        persistDelay: false,
        ...(signal ? { signal } : {}),
        bookTargetId: target.bookTargetId ?? row.book_target_id,
        representationTag: target.tag,
        representationSlotId: row.slot_id,
        representationSlotKey: row.slot_key,
        validateCurrentSetup:
          row.slot_key !== null && /^(movie|episode|season):/.test(row.resource_ref),
        beforeGrab: async () => {
          const current = await currentTarget(
            db,
            target.bookTargetId ? { ...row, book_target_id: target.bookTargetId } : row
          );
          const latestPolicy = holdEnded(
            target.profileId
              ? await loadPolicyById(db, target.profileId)
              : await loadDefaultPolicy(db)
          );
          return Boolean(
            current &&
            current.tag === target.tag &&
            current.profileId === target.profileId &&
            current.bookSnapshot === target.bookSnapshot &&
            JSON.stringify(latestPolicy) === JSON.stringify(policy) &&
            (await stillOwned()) &&
            (await authorize(row.resource_ref, target.tag))
          );
        },
      });
      if (result.grabbed) return { state: "completed", reason: "fresh candidate acquired" };
      // A18 — the pre-grab re-check refused (authority suppressed or target changed mid-search):
      // not a failed search; the next sweep re-resolves target and authority.
      if (result.refusal === "authorization")
        return { state: "pending", reason: "acquisition authority suppressed", suppressed: true };
      return {
        state: "pending",
        reason: result.pendingUntil
          ? "delay window remains active under current policy"
          : "fresh search found no dispatchable candidate",
        ...(result.pendingUntil ? { nextAt: result.pendingUntil } : {}),
      };
    },
    5,
    signal
  );
}

const AUDIO_BINDING_CHANGED = "Audio delayed target binding changed";

class DelayAuthorizationSuppressed extends AppError {
  constructor() {
    super(ErrorCode.FORBIDDEN, "Audio delay authorization is suppressed", 403);
  }
}
class DelayLeaseLost extends AppError {
  constructor() {
    super(ErrorCode.CONFLICT, "Audio delay lease is no longer owned", 409);
  }
}
class DelayAlreadyOwned extends AppError {
  constructor() {
    super(ErrorCode.CONFLICT, "Audio target is already owned", 409);
  }
}

async function hasOwningAudioGrab(
  db: Db,
  row: AcquisitionDelayRow,
  excludeCorrelationId?: string
): Promise<boolean> {
  let query = db
    .selectFrom("grabs")
    .select("id")
    .where("resource_ref", "=", row.resource_ref)
    .where((eb) =>
      eb.or([
        eb("status", "in", [
          "pending",
          "dispatching",
          "dispatch_unknown",
          "reconciliation_required",
          "sent",
          "downloading",
          "completed",
        ]),
        eb.and([eb("status", "=", "imported"), eb("grabbed_at", ">=", row.created_at)]),
      ])
    )
    .where("representation_slot_id", "is", null)
    .where("representation_slot_key", "is", null)
    .where("representation_slot", "is", null);
  if (excludeCorrelationId) query = query.where("correlation_id", "!=", excludeCorrelationId);
  return Boolean(await query.executeTakeFirst());
}

async function lockAudioDelayObserve(transaction: Db): Promise<void> {
  if (!transaction.isTransaction) throw new DelayAuthorizationSuppressed();
  if (!isPostgresDb(transaction)) return;
  try {
    const row = await transaction
      .selectFrom("app_settings")
      .select("key")
      .where("key", "=", "runtime.denyAllSideEffects")
      .forShare()
      .noWait()
      .executeTakeFirst();
    if (!row) throw new DelayAuthorizationSuppressed();
  } catch (error) {
    if (error instanceof DelayAuthorizationSuppressed) throw error;
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      ["55P03", "40P01", "40001"].includes(String(error.code))
    )
      throw new DelayAuthorizationSuppressed();
    throw error;
  }
}

async function resumeAudiobookDelay(
  db: Db,
  row: AcquisitionDelayRow,
  stillOwned: (transaction?: Db) => Promise<boolean>,
  authorize: (resourceRef: string, slot: string | null, transaction?: Db) => Promise<boolean>,
  orchestrator: Pick<AcquisitionOrchestrator, "acquire"> &
    Partial<Pick<AcquisitionOrchestrator, "captureAudiobookIntent" | "acquireAudiobook">>,
  signal?: AbortSignal
): Promise<DelayOutcome> {
  let binding: AudiobookDelayBinding;
  try {
    if (
      row.audiobook_binding === null ||
      row.book_target_id !== null ||
      row.slot_id !== null ||
      row.slot_key !== null ||
      row.representation_tag !== null
    )
      throw new Error(AUDIO_BINDING_CHANGED);
    binding = parseAudiobookDelayBinding(row.audiobook_binding);
  } catch {
    return { state: "cancelled", reason: AUDIO_BINDING_CHANGED };
  }
  if (!orchestrator.captureAudiobookIntent || !orchestrator.acquireAudiobook)
    return { state: "cancelled", reason: AUDIO_BINDING_CHANGED };

  const authorizeCurrent = async (transaction: Db): Promise<void> => {
    if (!(await stillOwned(transaction))) throw new DelayLeaseLost();
    await lockAudioDelayObserve(transaction);
    if (!(await authorize(row.resource_ref, null, transaction)))
      throw new DelayAuthorizationSuppressed();
    if (!(await stillOwned(transaction))) throw new DelayLeaseLost();
    if (await hasOwningAudioGrab(transaction, row, row.correlation_id))
      throw new DelayAlreadyOwned();
  };
  // A18 — a lost lease or suppressed authority is not a failed search: keep the retry budget.
  const pending = (reason: string): DelayOutcome => ({
    state: "pending",
    reason,
    suppressed: true,
  });
  const completed: DelayOutcome = {
    state: "completed",
    reason: "existing acquisition owns this target",
  };
  const denied = (error: unknown): DelayOutcome | null => {
    if (error instanceof DelayAlreadyOwned) return completed;
    if (error instanceof DelayLeaseLost) return pending("delay lease lost before dispatch");
    if (error instanceof DelayAuthorizationSuppressed)
      return pending("acquisition authority suppressed");
    return null;
  };

  if (await hasOwningAudioGrab(db, row)) return completed;

  try {
    const initial = await orchestrator.captureAudiobookIntent(
      row.resource_ref,
      false,
      authorizeCurrent
    );
    if (!initial || !matchesAudiobookDelayBinding(binding, initial.payload))
      return { state: "cancelled", reason: AUDIO_BINDING_CHANGED };
  } catch (error) {
    const outcome = denied(error);
    if (outcome) return outcome;
    throw error;
  }

  try {
    const result = await orchestrator.acquireAudiobook(row.resource_ref, {
      manual: false,
      trigger: "auto",
      correlationId: row.correlation_id,
      persistDelay: false,
      expectedDelayBinding: binding,
      authorize: authorizeCurrent,
      ...(signal ? { signal } : {}),
    });
    if (result.reason === AUDIO_BINDING_CHANGED)
      return { state: "cancelled", reason: AUDIO_BINDING_CHANGED };
    if (result.grabbed) return { state: "completed", reason: "fresh candidate acquired" };

    const latest = await orchestrator.captureAudiobookIntent(
      row.resource_ref,
      false,
      authorizeCurrent
    );
    if (!latest || !matchesAudiobookDelayBinding(binding, latest.payload))
      return { state: "cancelled", reason: AUDIO_BINDING_CHANGED };
    return {
      state: "pending",
      reason: result.pendingUntil
        ? "delay window remains active under current policy"
        : "fresh search found no dispatchable candidate",
      ...(result.pendingUntil ? { nextAt: result.pendingUntil } : {}),
    };
  } catch (error) {
    const outcome = denied(error);
    if (outcome) return outcome;
    throw error;
  }
}
