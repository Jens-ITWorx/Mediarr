import { createHash, randomUUID } from "node:crypto";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import {
  DUPLICATE_ASSESSMENT_MAX_GENERATION,
  isDuplicateAssessmentDecisionValid,
  type DuplicateAssessmentRequest,
  type DuplicateAssessmentView,
  type DuplicateAssessmentEventView,
  type DuplicatePairReviewView,
  type DuplicateAssessmentCandidatesResponse,
  type DuplicateAssessmentListResponse,
  type DuplicateAssessmentHistoryResponse,
} from "@mediarr/contracts/requests/integrityDuplicateAssessments";
import { nowIso, type Db } from "@mediarr/database";
import { isDistinctDeclaredVariant, type DuplicateCandidate } from "@mediarr/storage";
import type { RegisteredRoot } from "@mediarr/workbench";
import { IntegrityDuplicatePlanService } from "./integrityDuplicatePlans.js";
import { privateDuplicateRootPath } from "./integrityDuplicatePrivacy.js";

interface Authority {
  authorize(db: Db): Promise<void>;
  visible(db: Db, evidence: unknown): Promise<boolean>;
  privateEvidence(db: Db, evidence: unknown): Promise<boolean>;
  adultAllowed(db: Db): Promise<boolean>;
}
type Head = Awaited<ReturnType<IntegrityDuplicateAssessmentService["head"]>>;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const missing = () =>
  new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.not_found_e3ebaa16dd"), 404);
function conflict(reasonCode: string): never {
  throw new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.duplicateAssessment.reviewRequired"),
    409,
    { reasonCode }
  );
}
function snapshot(candidates: [DuplicateCandidate, DuplicateCandidate]) {
  return candidates.map((candidate) => ({
    ...candidate,
    owners: [...candidate.owners].sort((a, b) =>
      `${a.ownerKind}:${a.ownerRef}`.localeCompare(`${b.ownerKind}:${b.ownerRef}`)
    ),
    variants: [...(candidate.variants ?? [])].sort(),
  }));
}

/** Timestamped operational audit only. Never read by identity, retention or byte-effect policy. */
export class IntegrityDuplicateAssessmentService {
  constructor(
    private readonly db: Db,
    private readonly roots: () => RegisteredRoot[],
    private readonly authority: Authority
  ) {}

  async head(db: Db, id: string) {
    return db
      .selectFrom("integrity_duplicate_assessments")
      .selectAll()
      .where("id", "=", id)
      .executeTakeFirst();
  }
  private async pair(db: Db, assetIds: [string, string], requireDiscovery = false) {
    if (!(await this.authority.visible(db, assetIds))) throw missing();
    const current = await new IntegrityDuplicatePlanService(
      db,
      this.roots,
      !(await this.authority.adultAllowed(db))
    ).assessmentPair(assetIds, requireDiscovery);
    if (!current) return null;
    if (
      !(await this.authority.visible(db, {
        assetIds,
        candidates: current.candidates,
        evidence: current.evidence,
      }))
    )
      throw missing();
    const evidence = {
      version: 1,
      candidates: snapshot(current.evidence),
      locations: current.candidates,
    };
    if (Buffer.byteLength(JSON.stringify(evidence)) > 256 * 1024) conflict("evidence-changed");
    return { ...current, evidence, evidenceRevision: hash(evidence) };
  }
  private async requireVisibleHead(db: Db, id: string) {
    const head = await this.head(db, id);
    if (
      !head ||
      !(await this.authority.visible(db, {
        assetIds: [head.low_asset_id, head.high_asset_id],
        domain: head.privacy_scope === "adult" ? "adult" : null,
      }))
    )
      throw missing();
    return head;
  }
  private async view(db: Db, head: NonNullable<Head>): Promise<DuplicateAssessmentView> {
    const event = await db
      .selectFrom("integrity_duplicate_assessment_events")
      .selectAll()
      .where("id", "=", head.current_event_id)
      .where("assessment_id", "=", head.id)
      .where("generation", "=", head.generation)
      .executeTakeFirst();
    if (!event || !isDuplicateAssessmentDecisionValid(event.classification, event.reason_code))
      conflict("invalid-decision");
    const current = await this.pair(db, [head.low_asset_id, head.high_asset_id]);
    return {
      id: head.id,
      assetIds: [head.low_asset_id, head.high_asset_id],
      generation: head.generation,
      current: this.eventView(event),
      assessmentApplicability: !current
        ? "unavailable"
        : current.evidenceRevision === event.evidence_hash
          ? "recorded_for_this_snapshot"
          : "evidence_changed",
    };
  }
  private eventView(event: {
    id: string;
    generation: number;
    classification: DuplicateAssessmentEventView["classification"];
    reason_code: DuplicateAssessmentEventView["reasonCode"];
    actor_id: string;
    reviewed_at: string;
  }): DuplicateAssessmentEventView {
    return {
      id: event.id,
      generation: event.generation,
      classification: event.classification,
      reasonCode: event.reason_code,
      actorId: event.actor_id,
      reviewedAt: event.reviewed_at,
    };
  }
  async candidates(): Promise<DuplicateAssessmentCandidatesResponse> {
    await this.authority.authorize(this.db);
    const inventory = await new IntegrityDuplicatePlanService(
      this.db,
      this.roots,
      !(await this.authority.adultAllowed(this.db))
    ).list();
    const pairs: DuplicatePairReviewView[] = [];
    if (inventory.truncatedInput) return { pairs, truncated: true };
    let truncated = inventory.clustersTruncated;
    outer: for (const cluster of inventory.clusters) {
      if (cluster.truncated) {
        truncated = true;
        continue;
      }
      for (let a = 0; a < cluster.candidates.length; a++)
        for (let b = a + 1; b < cluster.candidates.length; b++) {
          const assetIds = [
            cluster.candidates[a]!.assetId,
            cluster.candidates[b]!.assetId,
          ].sort() as [string, string];
          if (
            !(await this.authority.visible(this.db, {
              assetIds,
              candidates: [cluster.candidates[a], cluster.candidates[b]],
            }))
          )
            continue;
          if (pairs.length >= 50) {
            truncated = true;
            break outer;
          }
          const current = await this.pair(this.db, assetIds);
          if (!current) continue;
          const head = await this.db
            .selectFrom("integrity_duplicate_assessments")
            .selectAll()
            .where("low_asset_id", "=", assetIds[0])
            .where("high_asset_id", "=", assetIds[1])
            .executeTakeFirst();
          // A private historical assessment makes the whole pair private, even after its mappings disappear.
          if (
            head &&
            !(await this.authority.visible(this.db, {
              domain: head.privacy_scope === "adult" ? "adult" : null,
              assetIds,
            }))
          )
            continue;
          pairs.push({
            assetIds,
            candidates: current.candidates,
            evidenceRevision: current.evidenceRevision,
            declaredConstraints: isDistinctDeclaredVariant(
              current.evidence.candidates[0]!,
              current.evidence.candidates[1]!
            )
              ? ["distinct_declared_variant"]
              : [],
            assessment: head ? await this.view(this.db, head) : null,
          });
        }
    }
    await this.authority.authorize(this.db);
    return { pairs, truncated };
  }
  async list(after?: string, limit = 25): Promise<DuplicateAssessmentListResponse> {
    await this.authority.authorize(this.db);
    let query = this.db
      .selectFrom("integrity_duplicate_assessments")
      .selectAll()
      .orderBy("id")
      .limit(limit + 1);
    if (!(await this.authority.adultAllowed(this.db))) {
      query = query
        .where("privacy_scope", "=", "public")
        .where(
          "low_asset_id",
          "not in",
          this.db
            .selectFrom("adult_scenes")
            .select("file_asset_id")
            .where("file_asset_id", "is not", null)
        )
        .where(
          "high_asset_id",
          "not in",
          this.db
            .selectFrom("adult_scenes")
            .select("file_asset_id")
            .where("file_asset_id", "is not", null)
        );
      const privateRoots = this.roots().filter((root) => root.domain === "adult");
      if (privateRoots.length) {
        const privatePaths = this.db
          .selectFrom("file_assets")
          .select("id")
          .where(privateDuplicateRootPath("file_assets.path", privateRoots));
        query = query
          .where("low_asset_id", "not in", privatePaths)
          .where("high_asset_id", "not in", privatePaths);
      }
    }
    if (after) query = query.where("id", ">", after);
    const rows = await query.execute();
    const assessments: DuplicateAssessmentView[] = [];
    for (const row of rows.slice(0, limit)) {
      if (
        !(await this.authority.visible(this.db, {
          assetIds: [row.low_asset_id, row.high_asset_id],
          domain: row.privacy_scope === "adult" ? "adult" : null,
        }))
      )
        continue;
      assessments.push(await this.view(this.db, row));
    }
    await this.authority.authorize(this.db);
    return {
      assessments,
      nextCursor: rows.length > limit ? (assessments.at(-1)?.id ?? null) : null,
    };
  }
  async history(
    id: string,
    beforeGeneration?: number,
    limit = 25
  ): Promise<DuplicateAssessmentHistoryResponse> {
    await this.authority.authorize(this.db);
    const head = await this.requireVisibleHead(this.db, id);
    let query = this.db
      .selectFrom("integrity_duplicate_assessment_events")
      .select(["id", "generation", "classification", "reason_code", "actor_id", "reviewed_at"])
      .where("assessment_id", "=", id)
      .orderBy("generation", "desc")
      .limit(limit + 1);
    if (beforeGeneration) query = query.where("generation", "<", beforeGeneration);
    const events = await query.execute();
    await this.authority.authorize(this.db);
    await this.requireVisibleHead(this.db, id);
    return {
      assessment: await this.view(this.db, head),
      events: events.slice(0, limit).map((event) => this.eventView(event)),
      nextBeforeGeneration: events.length > limit ? events[limit - 1]!.generation : null,
    };
  }
  async review(
    input: DuplicateAssessmentRequest,
    actorId: string,
    assessmentId?: string
  ): Promise<DuplicateAssessmentView> {
    const assetIds = [...input.assetIds].sort() as [string, string];
    if (
      assetIds[0] === assetIds[1] ||
      !isDuplicateAssessmentDecisionValid(input.classification, input.reasonCode)
    )
      conflict("invalid-decision");
    const requestHash = hash({ ...input, assetIds, assessmentId: assessmentId ?? null });
    const replay = async (db: Db) => {
      const event = await db
        .selectFrom("integrity_duplicate_assessment_events")
        .selectAll()
        .where("actor_id", "=", actorId)
        .where("request_id", "=", input.requestId)
        .executeTakeFirst();
      if (!event) return null;
      if (event.request_hash !== requestHash) conflict("request-reused");
      const head = await this.requireVisibleHead(db, event.assessment_id);
      return this.view(db, { ...head, generation: event.generation, current_event_id: event.id });
    };
    try {
      return await this.db.transaction().execute(async (trx) => {
        await this.authority.authorize(trx);
        const repeated = await replay(trx);
        if (repeated) return repeated;
        const old = await trx
          .selectFrom("integrity_duplicate_assessments")
          .selectAll()
          .where("low_asset_id", "=", assetIds[0])
          .where("high_asset_id", "=", assetIds[1])
          .executeTakeFirst();
        if (assessmentId && old?.id !== assessmentId) throw missing();
        if (old) await this.requireVisibleHead(trx, old.id);
        if (!old && input.classification === "reopened") conflict("invalid-decision");
        if ((old?.generation ?? null) !== input.expectedGeneration) conflict("revision-changed");
        if (old && old.generation >= DUPLICATE_ASSESSMENT_MAX_GENERATION)
          conflict("revision-exhausted");
        const id = old?.id ?? randomUUID(),
          eventId = randomUUID(),
          generation = (old?.generation ?? 0) + 1,
          at = nowIso();
        if (old) {
          const updated = await trx
            .updateTable("integrity_duplicate_assessments")
            .set({ generation, current_event_id: eventId, updated_at: at })
            .where("id", "=", id)
            .where("generation", "=", old.generation)
            .executeTakeFirst();
          if (Number(updated.numUpdatedRows) !== 1) conflict("revision-changed");
        } else {
          const inserted = await trx
            .insertInto("integrity_duplicate_assessments")
            .values({
              id,
              low_asset_id: assetIds[0],
              high_asset_id: assetIds[1],
              generation,
              current_event_id: eventId,
              privacy_scope: "public",
              created_at: at,
              updated_at: at,
            })
            .onConflict((c) => c.columns(["low_asset_id", "high_asset_id"]).doNothing())
            .executeTakeFirst();
          if (Number(inserted.numInsertedOrUpdatedRows) !== 1) conflict("revision-changed");
        }
        const current = await this.pair(trx, assetIds, true);
        if (!current) {
          if (!old) throw missing();
          conflict("evidence-changed");
        }
        if (current.evidenceRevision !== input.evidenceRevision) conflict("evidence-changed");
        if (
          input.reasonCode === "declared_variant" &&
          !isDistinctDeclaredVariant(
            current.evidence.candidates[0]!,
            current.evidence.candidates[1]!
          )
        )
          conflict("invalid-decision");
        const isPrivate = await this.authority.privateEvidence(trx, {
          assetIds,
          candidates: current.candidates,
          evidence: current.evidence,
        });
        if (isPrivate)
          await trx
            .updateTable("integrity_duplicate_assessments")
            .set({ privacy_scope: "adult" })
            .where("id", "=", id)
            .execute();
        await trx
          .insertInto("integrity_duplicate_assessment_events")
          .values({
            id: eventId,
            assessment_id: id,
            generation,
            classification: input.classification,
            reason_code: input.reasonCode,
            actor_id: actorId,
            reviewed_at: at,
            evidence_schema_version: 1,
            evidence_hash: current.evidenceRevision,
            evidence_snapshot: JSON.stringify(current.evidence),
            request_id: input.requestId,
            request_hash: requestHash,
            previous_event_id: old?.current_event_id ?? null,
          })
          .execute();
        await this.authority.authorize(trx);
        const result = await this.view(trx, await this.requireVisibleHead(trx, id));
        if (result.assessmentApplicability !== "recorded_for_this_snapshot")
          conflict("evidence-changed");
        return result;
      });
    } catch (error) {
      // The competing idempotent request may have committed while this transaction waited.
      const code = (error as { code?: string }).code;
      if (code === "23505" || code === "SQLITE_CONSTRAINT_UNIQUE") {
        await this.authority.authorize(this.db);
        const repeated = await replay(this.db);
        if (repeated) return repeated;
        conflict("revision-changed");
      }
      throw error;
    }
  }
}
