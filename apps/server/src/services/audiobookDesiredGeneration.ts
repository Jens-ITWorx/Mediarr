import { successDescriptor } from "@mediarr/contracts/success-messages";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import {
  AppError,
  ErrorCode,
  AudiobookDesiredGenerationQuerySchema,
  AudiobookDesiredGenerationReviewSchema,
  audioRenditionObservation,
  AudiobookDesiredGenerationConfirmSchema,
  AudiobookDesiredGenerationQueuedSchema,
} from "@mediarr/contracts";
import {
  hasConsistentReadIsolation,
  isPostgresDb,
  lockBookIsbnWrite,
  lockQualityProfileReferences,
  nowIso,
  sql,
  type Db,
} from "@mediarr/database";
import {
  captureAudiobookRetainedSourceReview,
  readAudiobookDesiredAssignment,
  readAudiobookGenerationAuthority,
  readAudiobookGeneratedContinuation,
  lockAudiobookImportParents,
  inspectAudiobookJobsForReadiness,
} from "@mediarr/audiobooks";
import { containWritablePath } from "@mediarr/storage";
import { lockCustomFormats } from "@mediarr/release-engine";
import type { Runtime } from "./runtime.js";
import { readAudiobookDesiredAcquisitionScope } from "./audiobookAcquisitionTarget.js";
import {
  reviewAudiobookDesiredSettings,
  readAudiobookDesiredEffectivePolicy,
} from "./audiobookDesiredSettings.js";
import { reviewAudiobookDesiredReadiness } from "./audiobookDesiredReadiness.js";
import { PROFILE_ARCHIVE_PREFIX } from "../routes/profileArchive.js";
import { RuntimeModeService } from "./operations.js";
import { parseAudiobookReconfigurationJob } from "./audiobookReconfigurationJob.js";
import type { RegisteredRoot } from "@mediarr/workbench";

const sha = z.string().regex(/^[a-f0-9]{64}$/);
const actorSchema = z.strictObject({ userId: z.string().uuid(), sessionFingerprint: sha });
const inputSchema = AudiobookDesiredGenerationQuerySchema.extend({
  editionId: z.string().uuid(),
  representationId: z.string().uuid(),
});
type Input = z.infer<typeof inputSchema>;
type Actor = z.infer<typeof actorSchema>;
type AuthorizeRead = (transaction?: Db) => Promise<void>;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const conflict = (
  message = "Audiobook desired generation changed or is unavailable; refresh and review again."
) => new AppError(ErrorCode.CONFLICT, message, 409);
const REVIEW_TTL_MS = 180_000;

/** Current intent evidence for a leased worker; it is not a capability and does not reinterpret recipes. */
export async function readAudiobookDesiredGenerationIntent(
  db: Db,
  editionId: string,
  libraryRoot: string,
  roots: readonly RegisteredRoot[]
) {
  const desired = await readAudiobookDesiredAssignment(db, editionId);
  if (desired.source !== "desired") throw conflict();
  const current = await readAudiobookDesiredEffectivePolicy(db, desired.assignment);
  if (
    current.archived ||
    audioRenditionObservation(current.effectivePolicy.audioPolicy.target, ["aac"]).status !==
      "matches"
  )
    throw conflict();
  const scope = await readAudiobookDesiredAcquisitionScope(db, editionId, libraryRoot);
  if (!scope) throw conflict();
  await containWritablePath(
    scope.libraryRoot,
    roots.filter((root) => root.kind === "library" && root.domain === "audiobook")
  );
  const generation = await readAudiobookGenerationAuthority(db, editionId);
  return {
    desired,
    scope,
    audioPolicy: current.effectivePolicy.audioPolicy,
    resolvedProfileId: current.policy.profileId,
    policyRevision: current.policyRevision,
    generationRevision: generation.revision,
  };
}
type AdmissionFence = {
  jobId: string;
  jobRevision: string;
  payload: string;
  idempotencyKey: string;
  previousJobs: Awaited<ReturnType<typeof inspectAudiobookJobsForReadiness>>;
  readinessRevision: string;
  materialRevision: string;
};

/** Review is read-only. A signed token is not a filesystem or database mutation capability. */
export class AudiobookDesiredGenerationService {
  readonly #key = randomBytes(32);
  constructor(
    private readonly db: Db,
    private readonly runtime: Runtime,
    private readonly now = Date.now
  ) {}

  async #snapshot<T>(db: Db, work: (transaction: Db) => Promise<T>): Promise<T> {
    if (db.isTransaction) {
      if (!(await hasConsistentReadIsolation(db))) throw conflict();
      return work(db);
    }
    const transaction = db.transaction();
    return (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute(work);
  }

  async #metadata(
    input: Input,
    authorizeRead: AuthorizeRead,
    connection = this.db,
    admission?: AdmissionFence
  ) {
    return this.#snapshot(connection, async (trx) => {
      await authorizeRead(trx);
      const representation = await trx
        .selectFrom("audiobook_representations")
        .select("id")
        .where("id", "=", input.representationId)
        .where("edition_identity_id", "=", input.editionId)
        .executeTakeFirst();
      if (!representation)
        throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.audiobook_source_representation_not_found_570d1ef206"), 404);
      const desired = await readAudiobookDesiredAssignment(trx, input.editionId);
      if (desired.source === "legacy") {
        await authorizeRead(trx);
        return { mode: "legacy" as const };
      }
      const settings = await reviewAudiobookDesiredSettings(trx, this.runtime, input.editionId);
      const readiness = await reviewAudiobookDesiredReadiness(trx, input.editionId);
      const currentJobs = await inspectAudiobookJobsForReadiness(trx, input.editionId);
      if (!readiness.populated)
        throw conflict("Retained Audiobook material is not ready for a new generation review.");
      if (admission) {
        const jobs = currentJobs;
        const remaining = {
          ...jobs,
          blockers: [],
          evidence: jobs.evidence.filter((job) => job.id !== admission.jobId),
        };
        if (
          JSON.stringify(readiness.blockers) !== JSON.stringify(["job_active"]) ||
          JSON.stringify(jobs.blockers) !== JSON.stringify(["job_active"]) ||
          readiness.materialRevision !== admission.materialRevision ||
          JSON.stringify(remaining) !== JSON.stringify(admission.previousJobs) ||
          digest(
            await this.#queuedJob(trx, admission.jobId, admission.payload, admission.idempotencyKey)
          ) !== admission.jobRevision
        )
          throw conflict();
      } else if (!readiness.editable)
        throw conflict("Retained Audiobook material is not ready for a new generation review.");
      if (audioRenditionObservation(settings.audioPolicy.target, ["aac"]).status !== "matches")
        throw conflict(
          "M4B generation requires an AAC-compatible desired target; originals are retained."
        );
      const archived = await trx
        .selectFrom("app_settings")
        .select("key")
        .where("key", "=", `${PROFILE_ARCHIVE_PREFIX}${settings.resolvedProfileId}`)
        .executeTakeFirst();
      if (archived) throw conflict("The desired Audio profile is archived.");
      const scope = await readAudiobookDesiredAcquisitionScope(
        trx,
        input.editionId,
        this.runtime.audiobookImports.libraryRoot
      );
      if (!scope || path.resolve(scope.libraryRoot) !== path.resolve(settings.libraryRoot))
        throw conflict();
      try {
        await containWritablePath(
          scope.libraryRoot,
          this.runtime.workbench
            .roots()
            .filter((root) => root.kind === "library" && root.domain === "audiobook")
        );
      } catch {
        throw conflict("The desired Audiobook root is no longer physically writable.");
      }
      const generation = await readAudiobookGenerationAuthority(trx, input.editionId);
      if (
        await readAudiobookGeneratedContinuation(
          trx,
          input.editionId,
          input.representationId,
          scope.libraryRoot
        )
      )
        throw conflict(
          "A generation journal for this source already exists; review its recorded recovery state."
        );
      const mode = await trx
        .selectFrom("app_settings")
        .select("value")
        .where("key", "=", "runtime.denyAllSideEffects")
        .executeTakeFirst();
      const semantics = await new RuntimeModeService(trx).semantics();
      const canGenerate = mode?.value === "0" && semantics.allowsNewWork;
      const evidence = {
        desired,
        resolvedProfileId: settings.resolvedProfileId,
        policyRevision: settings.policyRevision,
        rootRevision: settings.rootRevision,
        audioPolicy: settings.audioPolicy,
        scope,
        readinessRevision: admission?.readinessRevision ?? readiness.revision,
        materialRevision: readiness.materialRevision,
        jobHistoryRevision: digest(admission?.previousJobs ?? currentJobs),
        generationRevision: generation.revision,
        runtimeMode: semantics.mode,
        canGenerate,
      };
      await authorizeRead(trx);
      return { mode: "desired" as const, ...evidence, revision: digest(evidence) };
    });
  }

  async #prepare(input: Input, actor: Actor, authorizeRead: AuthorizeRead, expiresAt?: string) {
    const before = await this.#metadata(input, authorizeRead);
    if (before.mode === "legacy")
      return {
        view: AudiobookDesiredGenerationReviewSchema.parse({
          version: 1,
          mode: "legacy",
          editionId: input.editionId,
          representationId: input.representationId,
        }),
      };
    const assertCurrent = async (transaction?: Db) => {
      const current = await this.#metadata(input, authorizeRead, transaction);
      if (current.mode !== "desired" || current.revision !== before.revision) throw conflict();
    };
    let source;
    try {
      source = await captureAudiobookRetainedSourceReview(
        this.db,
        input.editionId,
        input.representationId,
        this.runtime.audiobookImports.libraryRoot,
        assertCurrent
      );
      await assertCurrent();
    } catch (error) {
      if (error instanceof AppError) throw error;
      throw conflict("Audiobook source bytes, ownership or containment changed during review.");
    }
    const reviewRevision = digest({
      input,
      metadataRevision: before.revision,
      sourceRevision: source.revision,
    });
    const expiry = expiresAt ?? new Date(this.now() + REVIEW_TTL_MS).toISOString();
    const reviewToken = createHmac("sha256", this.#key)
      .update(JSON.stringify({ actor, reviewRevision, expiresAt: expiry }))
      .digest("hex");
    const view = AudiobookDesiredGenerationReviewSchema.parse({
      version: 1,
      mode: "desired",
      ...input,
      desiredRevision: before.desired.revision,
      sourceRevision: source.revision,
      generationRevision: before.generationRevision,
      policyRevision: before.policyRevision,
      readinessRevision: before.readinessRevision,
      reviewRevision,
      reviewToken,
      expiresAt: expiry,
      libraryRoot: before.scope.libraryRoot,
      audioPolicy: before.audioPolicy,
      canGenerate: before.canGenerate,
      reason: before.canGenerate ? null : "Current runtime policy denies new generation.",
      reasonMessage: before.canGenerate ? undefined : successDescriptor("successMessage.desired.generationDenied"),
    });
    return { view, metadata: before, source };
  }

  async review(input: Input, actor: Actor, authorizeRead: AuthorizeRead) {
    const prepared = await this.#prepare(
      inputSchema.parse(input),
      actorSchema.parse(actor),
      authorizeRead
    );
    return prepared.view;
  }

  async #queuedJob(db: Db, id: string, payload: string, idempotencyKey: string) {
    const columns = [
      "id",
      "type",
      "status",
      "resource_ref",
      "payload",
      "idempotency_key",
      "run_at",
      "queued_at",
      "started_at",
      "finished_at",
      "lease_expires_at",
      "heartbeat_at",
      "worker_id",
      "parent_job_id",
      "progress_unit",
      "phase",
      "result",
      "error",
      "correlation_id",
      "workload",
      "waiting_reason",
    ] as const;
    const row = await db
      .selectFrom("jobs")
      .selectAll()
      .where("id", "=", id)
      .where(
        sql<boolean>`${sql.join(
          columns.map((column) => {
            const size = isPostgresDb(db)
              ? sql`octet_length(coalesce(${sql.ref(column)}, ''))`
              : sql`length(cast(coalesce(${sql.ref(column)}, '') as blob))`;
            return sql`${size} <= 8192`;
          }),
          sql` and `
        )}`
      )
      .executeTakeFirst();
    if (
      !row ||
      row.type !== "audiobooks.m4b" ||
      row.status !== "queued" ||
      row.payload !== payload ||
      row.idempotency_key !== idempotencyKey ||
      !z.string().uuid().safeParse(row.correlation_id).success ||
      !z.iso.datetime().length(24).safeParse(row.queued_at).success ||
      !z.iso.datetime().length(24).safeParse(row.run_at).success ||
      row.attempt !== 0 ||
      row.max_attempts !== 1 ||
      row.cancel_requested !== 0 ||
      row.execution_generation !== 0 ||
      row.priority !== 0 ||
      row.backoff_base_ms !== 5000 ||
      row.timeout_ms !== null ||
      [
        row.started_at,
        row.finished_at,
        row.lease_expires_at,
        row.heartbeat_at,
        row.worker_id,
        row.parent_job_id,
        row.progress_current,
        row.progress_total,
        row.progress_unit,
        row.phase,
        row.result,
        row.error,
        row.workload,
        row.waiting_reason,
      ].some((value) => value !== null) ||
      Buffer.byteLength(JSON.stringify(row)) > 32768
    )
      throw conflict("The reviewed generation job changed before admission completed.");
    return row;
  }

  async enqueue(
    input: Input,
    actor: Actor,
    confirmation: unknown,
    authorizeRead: AuthorizeRead,
    authorizeWrite: (transaction: Db) => Promise<void>
  ) {
    const parsed = inputSchema.parse(input),
      boundActor = actorSchema.parse(actor);
    const confirm = AudiobookDesiredGenerationConfirmSchema.parse(confirmation);
    const notExpired = () => {
      const remaining = Date.parse(confirm.expiresAt) - this.now();
      if (remaining <= 0 || remaining > REVIEW_TTL_MS)
        throw conflict("The generation review expired; review again.");
    };
    notExpired();
    if (confirm.bitrate !== parsed.bitrate) throw conflict();
    const prepared = await this.#prepare(parsed, boundActor, authorizeRead, confirm.expiresAt);
    const view = prepared.view;
    if (
      view.mode !== "desired" ||
      !prepared.metadata ||
      !prepared.source ||
      !view.canGenerate ||
      view.reviewRevision !== confirm.expectedReviewRevision ||
      !timingSafeEqual(
        Buffer.from(view.reviewToken, "hex"),
        Buffer.from(confirm.reviewToken, "hex")
      )
    )
      throw conflict();
    const metadata = prepared.metadata,
      source = prepared.source;
    const payload = parseAudiobookReconfigurationJob({
      version: 1,
      purpose: "desired-reconfiguration",
      editionId: parsed.editionId,
      representationId: parsed.representationId,
      bitrate: parsed.bitrate,
      desiredRevision: metadata.desired.revision,
      sourceRevision: view.sourceRevision,
      generationRevision: metadata.generationRevision,
      policyRevision: metadata.policyRevision,
      readinessRevision: metadata.readinessRevision,
      materialRevision: metadata.materialRevision,
      jobHistoryRevision: metadata.jobHistoryRevision,
      libraryRoot: metadata.scope.libraryRoot,
      desiredAssignment: metadata.scope.desiredAssignment,
    });
    const payloadJson = JSON.stringify(payload);
    return this.#snapshot(this.db, async (trx) => {
      await lockBookIsbnWrite(trx);
      await lockAudiobookImportParents(trx, parsed.editionId);
      await lockCustomFormats(trx);
      await lockQualityProfileReferences(trx, [
        metadata.desired.assignment.qualityProfileId,
        metadata.resolvedProfileId,
      ]);
      if (metadata.desired.assignment.rootFolderId !== null) {
        const root = await trx
          .updateTable("root_folders")
          .set({ id: sql.ref("id") })
          .where("id", "=", metadata.desired.assignment.rootFolderId)
          .where("domain", "=", "audiobook")
          .returning("id")
          .executeTakeFirst();
        if (!root) throw conflict();
      }
      const assertExpected = async (admission?: AdmissionFence) => {
        notExpired();
        const current = await this.#metadata(parsed, authorizeRead, trx, admission);
        if (
          current.mode !== "desired" ||
          current.revision !== metadata.revision ||
          !current.canGenerate
        )
          throw conflict();
        await source.assertCurrent(trx);
        notExpired();
      };
      await assertExpected();
      await authorizeWrite(trx);
      await assertExpected();
      const previousJobs = await inspectAudiobookJobsForReadiness(trx, parsed.editionId);
      if (previousJobs.blockers.length) throw conflict();
      const idempotencyKey = `audiobook-desired-m4b:${parsed.editionId}:${parsed.representationId}:${view.reviewRevision}`;
      const job = await this.runtime.engine.enqueueInTransaction(trx, "audiobooks.m4b", payload, {
        resourceRef: `audiobook-edition:${parsed.editionId}`,
        idempotencyKey,
        maxAttempts: 1,
      });
      if (job.disposition !== "queued") throw conflict();
      const jobRow = await this.#queuedJob(trx, job.id, payloadJson, idempotencyKey);
      if (jobRow.resource_ref !== `audiobook-edition:${parsed.editionId}`) throw conflict();
      const admission: AdmissionFence = {
        jobId: job.id,
        payload: payloadJson,
        idempotencyKey,
        jobRevision: digest(jobRow),
        previousJobs,
        materialRevision: metadata.materialRevision,
        readinessRevision: metadata.readinessRevision,
      };
      await authorizeWrite(trx);
      await assertExpected(admission);
      const eventId = randomUUID(),
        eventTime = nowIso(),
        eventPayload = JSON.stringify({
          actorId: boundActor.userId,
          jobId: job.id,
          sourceRepresentationId: parsed.representationId,
          desiredRevision: metadata.desired.revision,
          reviewRevision: view.reviewRevision,
        });
      await trx
        .insertInto("events")
        .values({
          id: eventId,
          type: "audiobook.desired-generation.queued",
          occurred_at: eventTime,
          correlation_id: null,
          resource_ref: `audiobook-edition:${parsed.editionId}`,
          job_id: job.id,
          payload: eventPayload,
        })
        .execute();
      await authorizeWrite(trx);
      await assertExpected(admission);
      const event = await trx
        .selectFrom("events")
        .select("id")
        .where("id", "=", eventId)
        .where("type", "=", "audiobook.desired-generation.queued")
        .where("payload", "=", eventPayload)
        .where("job_id", "=", job.id)
        .where("resource_ref", "=", `audiobook-edition:${parsed.editionId}`)
        .where("correlation_id", "is", null)
        .where("occurred_at", "=", eventTime)
        .executeTakeFirst();
      if (!event) throw conflict();
      return AudiobookDesiredGenerationQueuedSchema.parse({
        version: 1,
        editionId: parsed.editionId,
        representationId: parsed.representationId,
        jobId: job.id,
        desiredRevision: metadata.desired.revision,
        reviewRevision: view.reviewRevision,
        disposition: "queued",
      });
    });
  }
}
