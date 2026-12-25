import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash, randomUUID } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import type { Db, IndexersTable } from "@mediarr/database";
import {
  indexersForDomain,
  type ReleaseGroup,
  type SearchEvent,
  type SearchIntent,
} from "@mediarr/indexers";
import { DecisionEngine, type Decision, type DecisionPolicy } from "@mediarr/release-engine";
import { excludeBlocklisted, withDecisionSlot, captureVideoUpgradeAdmission, matchingVideoUpgradeAdmission, type ScopedFilmPilotDispatch, type VideoUpgradeAdmission, type UpgradeBudgetDecision } from "@mediarr/acquisition";
import { AcquisitionExclusionRepository } from "@mediarr/domain";
import type { Runtime } from "./runtime.js";
import { loadPolicyById } from "./policy.js";
import { videoComparisonReviewSchema, type VideoComparisonReview } from "@mediarr/contracts";
import { readVideoComparisonBinding } from "./videoComparisonBinding.js";
import { assertVideoComparisonReview } from "./videoComparisonReview.js";
import type { VideoComparisonScope } from "./videoComparison.js";
import { isPostgresDb, sql } from "@mediarr/database";
import { withoutAdultGroups, withoutAdultReleases } from "./adultReleases.js";
import { audiobookSearchDigest } from "./audiobookSearchTarget.js";
import { captureAudiobookAcquisitionTarget } from "./audiobookAcquisitionTarget.js";

const audioReviewedGroupsDigest = (keys: string[]) => audiobookSearchDigest([...keys].sort());

function rethrowRepresentationError(error: unknown): never {
  if (error instanceof Error && error.name === "RepresentationSlotUnresolvedError")
    throw new AppError(ErrorCode.VALIDATION_FAILED, error.message, 400);
  throw error;
}

export interface InteractiveSearchResult {
  attemptId: string;
  fromCache: boolean;
  decision: Decision;
  reviewId?: string;
  /** VI002: the profile format-score thresholds the decision was made against. */
  scoreThreshold?: { minFormatScore: number; cutoffFormatScore: number | null };
}

export interface InteractiveSearchBlocked {
  attemptId: null;
  fromCache: false;
  decision: null;
  excluded: {
    id: string;
    kind: "exclusion" | "tombstone";
    scope: string;
    title: string;
    reason: string;
    detail: string | null;
    representationSlot: string | null;
  };
}

export type AcquireCandidateResult =
  | { status: "grabbed"; attemptId: string; snapshotId: string; groupKey: string; grabId: string }
  | {
      status: "failed";
      attemptId: string;
      snapshotId: string;
      groupKey: string;
      reason: "dispatch_failed";
    }
  | {
      status: "rejected";
      attemptId: string;
      snapshotId: string;
      groupKey: string;
      pending: boolean;
      reasons: string[];
    }
  | { status: "stale"; groupKey: string; expectedAttemptId: string; actualAttemptId: string }
  | {
      status: "blocked";
      attemptId: null;
      groupKey: string;
      reason: string;
      blockId: string;
      scope: string;
    }
  | {
      status: "not_found";
      attemptId: string | null;
      groupKey: string;
      reason: "target_missing" | "group_missing" | "group_blocklisted" | "evaluation_missing";
    };

/**
 * Resource-bound manual search facade. It reuses the one SearchPlanner, DecisionEngine and
 * AcquisitionOrchestrator; browser input can select only a server-issued group key.
 */
/** D16: the interactive search was abandoned by its client; nothing was evaluated or persisted. */
export class InteractiveSearchAbortedError extends Error {
  constructor() {
    super("interactive search aborted by the client");
    this.name = "InteractiveSearchAbortedError";
  }
}

export class InteractiveSearchService {
  readonly #decisions: DecisionEngine;
  readonly #acquisitionBlocks: AcquisitionExclusionRepository;

  constructor(
    private readonly db: Db,
    private readonly runtime: Runtime
  ) {
    this.#decisions = new DecisionEngine(db);
    this.#acquisitionBlocks = new AcquisitionExclusionRepository(db);
  }

  async #bookContext(resourceRef: string, format: string | null | undefined) {
    if (!/^(book-work|book-edition):/.test(resourceRef)) return null;
    const witness = format
      ? await this.runtime.orchestrator.captureBookIntent(resourceRef, format)
      : null;
    const intent = witness?.intent;
    if (!intent)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.book_format_intent_is_unavailable_6f5de8fde7"),
        409
      );
    const policy = await loadPolicyById(this.db, intent.qualityProfileId);
    return {
      policy,
      witness,
      fingerprint: createHash("sha256").update(JSON.stringify({ intent, policy })).digest("hex"),
    };
  }

  async #assertBookCurrent(
    resourceRef: string,
    format: string | null | undefined,
    expected: string
  ) {
    if ((await this.#bookContext(resourceRef, format))?.fingerprint !== expected)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.book_target_or_acquisition_policy_91d54e7ce5"),
        409
      );
  }

  /** ST045: only indexers that are on for the searched domain. */
  async #indexers(domain: SearchIntent["domain"]): Promise<IndexersTable[]> {
    return indexersForDomain(this.db, domain);
  }

  async #excludeBlocklisted(groups: ReleaseGroup[], resourceRef: string): Promise<ReleaseGroup[]> {
    return excludeBlocklisted(this.db, groups, resourceRef);
  }

  async search(
    resourceRef: string,
    policy: DecisionPolicy | null,
    options: {
      fresh: boolean;
      correlationId: string;
      representationTag?: string | null;
      representationSlotKey?: string | null;
      onEvent?: (event: SearchEvent) => void;
      authorizeAudiobook?: (db: Db) => Promise<void>;
      /** Outside the adult scope: withhold every release in categories 6000–6999. */
      hideAdultReleases?: boolean;
      /** D16: the client went away — stop indexer fan-out and record no decision. */
      signal?: AbortSignal;
      retainForReview?: boolean;
    }
  ): Promise<InteractiveSearchResult | InteractiveSearchBlocked | null> {
    const audioRequested = resourceRef.startsWith("audiobook-edition:");
    if (
      audioRequested &&
      (!options.authorizeAudiobook || options.representationTag || options.representationSlotKey)
    )
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.audiobook_search_requires_a_current_d40823fb58"),
        400
      );
    const audio = audioRequested
      ? await captureAudiobookAcquisitionTarget(
          this.db,
          resourceRef,
          this.runtime.audiobookImports.libraryRoot,
          options.authorizeAudiobook!
        )
      : null;
    if (audio) policy = audio.policy;
    if (!policy) throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.search_policy_is_unavailable_c746aa9ae1"), 409);
    const book = await this.#bookContext(
      resourceRef,
      options.representationTag ?? options.representationSlotKey
    );
    if (book) policy = book.policy;
    const context = audio
      ? { policy: audio.policy, representationSlotKey: null, representationTag: null }
      : await this.runtime.orchestrator
          .resolveCurrentDecisionContext(resourceRef, policy, options)
          .catch(rethrowRepresentationError);
    const videoComparisonWitness = /^(movie|episode):/.test(resourceRef) ? await readVideoComparisonBinding(this.db,this.runtime.libraryRoots,resourceRef,options,{ ...context, binding: "binding" in context ? context.binding : null }).catch(() => null) : null;
    policy = context.policy;
    const representationSlot = context.representationSlotKey ?? context.representationTag;
    const blocked = await this.#acquisitionBlocks.find({
      resourceRef,
      representationSlot,
    });
    if (blocked) {
      await this.runtime.events.append("search.interactive_blocked", {
        correlationId: options.correlationId,
        resourceRef,
        payload: {
          blockType: blocked.kind,
          blockId: blocked.id,
          scope: blocked.scopeType,
          reason: blocked.reason,
          representationSlot: representationSlot ?? blocked.representationSlot,
        },
      });
      return {
        attemptId: null,
        fromCache: false,
        decision: null,
        excluded: {
          id: blocked.id,
          kind: blocked.kind,
          scope: blocked.scopeType,
          title: blocked.title,
          reason: blocked.reason,
          detail: blocked.detail,
          representationSlot: blocked.representationSlot,
        },
      };
    }
    const resolved =
      audio ??
      withDecisionSlot(
        await this.runtime.orchestrator.resolveTarget(
          resourceRef,
          context.representationTag,
          policy
        ),
        representationSlot
      );
    if (!resolved) return null;
    const indexers = await this.#indexers(resolved.intent.domain);
    if (audio) await this.runtime.prepareIndexers();
    const search = await this.runtime.indexerServices.planner.search(resolved.intent, indexers, {
      trigger: "interactive",
      resourceRef,
      representationSlot,
      correlationId: options.correlationId,
      fresh: options.fresh,
      ...(options.retainForReview ? { retainForReview: true } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      ...(!audio && options.onEvent
        ? {
            onEvent: options.hideAdultReleases
              ? (event: SearchEvent) => options.onEvent!(withoutAdultReleases(event))
              : options.onEvent,
          }
        : {}),
    });
    if (options.signal?.aborted) throw new InteractiveSearchAbortedError();
    if (book) await this.#assertBookCurrent(resourceRef, representationSlot, book.fingerprint);
    const groups = await this.#excludeBlocklisted(
      options.hideAdultReleases ? withoutAdultGroups(search.groups) : search.groups,
      resourceRef
    );
    const decisionContext = {
      searchAttemptId: search.attemptId,
      correlationId: options.correlationId,
      ...(resolved.matcher ? { matcher: resolved.matcher } : {}),
    };
    let decision: Decision;
    let thresholdPolicy: DecisionPolicy | null = policy;
    if (audio) {
      const transaction = this.db.transaction();
      decision = await (
        isPostgresDb(this.db) ? transaction.setIsolationLevel("repeatable read") : transaction
      ).execute(async (trx) => {
        const current = await captureAudiobookAcquisitionTarget(
          trx,
          resourceRef,
          this.runtime.audiobookImports.libraryRoot,
          options.authorizeAudiobook!
        );
        const currentIndexers = await indexersForDomain(trx, resolved.intent.domain);
        if (
          current.fingerprint !== audio.fingerprint ||
          audiobookSearchDigest(currentIndexers) !== audiobookSearchDigest(indexers)
        )
          throw new AppError(
            ErrorCode.CONFLICT,
            applicationMessage("apiMessage.audiobook_target_policy_or_indexer_5c34335058"),
            409
          );
        const evaluated = await new DecisionEngine(trx).decide(
          groups,
          current.target,
          current.policy,
          { ...decisionContext, matcher: current.matcher }
        );
        thresholdPolicy = current.policy;
        await options.authorizeAudiobook!(trx);
        return evaluated;
      });
    } else
      decision = await this.#decisions.decide(groups, resolved.target, policy, decisionContext);
    const evaluatedEvent = await this.runtime.events.append("search.interactive_evaluated", {
      correlationId: options.correlationId,
      resourceRef,
      payload: {
        attemptId: search.attemptId,
        snapshotId: decision.snapshotId,
        fromCache: search.fromCache,
        candidates: decision.candidates.length,
        ...(videoComparisonWitness ? { videoComparisonBinding: videoComparisonWitness } : {}),
        accepted: decision.candidates.filter((candidate) => candidate.accepted).length,
        ...(book ? { bookIntentFingerprint: book.fingerprint } : {}),
        ...(audio
          ? {
              audioReviewFingerprint: audio.fingerprint,
              audioReviewedGroupsSha256: audioReviewedGroupsDigest(
                decision.candidates.map((candidate) => candidate.groupKey)
              ),
            }
          : {}),
      },
    });
    return {
      attemptId: search.attemptId,
      fromCache: search.fromCache,
      decision,
      ...(audio ? { reviewId: evaluatedEvent.id } : {}),
      ...(thresholdPolicy
        ? {
            scoreThreshold: {
              minFormatScore: thresholdPolicy.minFormatScore,
              cutoffFormatScore: thresholdPolicy.cutoffFormatScore,
            },
          }
        : {}),
    };
  }

  async #acquireAudiobookCandidate(
    resourceRef: string,
    groupKey: string,
    expectedAttemptId: string,
    reviewId: string | undefined,
    authorizeAudiobook: ((db: Db) => Promise<void>) | undefined,
    correlationId: string
  ): Promise<AcquireCandidateResult> {
    const conflict = (message: ConstructorParameters<typeof AppError>[1]) => new AppError(ErrorCode.CONFLICT, message, 409);
    if (!reviewId || !authorizeAudiobook)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.audiobook_acquisition_requires_a_current_e652b5fce5"),
        409
      );

    // Resolve a single UUID first, and reject oversized payloads in SQL before JSON parsing.
    const payloadByteLength = isPostgresDb(this.db)
      ? sql<number>`octet_length(payload)`
      : sql<number>`length(cast(payload as blob))`;
    const receipt = await this.db
      .selectFrom("events")
      .select(["payload"])
      .where("id", "=", reviewId)
      .where("type", "=", "search.interactive_evaluated")
      .where("resource_ref", "=", resourceRef)
      .where(payloadByteLength, "<=", 16_384)
      .executeTakeFirst();
    if (!receipt) throw conflict(applicationMessage("apiMessage.audiobook_review_receipt_is_missing_35ca43cf1c"));

    let evidence: unknown;
    try {
      evidence = JSON.parse(receipt.payload);
    } catch {
      throw conflict(applicationMessage("apiMessage.audiobook_review_receipt_is_corrupt_000222c8e0"));
    }
    const payload = evidence as Record<string, unknown> | null;
    const fingerprint = payload?.audioReviewFingerprint;
    const snapshotId = payload?.snapshotId;
    const reviewedGroupsSha256 = payload?.audioReviewedGroupsSha256;
    if (
      !payload ||
      payload.attemptId !== expectedAttemptId ||
      typeof snapshotId !== "string" ||
      typeof fingerprint !== "string" ||
      !/^[a-f0-9]{64}$/.test(fingerprint) ||
      typeof reviewedGroupsSha256 !== "string" ||
      !/^[a-f0-9]{64}$/.test(reviewedGroupsSha256)
    )
      throw conflict(applicationMessage("apiMessage.audiobook_review_receipt_does_not_3531d6ddd6"));

    const snapshot = await this.db
      .selectFrom("decision_snapshots")
      .select(["id"])
      .where("id", "=", snapshotId)
      .where("resource_ref", "=", resourceRef)
      .where("search_attempt_id", "=", expectedAttemptId)
      .executeTakeFirst();
    if (!snapshot)
      throw conflict(applicationMessage("apiMessage.audiobook_review_snapshot_is_no_1b103141a1"));

    const witness = await this.runtime.orchestrator.captureAudiobookIntent(
      resourceRef,
      true,
      authorizeAudiobook
    );
    const currentTarget = await captureAudiobookAcquisitionTarget(
      this.db,
      resourceRef,
      this.runtime.audiobookImports.libraryRoot,
      authorizeAudiobook
    );
    if (
      !witness ||
      witness.fingerprint !== fingerprint ||
      currentTarget.fingerprint !== fingerprint
    )
      throw conflict(
        applicationMessage("apiMessage.audiobook_material_policy_or_library_b524d8cf20")
      );

    await this.runtime.prepareIndexers();
    const indexers = await this.#indexers(witness.intent.domain);
    const search = await this.runtime.indexerServices.planner.search(witness.intent, indexers, {
      trigger: "interactive",
      resourceRef,
      representationSlot: null,
      correlationId,
      fresh: false,
    });
    if (search.attemptId !== expectedAttemptId)
      return {
        status: "stale",
        groupKey,
        expectedAttemptId,
        actualAttemptId: search.attemptId,
      };
    const reviewedGroup = search.groups.find((group) => group.key === groupKey);
    if (!reviewedGroup)
      return {
        status: "not_found",
        attemptId: search.attemptId,
        groupKey,
        reason: "group_missing",
      };
    const groups = await this.#excludeBlocklisted(search.groups, resourceRef);
    if (audioReviewedGroupsDigest(groups.map((group) => group.key)) !== reviewedGroupsSha256)
      throw conflict(applicationMessage("apiMessage.audiobook_reviewed_candidates_changed_search_2aa8c99659"));
    const group = groups.find((item) => item.key === groupKey);
    if (!group)
      return {
        status: "not_found",
        attemptId: search.attemptId,
        groupKey,
        reason: "group_blocklisted",
      };
    const blocked = await this.#acquisitionBlocks.find({ resourceRef, representationSlot: null });
    if (blocked)
      return {
        status: "blocked",
        attemptId: null,
        groupKey,
        reason: blocked.reason,
        blockId: blocked.id,
        scope: blocked.scopeType,
      };

    const decision = await new DecisionEngine(this.db).decide(
      [group],
      witness.target,
      witness.policy,
      {
        searchAttemptId: search.attemptId,
        correlationId,
        selectedGroupKey: groupKey,
        matcher: witness.matcher,
      }
    );
    const candidate = decision.candidates.find((item) => item.groupKey === groupKey);
    if (!candidate)
      return {
        status: "not_found",
        attemptId: search.attemptId,
        groupKey,
        reason: "evaluation_missing",
      };
    if (!candidate.accepted || candidate.pending || candidate.rejections.length)
      return {
        status: "rejected",
        attemptId: search.attemptId,
        snapshotId: decision.snapshotId,
        groupKey,
        pending: candidate.pending,
        reasons:
          candidate.pending && !candidate.rejections.length
            ? ["delay profile window is still active"]
            : candidate.rejections,
      };

    const grabId = await this.runtime.orchestrator.grab(
      candidate,
      [group],
      resourceRef,
      indexers,
      correlationId,
      null,
      { audiobookIntent: witness }
    );
    if (!grabId)
      return {
        status: "failed",
        attemptId: search.attemptId,
        snapshotId: decision.snapshotId,
        groupKey,
        reason: "dispatch_failed",
      };
    return {
      status: "grabbed",
      attemptId: search.attemptId,
      snapshotId: decision.snapshotId,
      groupKey,
      grabId,
    };
  }

  async acquireCandidate(
    resourceRef: string,
    groupKey: string,
    expectedAttemptId: string,
    policy: DecisionPolicy | null,
    options: {
      correlationId?: string;
      representationTag?: string | null;
      representationSlotKey?: string | null;
      reviewId?: string;
      videoComparisonReview?: VideoComparisonReview;
      currentVideoComparisonScope?: () => Promise<VideoComparisonScope>;
      authorizeAudiobook?: (db: Db) => Promise<void>;
      scopedFilmPilot?: ScopedFilmPilotDispatch;
      assertPilotActor?: () => Promise<void>;
      /** Outside the adult scope: a withheld 6000–6999 release can never be selected. */
      hideAdultReleases?: boolean;
      /**
       * Operator override (Radarr/Sonarr "grab anyway"): the exact rejection reasons the operator
       * saw and accepted. It only applies while the release is refused for exactly those reasons;
       * blocks, the blocklist and every other fence still hold.
       */
      override?: { reasons: string[] };
    } = {}
  ): Promise<AcquireCandidateResult> {
    const correlationId = options.correlationId ?? randomUUID();
    const refusalReasons = (item: { pending: boolean; rejections: string[] }) =>
      item.pending && !item.rejections.length ? ["delay profile window is still active"] : item.rejections;
    const overridden = (item: { accepted: boolean; pending: boolean; rejections: string[] }) => {
      if (!options.override) return false;
      const seen = [...new Set(options.override.reasons)].sort();
      const now = [...new Set(refusalReasons(item))].sort();
      return now.length > 0 && JSON.stringify(seen) === JSON.stringify(now);
    };
    const reviewed = options.videoComparisonReview ? videoComparisonReviewSchema.parse(options.videoComparisonReview) : null;
    const comparisonInput = reviewed ? { resourceRef, attemptId: expectedAttemptId, snapshotId: reviewed.snapshotId, configFingerprint: reviewed.configFingerprint, ...(options.representationTag ? { representationTag: options.representationTag } : {}), ...(options.representationSlotKey ? { representationSlotKey: options.representationSlotKey } : {}) } : null;
    const assertComparison = async () => {
      if (!reviewed || !comparisonInput) return;
      if (!/^(movie|episode):/.test(resourceRef) || !options.currentVideoComparisonScope) throw new AppError(ErrorCode.CONFLICT,"A current video comparison scope is required",409);
      const before = await options.currentVideoComparisonScope();
      await assertVideoComparisonReview(this.db,this.runtime,comparisonInput,groupKey,reviewed,before);
      if ((await options.currentVideoComparisonScope()).key !== before.key) throw new AppError(ErrorCode.FORBIDDEN,"Video comparison scope changed during review",403);
    };
    await assertComparison();
    if (resourceRef.startsWith("audiobook-edition:")) {
      if (options.representationTag || options.representationSlotKey)
        throw new AppError(
          ErrorCode.VALIDATION_FAILED,
          applicationMessage("apiMessage.audiobook_acquisition_uses_only_the_090b024f4a"),
          400
        );
      return this.#acquireAudiobookCandidate(
        resourceRef,
        groupKey,
        expectedAttemptId,
        options.reviewId,
        options.authorizeAudiobook,
        correlationId
      );
    }
    if (!policy) throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.search_policy_is_unavailable_c746aa9ae1"), 409);
    const book = await this.#bookContext(
      resourceRef,
      options.representationTag ?? options.representationSlotKey
    );
    if (book) policy = book.policy;
    const context = await this.runtime.orchestrator
      .resolveCurrentDecisionContext(resourceRef, policy, options)
      .catch(rethrowRepresentationError);
    policy = context.policy;
    const representationSlot = context.representationSlotKey ?? context.representationTag;
    const refuse = async (reason: string, payload: Record<string, unknown> = {}): Promise<void> => {
      await this.runtime.events.append("search.interactive_refused", {
        correlationId,
        resourceRef,
        payload: { groupKey, reason, ...payload },
      });
    };
    const blocked = await this.#acquisitionBlocks.find({
      resourceRef,
      representationSlot,
    });
    if (blocked) {
      await refuse("acquisition_blocked", {
        blockId: blocked.id,
        blockType: blocked.kind,
        scope: blocked.scopeType,
        reason: blocked.reason,
      });
      return {
        status: "blocked",
        attemptId: null,
        groupKey,
        reason: blocked.reason,
        blockId: blocked.id,
        scope: blocked.scopeType,
      };
    }
    const resolved = withDecisionSlot(
      await this.runtime.orchestrator.resolveTarget(resourceRef, context.representationTag, policy),
      representationSlot
    );
    if (!resolved) {
      await refuse("target_missing");
      return { status: "not_found", attemptId: null, groupKey, reason: "target_missing" };
    }
    const indexers = await this.#indexers(resolved.intent.domain);
    const planner = this.runtime.indexerServices.planner;
    const search = options.scopedFilmPilot
      ? planner.reviewedAttempt(resolved.intent, indexers, resourceRef, representationSlot, expectedAttemptId)
      : await planner.search(resolved.intent, indexers, {
          trigger: "interactive",
          resourceRef,
          representationSlot,
          correlationId,
          fresh: false,
        });
    if (!search) {
      await refuse("stale_attempt", { expectedAttemptId });
      throw new AppError(ErrorCode.CONFLICT, "The reviewed pilot search expired or changed. Search again before acquiring.", 409);
    }
    if (search.attemptId !== expectedAttemptId) {
      await refuse("stale_attempt", { expectedAttemptId, actualAttemptId: search.attemptId });
      return { status: "stale", groupKey, expectedAttemptId, actualAttemptId: search.attemptId };
    }
    const visibleGroups = options.hideAdultReleases
      ? withoutAdultGroups(search.groups)
      : search.groups;
    if (!visibleGroups.some((group) => group.key === groupKey)) {
      await refuse("group_missing", { attemptId: search.attemptId });
      return {
        status: "not_found",
        attemptId: search.attemptId,
        groupKey,
        reason: "group_missing",
      };
    }
    if (book) await this.#assertBookCurrent(resourceRef, representationSlot, book.fingerprint);
    const groups = await this.#excludeBlocklisted(visibleGroups, resourceRef);
    if (!groups.some((group) => group.key === groupKey)) {
      await refuse("group_blocklisted", { attemptId: search.attemptId });
      return {
        status: "not_found",
        attemptId: search.attemptId,
        groupKey,
        reason: "group_blocklisted",
      };
    }
    if (book) {
      const receipts = await this.db
        .selectFrom("events")
        .select("payload")
        .where("type", "=", "search.interactive_evaluated")
        .where("resource_ref", "=", resourceRef)
        .where("payload", "like", `%"attemptId":"${expectedAttemptId}"%`)
        .execute();
      if (
        !receipts.length ||
        receipts.some((row) => {
          try {
            return JSON.parse(row.payload).bookIntentFingerprint !== book.fingerprint;
          } catch {
            return true;
          }
        })
      )
        throw new AppError(
          ErrorCode.CONFLICT,
          applicationMessage("apiMessage.book_search_intent_changed_or_897e9d20e0"),
          409
        );
    }
    const decision = await this.#decisions.decide(groups, resolved.target, policy, {
      searchAttemptId: search.attemptId,
      correlationId,
      selectedGroupKey: groupKey,
      ...(resolved.matcher ? { matcher: resolved.matcher } : {}),
    });
    const candidate = decision.candidates.find((item) => item.groupKey === groupKey);
    if (!candidate) {
      await refuse("evaluation_missing", {
        attemptId: search.attemptId,
        snapshotId: decision.snapshotId,
      });
      return {
        status: "not_found",
        attemptId: search.attemptId,
        groupKey,
        reason: "evaluation_missing",
      };
    }
    const refused = !candidate.accepted || candidate.pending || candidate.rejections.length > 0;
    if (refused && overridden(candidate)) {
      await this.runtime.events.append("search.interactive_override", {
        correlationId,
        resourceRef,
        payload: { groupKey, attemptId: search.attemptId, snapshotId: decision.snapshotId, reasons: refusalReasons(candidate) },
      });
    } else if (refused) {
      const reasons = refusalReasons(candidate);
      await refuse(candidate.pending ? "pending" : "rejected", {
        attemptId: search.attemptId,
        snapshotId: decision.snapshotId,
        reasons,
      });
      return {
        status: "rejected",
        attemptId: search.attemptId,
        snapshotId: decision.snapshotId,
        groupKey,
        pending: candidate.pending,
        reasons,
      };
    }
    const durable = await this.runtime.orchestrator
      .realizeCurrentDecisionSlot(resourceRef, context)
      .catch(rethrowRepresentationError);
    if (!durable) {
      await refuse("dispatch_failed");
      return {
        status: "failed",
        attemptId: search.attemptId,
        snapshotId: decision.snapshotId,
        groupKey,
        reason: "dispatch_failed",
      };
    }
    let videoUpgradeWitness: VideoUpgradeAdmission | null = null;
    const budgetHold: { value: UpgradeBudgetDecision | null } = { value: null };
    const grabId = await this.runtime.orchestrator.grab(
      candidate,
      groups,
      resourceRef,
      indexers,
      correlationId,
      context.representationTag,
      {
        representationSlotId: durable.representationSlotId,
        representationSlotKey: durable.representationSlotKey,
        ...(options.scopedFilmPilot ? { scopedFilmPilot: options.scopedFilmPilot } : {}),
        readVideoUpgradeWitness: () => videoUpgradeWitness,
        onUpgradeBudgetDenied: hold => { budgetHold.value = hold; },
        ...(book?.witness ? { bookIntent: book.witness } : {}),
        beforeDispatch: async () => {
          try {
            await options.assertPilotActor?.();
            await assertComparison();
            if (book)
              await this.#assertBookCurrent(resourceRef, representationSlot, book.fingerprint);
            const current = await this.runtime.orchestrator.resolveCurrentDecisionContext(
              resourceRef,
              policy,
              context
            );
            if (JSON.stringify(current.binding) !== JSON.stringify(context.binding)) return false;
            await this.runtime.orchestrator.validateCurrentDecisionSlot(
              resourceRef,
              current,
              durable.representationSlotId
            );
            const target = withDecisionSlot(
              await this.runtime.orchestrator.resolveTarget(
                resourceRef,
                current.representationTag,
                current.policy
              ),
              current.representationSlotKey ?? current.representationTag
            );
            if (!target) return false;
            const fresh = await this.#decisions.evaluateCurrent(
              await this.#excludeBlocklisted(groups, resourceRef),
              target.target,
              current.policy,
              target.matcher
            );
            const selected = fresh.candidates.find((item) => item.groupKey === groupKey);
            const captured = selected ? await captureVideoUpgradeAdmission(this.db, target.target, current.policy, selected, durable.representationSlotKey, durable.representationSlotId) : null;
            videoUpgradeWitness = matchingVideoUpgradeAdmission(captured, target.target, current.policy, selected);
            return Boolean(
              selected &&
                ((selected.accepted && !selected.pending && selected.rejections.length === 0) ||
                  overridden(selected))
            );
          } catch {
            return false;
          }
        },
      }
    );
    if (!grabId && budgetHold.value) return { status: "rejected", attemptId: search.attemptId, snapshotId: decision.snapshotId, groupKey, pending: true,
      reasons: [`upgrade budget: ${budgetHold.value.reason}`] };
    if (!grabId) {
      await refuse("dispatch_failed", {
        attemptId: search.attemptId,
        snapshotId: decision.snapshotId,
      });
      return {
        status: "failed",
        attemptId: search.attemptId,
        snapshotId: decision.snapshotId,
        groupKey,
        reason: "dispatch_failed",
      };
    }
    await this.runtime.events.append("search.interactive_selected", {
      correlationId,
      resourceRef,
      payload: { groupKey, attemptId: search.attemptId, snapshotId: decision.snapshotId, grabId },
    });
    return {
      status: "grabbed",
      attemptId: search.attemptId,
      snapshotId: decision.snapshotId,
      groupKey,
      grabId,
    };
  }
}
