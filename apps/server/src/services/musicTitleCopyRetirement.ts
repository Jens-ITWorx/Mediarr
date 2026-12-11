import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import type { z } from "zod";
import {
  AppError,
  ErrorCode,
  musicTitleCopyAckSchema,
  musicTitleCopyRetirementPreviewSchema,
} from "@mediarr/contracts";
import { isPostgresDb, type Db } from "@mediarr/database";
import { EventLog, JobEngine, type DomainEvent, type JobContext } from "@mediarr/jobs";
import {
  StagedDerivationJournal,
  musicCopyReviewSchema,
  musicCopyKind,
  musicCopyVersionMatches,
  partialPathFor,
  readBoundedImportJournal,
  sourceContentSnapshot,
  verifyTargetContainment,
  stagedDerivationRetirementSchema,
} from "@mediarr/storage";
import {
  readMusicTitleCopyBindings,
  type CopyRuntime,
  type MusicTitleCopyTarget,
} from "./musicTitleCopy.js";
import {
  admitMusicTrackFileWrite,
  authorizeMusicTrackFileMutation,
  readMusicTrackFileEvidence,
} from "./musicTrackFiles.js";
import { musicTitleCopyRetirementJobSchema } from "./musicTitleCopyContracts.js";
export { musicTitleCopyRetirementJobSchema } from "./musicTitleCopyContracts.js";
import {
  createMusicRenditionStageOwnership,
  withMusicRenditionStageReview,
} from "./musicRenditionStageOwnership.js";

type Request = z.infer<typeof musicTitleCopyRetirementJobSchema>;
type ReviewInput = MusicTitleCopyTarget & { derivationId: string; expectedRevision: string };
const conflict = (reason = "Interrupted-copy evidence changed; refresh and review again") =>
  new AppError(ErrorCode.CONFLICT, reason, 409);
const journalForRead = (db: Db) =>
  new StagedDerivationJournal(db, {
    guardWrite: async () => {
      throw conflict();
    },
  });
const basename = (value: string) => path.basename(value.replaceAll("\\", "/"));
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function readRetirementBindings(db: Db, input: ReviewInput) {
  const row = await journalForRead(db).read(input.derivationId);
  const bindings = readMusicTitleCopyBindings(row.intent);
  const request = bindings.request;
  for (const key of ["albumId", "editionId", "trackId", "fileId"] as const)
    if (request[key] !== input[key]) throw conflict("Interruption does not match this track file");
  if (
    (request.version === 2 ? request.representationId : undefined) !== input.representationId ||
    (bindings.version === 2) !== (request.version === 2)
  )
    throw conflict("Interruption does not match this rendition file");
  return { row, bindings };
}

async function assertCurrentAdmin(db: Db, actorUserId: string) {
  const actor = await db
    .selectFrom("users")
    .select("id")
    .where("id", "=", actorUserId)
    .where("role", "=", "admin")
    .where("disabled_at", "is", null)
    .executeTakeFirst();
  if (!actor) throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
}

/** Preview uses persisted inventory only; filesystem proof belongs to the durable worker. */
export async function readMusicTitleCopyRetirementCandidate(
  db: Db,
  runtime: CopyRuntime,
  input: ReviewInput,
  ignoredJobId?: string
) {
  const { row, bindings } = await readRetirementBindings(db, input);
  const request = bindings.request;
  if (
    row.kind !== musicCopyKind(request.mode) ||
    row.id !== `flac-title-${request.token}` ||
    row.resource_ref !== `album:${input.albumId}` ||
    row.source_file_asset_id !== input.fileId
  )
    throw conflict();
  const review = musicCopyReviewSchema.parse(JSON.parse(row.intent).review);
  if (!musicCopyVersionMatches(review.version,request.mode)) throw conflict();
  const publicScope = {
    albumId: input.albumId,
    editionId: input.editionId,
    trackId: input.trackId,
    fileId: input.fileId,
  };
  const scope = {
    ...publicScope,
    ...(request.version === 2 ? { representationId: request.representationId } : {}),
  };
  const data = await readMusicTrackFileEvidence(db, runtime, scope, row.id);
  if (data.revision !== input.expectedRevision) throw conflict();
  let reason = data.reason;
  try {
    await authorizeMusicTrackFileMutation(
      db,
      runtime,
      input.actorUserId,
      false,
      "music.title-copy-retire"
    );
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    reason = error.message;
  }
  if (!data.root || !data.root.writable)
    reason ??= "Music library root is unavailable or read-only";
  if (
    !data.root ||
    bindings.containment.some(
      (witness, index) =>
        witness.rootPath !== path.resolve(data.root!.path) ||
        witness.targetPath !==
          path.resolve(
            [data.file.path, row.stage_path, partialPathFor(row.stage_path), row.target_path][
              index
            ]!
          )
    )
  )
    reason ??= "Recorded Music library containment requires review";
  if (
    review.source.identity.deviceId !== data.file.row.deviceId ||
    review.source.identity.inode !== data.file.row.inode ||
    review.source.identity.sizeBytes !== data.file.row.sizeBytes ||
    data.file.row.linkCount !== 1
  )
    reason ??= "Original inventory differs from the interrupted copy";
  if (
    !["planned", "copying", "copied", "mutating", "sealed", "needs_review"].includes(row.phase) ||
    row.active_source_file_asset_id !== input.fileId ||
    row.derived_file_asset_id !== null ||
    row.placement_plan_id !== null ||
    row.placement_plan !== null ||
    row.placement_receipt !== null ||
    row.retirement_evidence !== null
  )
    reason ??= "Only an unplaced interrupted copy can be retired";
  const prior = row.execution_job_id
    ? await db
        .selectFrom("jobs")
        .select("status")
        .where("id", "=", row.execution_job_id)
        .executeTakeFirst()
    : null;
  if (prior && !["failed", "cancelled"].includes(prior.status))
    reason ??= "The original copy job has not stopped";
  if (prior) {
    const exact = await db
      .selectFrom("jobs")
      .select("id")
      .where("id", "=", row.execution_job_id!)
      .where("type", "=", "music.title-copy")
      .where("resource_ref", "=", row.resource_ref)
      .where("payload", "=", JSON.stringify(request))
      .where("status", "in", ["failed", "cancelled"])
      .where("worker_id", "=", row.execution_owner)
      .where("execution_generation", "=", row.execution_generation)
      .where("lease_expires_at", "is", null)
      .where("finished_at", "is not", null)
      .executeTakeFirst();
    if (!exact) reason ??= "Original copy job history does not match its stopped execution";
  }
  let active = db
    .selectFrom("jobs")
    .select("id")
    .where("resource_ref", "=", row.resource_ref)
    .where("type", "in", [
      "music.title-copy",
      "music.title-copy-recover",
      "music.title-copy-retire",
    ])
    .where("status", "in", ["queued", "running"]);
  if (ignoredJobId) active = active.where("id", "!=", ignoredJobId);
  if (await active.limit(1).executeTakeFirst()) reason ??= "Another copy operation is still active";
  const { steps } = await readBoundedImportJournal(db, row.copy_plan_id);
  if (
    !row.created_identity &&
    (row.copy_receipt ||
      row.sealed_evidence ||
      steps.some(
        (step) =>
          step.state !== "pending" ||
          step.attempt !== 0 ||
          step.started_at ||
          step.finished_at ||
          step.error
      ))
  )
    reason ??= "A started copy without recorded object ownership requires review";
  const token = digest({
    version: request.version,
    scope,
    actorUserId: input.actorUserId,
    currentRevision: data.revision,
    id: row.id,
    revision: row.revision,
    intent: row.intent,
    created: row.created_identity,
    copied: row.copy_receipt,
    sealed: row.sealed_evidence,
    owner: row.execution_owner,
    jobId: row.execution_job_id,
    generation: row.execution_generation,
    executionToken: row.execution_token,
  });
  const dto = musicTitleCopyRetirementPreviewSchema.parse({
    ...publicScope,
    derivationId: row.id,
    expectedRevision: data.revision,
    revision: row.revision,
    status: reason ? "held" : "ready",
    reason,
    token: reason ? null : token,
    originalFileName: basename(data.file.path),
    originalRetained: true,
    retainsWorkingCopy: row.created_identity !== null,
    workingCopyFileName: row.created_identity !== null ? basename(row.stage_path) : null,
  });
  return { row, data, review, bindings, dto, token };
}

export async function getMusicTitleCopyRetirementPreview(
  db: Db,
  runtime: CopyRuntime,
  input: ReviewInput
) {
  const read = async (trx: Db) => {
    const { bindings } = await readRetirementBindings(trx, input);
    const work = async (tx: Db) =>
      (await readMusicTitleCopyRetirementCandidate(tx, runtime, input)).dto;
    if (bindings.request.version !== 2) return work(trx);
    return withMusicRenditionStageReview(
      trx,
      {
        request: bindings.request,
        purpose: "retirement",
        actorUserId: input.actorUserId,
        assertCurrent: (tx) => assertCurrentAdmin(tx, input.actorUserId),
      },
      work
    );
  };
  if (db.isTransaction) return read(db);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(read);
}

function assertReview(
  current: Awaited<ReturnType<typeof readMusicTitleCopyRetirementCandidate>>,
  input: Request
) {
  if (
    current.dto.status !== "ready" ||
    current.row.revision !== input.revision ||
    current.token !== input.token
  )
    throw conflict(current.dto.reason ?? undefined);
}
export async function queueMusicTitleCopyRetirement(
  db: Db,
  runtime: CopyRuntime,
  input: ReviewInput & { revision: number; token: string; correlationId: string }
) {
  const payload = musicTitleCopyRetirementJobSchema.parse({
    version: input.representationId !== undefined ? 2 : 1,
    albumId: input.albumId,
    editionId: input.editionId,
    trackId: input.trackId,
    fileId: input.fileId,
    actorUserId: input.actorUserId,
    derivationId: input.derivationId,
    expectedRevision: input.expectedRevision,
    revision: input.revision,
    token: input.token,
    ...(input.representationId !== undefined
      ? { kind: "music-rendition", representationId: input.representationId }
      : {}),
  });
  const original = payload.version === 2 ? await readRetirementBindings(db, input) : undefined;
  const ownedStage =
    original?.bindings.request.version === 2
      ? createMusicRenditionStageOwnership({
          request: original.bindings.request,
          owner: () => undefined,
          recovery: false,
          quiescent: "retirement",
          actorUserId: input.actorUserId,
          assertCurrent: (trx) =>
            authorizeMusicTrackFileMutation(
              trx,
              runtime,
              input.actorUserId,
              true,
              "music.title-copy-retire"
            ),
        })
      : undefined;
  const key = `music-title-copy-retire:${input.derivationId}:${input.revision}:${input.actorUserId}`;
  return admitMusicTrackFileWrite(
    db,
    input,
    async (trx) => {
      await authorizeMusicTrackFileMutation(
        trx,
        runtime,
        input.actorUserId,
        true,
        "music.title-copy-retire"
      );
      const existing = await trx
        .selectFrom("jobs")
        .select("id")
        .where("type", "=", "music.title-copy-retire")
        .where("idempotency_key", "=", key)
        .where("resource_ref", "=", `album:${input.albumId}`)
        .where("payload", "=", JSON.stringify(payload))
        .where("status", "in", ["queued", "running"])
        .where("cancel_requested", "=", 0)
        .executeTakeFirst();
      assertReview(
        await readMusicTitleCopyRetirementCandidate(trx, runtime, input, existing?.id),
        payload
      );
      const result = await new JobEngine(trx).enqueueWithOutcome(
        "music.title-copy-retire",
        payload,
        {
          resourceRef: `album:${input.albumId}`,
          correlationId: input.correlationId,
          idempotencyKey: key,
          maxAttempts: 1,
          timeoutMs: 15 * 60_000,
          workload: "import",
        }
      );
      const exact = await trx
        .selectFrom("jobs")
        .select("id")
        .where("id", "=", result.id)
        .where("type", "=", "music.title-copy-retire")
        .where("resource_ref", "=", `album:${input.albumId}`)
        .where("payload", "=", JSON.stringify(payload))
        .where("status", "in", ["queued", "running"])
        .where("cancel_requested", "=", 0)
        .executeTakeFirst();
      if (!exact) throw conflict("The previous retirement request is no longer active");
      await authorizeMusicTrackFileMutation(
        trx,
        runtime,
        input.actorUserId,
        true,
        "music.title-copy-retire"
      );
      assertReview(
        await readMusicTitleCopyRetirementCandidate(trx, runtime, input, result.id),
        payload
      );
      return musicTitleCopyAckSchema.parse({
        albumId: input.albumId,
        editionId: input.editionId,
        trackId: input.trackId,
        fileId: input.fileId,
        derivationId: input.derivationId,
        jobId: result.id,
        status: "queued",
        disposition: result.disposition,
      });
    },
    ownedStage ? { ownedStage } : { derivationId: input.derivationId }
  );
}

async function statOrAbsent(file: string) {
  try {
    return await lstat(file, { bigint: true });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && error.code === "ENOENT")
      return null;
    throw conflict("An interrupted-copy object cannot be inspected");
  }
}
const fileStamp = (stat: NonNullable<Awaited<ReturnType<typeof statOrAbsent>>>) => ({
  identity: {
    deviceId: String(stat.dev),
    inode: String(stat.ino),
    type: "file" as const,
    sizeBytes: Number(stat.size),
    linkCount: Number(stat.nlink),
  },
  mtimeNs: String(stat.mtimeNs),
  ctimeNs: String(stat.ctimeNs),
});

/** Retains private objects in place. No filesystem-write capability or native tool is used. */
export async function executeMusicTitleCopyRetirement(
  db: Db,
  runtime: CopyRuntime,
  job: JobContext
) {
  const input = musicTitleCopyRetirementJobSchema.parse(job.payload);
  if (!job.assertActive) throw conflict("Retirement requires a current durable job");
  let owner: { worker: string; generation: number } | undefined;
  const assertJob = async (trx: Db) => {
    job.signal.throwIfAborted();
    await job.assertActive!(trx);
    const current = await trx
      .selectFrom("jobs")
      .select(["worker_id", "execution_generation"])
      .where("id", "=", job.jobId)
      .where("type", "=", "music.title-copy-retire")
      .where("resource_ref", "=", `album:${input.albumId}`)
      .where("correlation_id", "=", job.correlationId)
      .where("payload", "=", JSON.stringify(input))
      .where("status", "=", "running")
      .where("cancel_requested", "=", 0)
      .executeTakeFirst();
    if (
      !current?.worker_id ||
      current.execution_generation < 1 ||
      (owner &&
        (owner.worker !== current.worker_id || owner.generation !== current.execution_generation))
    )
      throw conflict("Retirement job ownership changed");
    owner ??= { worker: current.worker_id, generation: current.execution_generation };
  };
  const current = async (trx: Db) => {
    await assertJob(trx);
    await authorizeMusicTrackFileMutation(
      trx,
      runtime,
      input.actorUserId,
      true,
      "music.title-copy-retire"
    );
    const candidate = await readMusicTitleCopyRetirementCandidate(trx, runtime, input, job.jobId);
    assertReview(candidate, input);
    await assertJob(trx);
    return candidate;
  };
  const originalIntent = input.version === 2 ? await readRetirementBindings(db, input) : undefined;
  const ownedStage =
    originalIntent?.bindings.request.version === 2
      ? createMusicRenditionStageOwnership({
          request: originalIntent.bindings.request,
          owner: () => undefined,
          recovery: false,
          retirement: true,
          assertCurrent: async (trx) => {
            await assertJob(trx);
            await authorizeMusicTrackFileMutation(
              trx,
              runtime,
              input.actorUserId,
              true,
              "music.title-copy-retire"
            );
            await assertJob(trx);
          },
        })
      : undefined;
  const admitted = <T>(trx: Db, work: (tx: Db) => Promise<T>) =>
    admitMusicTrackFileWrite(
      trx,
      input,
      work,
      ownedStage ? { ownedStage } : { derivationId: input.derivationId }
    );
  const initial = await admitted(db, current);
  const paths = [
    initial.data.file.path,
    initial.row.stage_path,
    partialPathFor(initial.row.stage_path),
    initial.row.target_path,
  ];
  const verifyRoots = async () => {
    job.signal.throwIfAborted();
    for (const witness of initial.bindings.containment)
      if (!(await verifyTargetContainment(witness)))
        throw conflict("Recorded library containment changed");
  };
  await verifyRoots();
  let snapshot: Awaited<ReturnType<typeof sourceContentSnapshot>>;
  try {
    snapshot = await sourceContentSnapshot(paths[0]!, initial.review.source.identity, job.signal);
  } catch {
    job.signal.throwIfAborted();
    throw conflict("Original bytes or identity changed after the interrupted review");
  }
  if (
    snapshot.sha256 !== initial.review.source.sha256 ||
    snapshot.mtimeNs !== initial.review.source.mtimeNs ||
    snapshot.ctimeNs !== initial.review.source.ctimeNs
  )
    throw conflict("Original bytes changed after review");
  const objects = await Promise.all(paths.map(statOrAbsent));
  const original = objects[0];
  if (!original?.isFile()) throw conflict("Original file is unavailable");
  if (objects[3]) throw conflict("The final copy path is occupied; placement requires review");
  const privateObjects = objects.slice(1, 3).filter((stat) => stat !== null);
  const created = initial.row.created_identity
    ? stagedDerivationRetirementSchema.shape.artifact
        .unwrap()
        .shape.identity.parse(JSON.parse(initial.row.created_identity))
    : null;
  if ((!created && privateObjects.length !== 0) || (created && privateObjects.length !== 1))
    throw conflict("Unknown, missing or multiple interrupted-copy objects require review");
  const artifactIndex = objects[1] ? 1 : 2;
  const artifact = created ? objects[artifactIndex]! : null;
  if (
    artifact &&
    (!artifact.isFile() ||
      artifact.isSymbolicLink() ||
      artifact.nlink !== 1n ||
      String(artifact.dev) !== created!.deviceId ||
      String(artifact.ino) !== created!.inode ||
      (String(artifact.dev) === snapshot.identity.deviceId &&
        String(artifact.ino) === snapshot.identity.inode))
  )
    throw conflict("Working copy no longer matches its exclusively created object");
  const originalStamp = {
    identity: snapshot.identity,
    mtimeNs: snapshot.mtimeNs,
    ctimeNs: snapshot.ctimeNs,
  };
  const nowOriginal = fileStamp(original);
  if (
    nowOriginal.mtimeNs !== originalStamp.mtimeNs ||
    nowOriginal.ctimeNs !== originalStamp.ctimeNs ||
    (Object.keys(snapshot.identity) as (keyof typeof snapshot.identity)[]).some(
      (key) => nowOriginal.identity[key] !== snapshot.identity[key]
    )
  )
    throw conflict("Original changed during retirement inspection");
  const stamps = objects.map((stat) => (stat ? fileStamp(stat) : null));
  const physical = async () => {
    await verifyRoots();
    for (const [index, file] of paths.entries()) {
      const stat = await statOrAbsent(file);
      if (
        (stat && (!stat.isFile() || stat.isSymbolicLink())) ||
        JSON.stringify(stat ? fileStamp(stat) : null) !== JSON.stringify(stamps[index])
      )
        throw conflict("An interrupted-copy object changed during retirement");
    }
  };
  let event: DomainEvent | undefined;
  await admitted(db, async (trx) => {
    const journal = new StagedDerivationJournal(trx, {
      ...(ownedStage
        ? {
            withWrite: <T>(tx: Db, derivationId: string, work: () => Promise<T>) => {
              if (derivationId !== input.derivationId) throw conflict();
              return admitted(tx, work);
            },
          }
        : {}),
      guardWrite: async (tx) => {
        await admitted(tx, current);
        await physical();
      },
    });
    await journal.retireUnplaced(
      input.derivationId,
      input.revision,
      {
        version: 1,
        actorUserId: input.actorUserId,
        original: { ...snapshot.identity, sha256: snapshot.sha256 },
        artifact: artifact
          ? { path: paths[artifactIndex], identity: fileStamp(artifact).identity }
          : null,
      },
      async (tx) => {
        event = await new EventLog(tx).append("music.title-copy-retired", {
          resourceRef: `album:${input.albumId}`,
          jobId: job.jobId,
          correlationId: job.correlationId,
          payload: {
            albumId: input.albumId,
            editionId: input.editionId,
            trackId: input.trackId,
            originalFileId: input.fileId,
            derivationId: input.derivationId,
            actorUserId: input.actorUserId,
            ...(input.version === 2 ? { representationId: input.representationId } : {}),
            originalRetained: true,
            workingCopyRetained: !!artifact,
            retainedBytes: artifact ? Number(artifact.size) : 0,
          },
        });
      }
    );
  });
  if (event) await runtime.events.publishCommitted(event).catch(() => {});
  return {
    derivationId: input.derivationId,
    originalRetained: true,
    workingCopyRetained: !!artifact,
    retainedBytes: artifact ? Number(artifact.size) : 0,
  };
}
