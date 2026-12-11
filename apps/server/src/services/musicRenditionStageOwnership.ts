import { applicationMessage } from "@mediarr/contracts/api-messages";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import type { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import type { MusicRepresentationFileWriteScope } from "@mediarr/domain";
import {
  StagedDerivationJournal,
  musicCopyKind,
  musicCopyReviewSchema,
  musicCopyVersionMatches,
  partialPathFor,
  readMusicReceiptChain,
  type DerivationExecutionOwner,
} from "@mediarr/storage";
import {
  musicTitleCopyBindingsSchema,
  musicTitleCopyJobSchema,
  musicTitleCopyRecoveryJobSchema,
  musicTitleCopyRetirementJobSchema,
  proposedMusicTagCopyName,
} from "./musicTitleCopyContracts.js";

type Request = Extract<z.infer<typeof musicTitleCopyJobSchema>, { version: 2 }>;
type Row = Awaited<ReturnType<StagedDerivationJournal["read"]>>;
const reviewAdmissions = new WeakMap<Db, string>();
const scopeKey = (scope: MusicRepresentationFileWriteScope) =>
  JSON.stringify([
    scope.albumId,
    scope.editionId,
    scope.representationId,
    scope.trackId,
    scope.fileAssetId,
  ]);
/** Evidence-only frame. This is intentionally not a Domain file-write admission. */
export function hasMusicRenditionStageReviewAdmission(
  db: Db,
  scope: MusicRepresentationFileWriteScope
) {
  return db.isTransaction && reviewAdmissions.get(db) === scopeKey(scope);
}
const conflict = () =>
  new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.rendition_derivation_ownership_changed_11a5ceb78d"), 409);
const equal = isDeepStrictEqual;
const transitions: Record<string, readonly string[]> = {
  planned: ["planned", "copying", "needs_review"],
  copying: ["copying", "copied", "needs_review"],
  copied: ["copied", "mutating", "needs_review"],
  mutating: ["mutating", "sealed", "needs_review"],
  sealed: ["sealed", "placing", "needs_review"],
  placing: ["placing", "metadata_pending", "needs_review"],
  metadata_pending: ["metadata_pending", "completed", "needs_review"],
  needs_review: ["needs_review", "metadata_pending"],
};

export async function assertStoppedMusicRenditionExecution(db: Db, row: Row, request: Request) {
  if (
    !row.execution_job_id ||
    !row.execution_owner ||
    !row.execution_token ||
    !row.execution_generation ||
    row.execution_generation < 1
  )
    throw conflict();
  const payload = sql.ref("payload");
  const bytes = isPostgresDb(db)
    ? sql`octet_length(${payload})`
    : sql`length(cast(${payload} as blob))`;
  const job = await db
    .selectFrom("jobs")
    .select([
      "type",
      "resource_ref",
      "status",
      "worker_id",
      "execution_generation",
      "lease_expires_at",
      "finished_at",
      sql<string | null>`case when ${bytes} <= 64000 then payload else null end`.as("payload"),
    ])
    .where("id", "=", row.execution_job_id)
    .executeTakeFirst();
  if (
    !job ||
    !["succeeded", "failed", "cancelled"].includes(job.status) ||
    job.resource_ref !== row.resource_ref ||
    job.worker_id !== row.execution_owner ||
    job.execution_generation !== row.execution_generation ||
    job.lease_expires_at !== null ||
    !job.finished_at ||
    !job.payload
  )
    throw conflict();
  if (job.type === "music.title-copy") {
    if (!equal(musicTitleCopyJobSchema.parse(JSON.parse(job.payload)), request)) throw conflict();
  } else if (job.type === "music.title-copy-recover") {
    const recovered = musicTitleCopyRecoveryJobSchema.parse(JSON.parse(job.payload));
    const { derivationId, revision, ...original } = recovered;
    if (derivationId !== row.id || revision >= row.revision || !equal(original, request))
      throw conflict();
  } else throw conflict();
}

/** Server-owned validator, not a caller-provided derivation ID or effect capability. */
export function createMusicRenditionStageOwnership(options: {
  request: Request;
  assertCurrent: (trx: Db) => Promise<void>;
  owner: () => DerivationExecutionOwner | undefined;
  recovery: boolean;
  quiescent?: "recovery" | "retirement";
  retirement?: boolean;
  actorUserId?: string;
}) {
  const request = musicTitleCopyJobSchema.parse(options.request);
  if (request.version !== 2) throw conflict();
  const id = `flac-title-${request.token}`;
  const frames = new WeakMap<Db, (Row | null)[]>();
  return {
    async assertOwnedDerivation(trx: Db, activeIds: readonly string[], when: "before" | "after") {
      if (!trx.isTransaction || activeIds.length > 1 || activeIds.some((value) => value !== id))
        throw conflict();
      await options.assertCurrent(trx);
      const owner = options.owner();
      if (!owner && !options.quiescent && !options.retirement) throw conflict();
      const exists = await trx
        .selectFrom("staged_derivations")
        .select("id")
        .where("id", "=", id)
        .executeTakeFirst();
      const row = exists
        ? await new StagedDerivationJournal(trx, {
            guardWrite: async () => {
              throw conflict();
            },
          }).read(id)
        : null;
      const stack = frames.get(trx) ?? [];
      if (when === "before") {
        stack.push(row ? structuredClone(row) : null);
        frames.set(trx, stack);
      }
      const before = when === "before" ? stack.at(-1) : stack.pop();
      if (when === "after" && !stack.length) frames.delete(trx);
      if (when === "after" && before === undefined) throw conflict();
      if (!row) {
        if (
          activeIds.length ||
          options.recovery ||
          options.quiescent ||
          options.retirement ||
          (when === "after" && before !== null)
        )
          throw conflict();
        return;
      }
      const cell = sql.ref("path");
      const bytes = isPostgresDb(trx)
        ? sql`octet_length(${cell})`
        : sql`length(cast(${cell} as blob))`;
      const source = await trx
        .selectFrom("file_assets")
        .select("path")
        .where("id", "=", request.fileId)
        .where(bytes, "<=", 8192)
        .executeTakeFirst();
      if (!source) throw conflict();
      const stage = path.join(
        path.dirname(source.path),
        `.mediarr-${id}${request.mode === "mp3-tags" ? ".mp3" : ".flac"}`
      );
      const target = path.join(
        path.dirname(source.path),
        proposedMusicTagCopyName(path.basename(source.path), request.token)
      );
      const frozen = JSON.parse(row.intent);
      const bindings = musicTitleCopyBindingsSchema.parse(frozen.bindings);
      const review = musicCopyReviewSchema.parse(frozen.review);
      if (
        bindings.version !== 2 ||
        !equal(bindings.request, request) ||
        row.kind !== musicCopyKind(request.mode) ||
        row.source_file_asset_id !== request.fileId ||
        row.resource_ref !== `album:${request.albumId}` ||
        row.request_key !== id ||
        row.stage_path !== stage ||
        row.target_path !== target ||
        !musicCopyVersionMatches(review.version, request.mode) ||
        review.source.sha256 !== bindings.origin.sourceReceipt.sha256 ||
        !equal(
          bindings.containment.map((value) => value.targetPath),
          [source.path, stage, partialPathFor(stage), target].map((value) => path.resolve(value))
        )
      )
        throw conflict();
      if (options.quiescent) {
        const phases =
          options.quiescent === "recovery"
            ? ["placing", "metadata_pending", "needs_review"]
            : ["planned", "copying", "copied", "mutating", "sealed", "needs_review"];
        if (!phases.includes(row.phase)) throw conflict();
        const payload = sql.ref("payload");
        const payloadBytes = isPostgresDb(trx)
          ? sql`octet_length(${payload})`
          : sql`length(cast(${payload} as blob))`;
        const activeJobs = await trx
          .selectFrom("jobs")
          .select(["type", "status", "payload"])
          .where("resource_ref", "=", row.resource_ref)
          .where("type", "in", [
            "music.title-copy",
            "music.title-copy-recover",
            "music.title-copy-retire",
          ])
          .where("status", "in", ["queued", "running"])
          .where(payloadBytes, "<=", 64000)
          .limit(65)
          .execute();
        const count = await trx
          .selectFrom("jobs")
          .select((eb) => eb.fn.countAll<number>().as("total"))
          .where("resource_ref", "=", row.resource_ref)
          .where("type", "in", [
            "music.title-copy",
            "music.title-copy-recover",
            "music.title-copy-retire",
          ])
          .where("status", "in", ["queued", "running"])
          .executeTakeFirstOrThrow();
        if (Number(count.total) !== activeJobs.length || activeJobs.length > 64) throw conflict();
        for (const active of activeJobs) {
          const parsed =
            active.type === "music.title-copy"
              ? musicTitleCopyJobSchema.parse(JSON.parse(active.payload))
              : active.type === "music.title-copy-recover"
                ? musicTitleCopyRecoveryJobSchema.parse(JSON.parse(active.payload))
                : musicTitleCopyRetirementJobSchema.parse(JSON.parse(active.payload));
          if (parsed.fileId !== request.fileId) continue;
          const expected =
            options.quiescent === "recovery"
              ? "music.title-copy-recover"
              : "music.title-copy-retire";
          if (
            active.type !== expected ||
            active.status !== "queued" ||
            parsed.version !== 2 ||
            parsed.albumId !== request.albumId ||
            parsed.editionId !== request.editionId ||
            parsed.representationId !== request.representationId ||
            parsed.trackId !== request.trackId ||
            parsed.actorUserId !== (options.actorUserId ?? request.actorUserId) ||
            !("derivationId" in parsed) ||
            parsed.derivationId !== id ||
            !("revision" in parsed) ||
            parsed.revision !== row.revision
          )
            throw conflict();
        }
        if (when === "after" && (!before || !equal(row, before))) throw conflict();
      }
      const chain = await readMusicReceiptChain(trx, request.fileId, {
        scope: {
          version: 2,
          albumId: request.albumId,
          editionId: request.editionId,
          representationId: request.representationId,
          trackId: request.trackId,
        },
      });
      if (
        !chain ||
        chain.currentPath !== source.path ||
        !equal(chain.receipt, bindings.origin.sourceReceipt) ||
        !equal(bindings.origin.receiptChain, {
          version: 2,
          importPlanId: chain.importPlanId,
          importDigest: chain.importDigest,
          predecessorPlanId: chain.predecessorPlanId,
          predecessorDigest: chain.predecessorDigest,
          chainDigest: chain.chainDigest,
        })
      )
        throw conflict();
      const matchesOwner =
        owner &&
        row.execution_job_id === owner.jobId &&
        row.execution_owner === owner.owner &&
        row.execution_token === owner.token &&
        row.execution_generation === owner.generation;
      const unclaimed =
        row.phase === "planned" &&
        row.execution_job_id === null &&
        row.execution_owner === null &&
        row.execution_token === null &&
        row.execution_generation === null;
      const terminal = row.phase === "completed" || row.phase === "cancelled";
      if (terminal) {
        if (
          when !== "after" ||
          !before ||
          (row.phase === "completed" ? before.phase !== "metadata_pending" : !options.retirement) ||
          row.active_source_file_asset_id !== null ||
          (row.phase === "completed"
            ? row.derived_file_asset_id === null || row.derived_file_asset_id === request.fileId
            : row.derived_file_asset_id !== null || row.retirement_evidence === null) ||
          row.execution_job_id !== null ||
          row.execution_owner !== null ||
          row.execution_token !== null ||
          row.execution_generation !== null ||
          activeIds.length
        )
          throw conflict();
      } else {
        if (row.active_source_file_asset_id !== request.fileId || !equal(activeIds, [id]))
          throw conflict();
        if (
          !matchesOwner &&
          !(
            unclaimed &&
            (!options.recovery || options.quiescent === "retirement" || options.retirement)
          )
        ) {
          if (
            !(options.recovery || options.quiescent || options.retirement) ||
            (!(options.retirement || options.quiescent === "retirement") &&
              (!["placing", "metadata_pending", "needs_review"].includes(row.phase) ||
                !row.sealed_evidence ||
                !row.placement_plan)) ||
            !row.execution_job_id
          )
            throw conflict();
          await assertStoppedMusicRenditionExecution(trx, row, request);
          if (when === "after" && before && !equal(row, before)) throw conflict();
        }
      }
      if (when === "after") {
        if (before) {
          for (const key of [
            "id",
            "kind",
            "resource_ref",
            "request_key",
            "source_file_asset_id",
            "copy_plan_id",
            "stage_path",
            "target_path",
            "intent",
            "created_at",
          ] as const)
            if (row[key] !== before[key]) throw conflict();
          if (
            row.revision < before.revision ||
            row.revision > before.revision + 1 ||
            !(
              transitions[before.phase]?.includes(row.phase) ||
              (options.retirement && row.phase === "cancelled")
            )
          )
            throw conflict();
          if (row.revision === before.revision && !equal(row, before)) throw conflict();
        } else if (row.phase !== "planned" || row.revision !== 0 || !unclaimed) throw conflict();
      }
      await options.assertCurrent(trx);
    },
  };
}

export async function withMusicRenditionStageReview<T>(
  db: Db,
  options: {
    request: Request;
    purpose: "recovery" | "retirement";
    actorUserId: string;
    assertCurrent: (trx: Db) => Promise<void>;
  },
  work: (trx: Db) => Promise<T>
) {
  if (!db.isTransaction || reviewAdmissions.has(db)) throw conflict();
  const validator = createMusicRenditionStageOwnership({
    request: options.request,
    owner: () => undefined,
    recovery: options.purpose === "recovery",
    quiescent: options.purpose,
    actorUserId: options.actorUserId,
    assertCurrent: options.assertCurrent,
  });
  const active = async () =>
    (
      await db
        .selectFrom("staged_derivations")
        .select("id")
        .where("active_source_file_asset_id", "=", options.request.fileId)
        .orderBy("id")
        .limit(2)
        .execute()
    ).map((row) => row.id);
  await validator.assertOwnedDerivation(db, await active(), "before");
  reviewAdmissions.set(
    db,
    scopeKey({
      albumId: options.request.albumId,
      editionId: options.request.editionId,
      representationId: options.request.representationId,
      trackId: options.request.trackId,
      fileAssetId: options.request.fileId,
    })
  );
  try {
    const result = await work(db);
    await validator.assertOwnedDerivation(db, await active(), "after");
    return result;
  } finally {
    reviewAdmissions.delete(db);
  }
}
