import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash, randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { sql, type Db } from "@mediarr/database";
import { assertCapability, EffectCapabilityError } from "@mediarr/effects";
import { EventLog, type DomainEvent, type JobContext } from "@mediarr/jobs";
import {
  assertMusicImportExecution,
  assertMusicQualityPolicy,
  assertUntouchedMusicImportPlan,
  claimMusicImportExecution,
  fulfillMusicImport,
  MusicFulfillmentConflict,
  releaseUntouchedMusicImportExecution,
  verifyMusicImportTarget,
  type MusicImportExecutionOwner,
} from "@mediarr/soulseek";
import {
  ImportExecutor,
  isWithin,
  lstatSourceIdentity,
  partialPathFor,
  realPathAllowingMissing,
  sameSourceObject,
  sourceContentSnapshot,
  statIdentity,
  verifyTargetContainment,
} from "@mediarr/storage";
import type { Runtime } from "./runtime.js";
import {
  publicFileName,
  publicLabel,
  readMusicImportReviewContext,
} from "./musicImportRecovery.js";

export interface MusicContinuationRuntime {
  authorizeDatabaseMutation: Runtime["authorizeDatabaseMutation"];
  effectBroker: Pick<Runtime["effectBroker"], "authorize">;
  soulseek: Pick<Runtime["soulseek"], "musicLibraryRoot" | "importPathMapper">;
  engine: Pick<Runtime["engine"], "enqueueWithOutcome">;
  events: Pick<Runtime["events"], "publishCommitted">;
  /** Partial takeover (ledger #218): destination and pinned-track checks before any effect. */
  verifyTarget?: (targetPath: string) => Promise<boolean>;
  verifyImportResources?: (resourceRefs: string[]) => Promise<boolean>;
}
export const musicContinuationPayload = z
  .object({
    transferId: z.string().uuid(),
    planId: z.string().uuid(),
    actorUserId: z.string().uuid(),
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
type Request = z.infer<typeof musicContinuationPayload>;
type Identity = Omit<Request, "expectedRevision">;
type Context = Awaited<ReturnType<typeof readMusicImportReviewContext>>;
const conflict = () =>
  new MusicFulfillmentConflict("Music continuation evidence changed; refresh and review again");
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function authority(db: Db, runtime: MusicContinuationRuntime, actorUserId: string) {
  const actor = await db
    .selectFrom("users")
    .select(["role", "disabled_at"])
    .where("id", "=", actorUserId)
    .executeTakeFirst();
  if (!actor || actor.role !== "admin" || actor.disabled_at)
    throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
  const capability = await runtime.authorizeDatabaseMutation(db, "music.import.fulfill");
  assertCapability(capability, "DB_MUTATE", "music.import.fulfill");
  return capability;
}

async function writeCapability(runtime: MusicContinuationRuntime) {
  const grant = await runtime.effectBroker.authorize("FILESYSTEM_WRITE", "import.execute");
  assertCapability(grant.granted ? grant.capability : null, "FILESYSTEM_WRITE", "import.execute");
  return grant.granted ? grant.capability : null;
}

async function context(db: Db, runtime: MusicContinuationRuntime, input: Identity) {
  const value = await readMusicImportReviewContext(
    db,
    runtime.soulseek.musicLibraryRoot,
    input.transferId,
    input.planId
  );
  await assertMusicQualityPolicy(db, value.payload.binding, value.envelope.qualityPolicy);
  if (
    value.transfer.state !== "needs_review" ||
    value.intent.status !== "pending" ||
    value.intent.file_asset_id !== null ||
    value.intent.completed_at !== null ||
    value.plan.id !== input.planId ||
    value.plan.files.length !== 1 ||
    !value.file ||
    value.file.sourcePath !== value.payload.source ||
    value.file.targetPath !== value.payload.fulfillment.file ||
    !isWithin(path.resolve(runtime.soulseek.musicLibraryRoot), path.resolve(value.file.targetPath))
  )
    throw conflict();
  const mapping = await db
    .selectFrom("track_file_mappings")
    .select("track_id")
    .where("track_id", "=", value.intent.track_id)
    .executeTakeFirst();
  const asset = await db
    .selectFrom("file_assets")
    .select("id")
    .where("path", "=", value.file.targetPath)
    .executeTakeFirst();
  const owner = await db
    .selectFrom("ownership_claims")
    .select("id")
    .where("path", "=", value.file.targetPath)
    .where("owner_kind", "=", "library")
    .where("active", "=", 1)
    .executeTakeFirst();
  if (mapping || asset || owner) throw conflict();
  return value;
}

function untouched(value: Context, planId: string) {
  if (
    value.intent.execution_token !== null ||
    value.intent.execution_owner !== null ||
    value.intent.execution_phase !== null
  )
    throw conflict();
  assertUntouchedMusicImportPlan(planId, value.payload, {
    journal: value.journal,
    steps: value.steps,
  });
}

// Execution may advance status/receipts, but never rewrite the reviewed binding or operation plan.
function immutableRevision(value: Context) {
  return hash({
    transfer: value.transfer,
    payload: value.intent.payload,
    edition: value.intent.edition_id,
    track: value.intent.track_id,
    plan: value.journal.plan,
    count: value.journal.op_count,
    correlation: value.journal.correlation_id,
    steps: value.steps.map((step) => {
      const expected = JSON.parse(step.expected) as Record<string, unknown>;
      delete expected.targetReceipt;
      return {
        id: step.id,
        index: step.step_index,
        kind: step.kind,
        source: step.source_path,
        target: step.target_path,
        expected,
      };
    }),
  });
}
const databaseRevision = (value: Context) =>
  hash({
    transfer: value.transfer,
    intent: value.intent,
    journal: value.journal,
    steps: value.steps,
  });

async function sourceBoundary(runtime: MusicContinuationRuntime, value: Context) {
  const mapper = await runtime.soulseek.importPathMapper();
  const batch = await mapper?.toContainedRelative(value.transfer.completed_path!);
  const source = value.file!.sourcePath;
  if (!batch || !isWithin(batch, source) || path.resolve(batch) === path.resolve(source))
    throw conflict();
  const parent = await realpath(path.dirname(source));
  if (
    !isWithin(batch, parent) ||
    path.resolve(parent, path.basename(source)) !== path.resolve(source)
  )
    throw conflict();
  if (!(await verifyTargetContainment(value.payload.containment))) throw conflict();
  const volumeRoot = await realpath(value.plan.targetVolumeRoot);
  const volume = await statIdentity(volumeRoot);
  if (
    !(await lstat(volumeRoot)).isDirectory() ||
    volume.deviceId !== value.file!.targetDevice ||
    !isWithin(volumeRoot, await realPathAllowingMissing(value.file!.targetPath))
  )
    throw conflict();
  return { batch, parent, volumeRoot, volumeDevice: volume.deviceId, volumeInode: volume.inode };
}

async function assertAbsent(file: string) {
  try {
    await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw conflict();
  }
  throw conflict();
}

async function inspect(db: Db, runtime: MusicContinuationRuntime, input: Identity) {
  await authority(db, runtime, input.actorUserId);
  await writeCapability(runtime);
  const value = await context(db, runtime, input);
  untouched(value, input.planId);
  const boundary = await sourceBoundary(runtime, value);
  const file = value.file!;
  await assertAbsent(file.targetPath);
  await assertAbsent(partialPathFor(file.targetPath));
  const source = await sourceContentSnapshot(file.sourcePath, {
    deviceId: file.sourceDevice,
    inode: file.sourceInode,
    type: "file",
    sizeBytes: file.sizeBytes,
    ...(file.sourceLinkCount === undefined ? {} : { linkCount: file.sourceLinkCount }),
  });
  if (source.sha256 !== file.sourceContentSha256) throw conflict();
  if (JSON.stringify(await sourceBoundary(runtime, value)) !== JSON.stringify(boundary))
    throw conflict();
  const current = await context(db, runtime, input);
  if (databaseRevision(current) !== databaseRevision(value)) throw conflict();
  await authority(db, runtime, input.actorUserId);
  return {
    value,
    boundary,
    source,
    databaseRevision: databaseRevision(value),
    immutableRevision: immutableRevision(value),
    revision: hash({
      database: databaseRevision(value),
      root: path.resolve(runtime.soulseek.musicLibraryRoot),
      boundary,
      source,
    }),
  };
}

async function sourceStillReviewed(reviewed: Awaited<ReturnType<typeof inspect>>) {
  const file = reviewed.value.file!;
  const expected = reviewed.source.identity;
  let current: Awaited<ReturnType<typeof lstatSourceIdentity>> | null;
  try {
    current = await lstatSourceIdentity(file.sourcePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    current = null;
  }
  if (current && sameSourceObject(current, expected)) return true;
  // A same-device move consumes its source; a hardlink adds exactly the intended directory entry.
  // Neither exception allows a different object or an extra, unreviewed source link.
  if (!current && file.strategy === "move" && !file.crossDevice)
    return sameSourceObject(await lstatSourceIdentity(file.targetPath), expected);
  if (
    current &&
    file.strategy === "hardlink" &&
    expected.linkCount !== undefined &&
    sameSourceObject(current, { ...expected, linkCount: expected.linkCount + 1 })
  )
    return sameSourceObject(await lstatSourceIdentity(file.targetPath), current);
  return false;
}

export async function reviewMusicImportContinuation(
  db: Db,
  runtime: MusicContinuationRuntime,
  input: Identity
) {
  const { value, revision } = await inspect(db, runtime, input).catch((error: unknown) => {
    if (error instanceof AppError || error instanceof EffectCapabilityError) throw error;
    throw conflict();
  });
  return {
    transferId: input.transferId,
    planId: input.planId,
    revision,
    eligible: true as const,
    trackTitle: publicLabel(value.track.title, 4096),
    fileName: publicFileName(value.file!.targetPath),
    sizeBytes: value.file!.sizeBytes,
    strategy: value.file!.strategy,
    transferState: "needs_review" as const,
  };
}

export async function enqueueMusicImportContinuation(
  db: Db,
  runtime: MusicContinuationRuntime,
  input: Request & { correlationId: string }
) {
  const reviewed = await reviewMusicImportContinuation(db, runtime, input);
  if (reviewed.revision !== input.expectedRevision) throw conflict();
  const payload = musicContinuationPayload.parse({
    transferId: input.transferId,
    planId: input.planId,
    actorUserId: input.actorUserId,
    expectedRevision: input.expectedRevision,
  });
  const queued = await runtime.engine.enqueueWithOutcome("music.import-continue", payload, {
    idempotencyKey: `music-import-continue:${input.planId}`,
    maxAttempts: 1,
    workload: "import",
    resourceRef: `soulseek:${input.transferId}`,
    correlationId: input.correlationId,
  });
  const stored = await db
    .selectFrom("jobs")
    .select("payload")
    .where("id", "=", queued.id)
    .executeTakeFirstOrThrow();
  if (stored.payload !== JSON.stringify(payload)) throw conflict();
  return {
    transferId: input.transferId,
    planId: input.planId,
    jobId: queued.id,
    status: "queued" as const,
  };
}

async function lockReview(db: Db, input: Identity) {
  await db
    .updateTable("soulseek_transfers")
    .set({ state: sql.ref("state") })
    .where("id", "=", input.transferId)
    .execute();
  await db
    .updateTable("import_plans")
    .set({ status: sql.ref("status") })
    .where("id", "=", input.planId)
    .execute();
  await db
    .updateTable("file_operations")
    .set({ state: sql.ref("state") })
    .where("plan_id", "=", input.planId)
    .execute();
}

/** Only the original, wholly untouched journal. No download, discovery, probing or replanning. */
export async function continueMusicImport(
  db: Db,
  runtime: MusicContinuationRuntime,
  job: JobContext
) {
  try {
    return await executeContinuation(db, runtime, job);
  } catch (error) {
    if (error instanceof AppError || error instanceof EffectCapabilityError) throw error;
    throw conflict();
  }
}

async function executeContinuation(db: Db, runtime: MusicContinuationRuntime, job: JobContext) {
  const input = musicContinuationPayload.parse(job.payload);
  const assertActive = async (trx?: Db) => {
    if (!job.assertActive || job.signal.aborted) throw conflict();
    await job.assertActive(trx);
    await authority(trx ?? db, runtime, input.actorUserId);
  };
  await assertActive();
  const reviewed = await inspect(db, runtime, input);
  if (reviewed.revision !== input.expectedRevision) throw conflict();
  const owner: MusicImportExecutionOwner = {
    token: randomUUID(),
    ownerId: `job:${job.jobId}`,
    phase: "physical",
  };
  await claimMusicImportExecution(db, input.planId, owner, async (trx) => {
    await assertActive(trx);
    await lockReview(trx, input);
    const value = await context(trx, runtime, input);
    untouched(value, input.planId);
    if (databaseRevision(value) !== reviewed.databaseRevision) throw conflict();
  });
  let completed = false;
  let event: DomainEvent | undefined;
  const authorizeMutate = (trx = db) => authority(trx, runtime, input.actorUserId);
  const importAuthority = {
    authorizeMutate,
    assertActive: () => assertActive(),
    assertTransactionActive: assertActive,
  };
  const checkImmutable = async (trx: Db) => {
    const value = await context(trx, runtime, input);
    if (immutableRevision(value) !== reviewed.immutableRevision) throw conflict();
  };
  try {
    // Partial scope is checked before the first physical step; a refusal releases the untouched claim.
    if (
      (runtime.verifyImportResources &&
        !(await runtime.verifyImportResources([
          `track:${reviewed.value.payload.fulfillment.trackId}`,
        ]))) ||
      (runtime.verifyTarget &&
        !(await runtime.verifyTarget(reviewed.value.payload.fulfillment.file)))
    )
      throw conflict();
    const executor = new ImportExecutor(db, {
      signal: job.signal,
      anchorMoveParents: true,
      requireFreshArtifacts: true,
      guardJournalWrite: async (trx) => {
        await assertMusicImportExecution(trx, input.planId, owner);
        await assertActive(trx);
        await lockReview(trx, input);
        await checkImmutable(trx);
      },
      authorizeWrite: async () => {
        await assertActive();
        await assertMusicImportExecution(db, input.planId, owner);
        return writeCapability(runtime);
      },
      verifyTarget: async (destination: string) => {
        try {
          await assertActive();
          await writeCapability(runtime);
          if (runtime.verifyTarget && !(await runtime.verifyTarget(destination))) return false;
          await checkImmutable(db);
          if (!(await sourceStillReviewed(reviewed))) return false;
          if (
            JSON.stringify(await sourceBoundary(runtime, reviewed.value)) !==
            JSON.stringify(reviewed.boundary)
          )
            return false;
          return verifyMusicImportTarget(
            db,
            input.planId,
            reviewed.value.payload,
            importAuthority,
            owner
          );
        } catch {
          return false;
        }
      },
    });
    const result = await executor.execute(input.planId);
    if (result.status !== "completed") throw conflict();
    await fulfillMusicImport(
      db,
      input.planId,
      input.transferId,
      reviewed.value.transfer.album_identity_id,
      runtime.soulseek.musicLibraryRoot,
      importAuthority,
      reviewed.value.payload.binding,
      {
        admit: async (trx) => {
          await assertMusicImportExecution(trx, input.planId, owner);
          await lockReview(trx, input);
          await checkImmutable(trx);
        },
        completed: async (trx, fileAssetId) => {
          event = await new EventLog(trx).append("music.import.continued", {
            resourceRef: `album:${reviewed.value.transfer.album_identity_id}`,
            correlationId: job.correlationId,
            payload: {
              transferId: input.transferId,
              planId: input.planId,
              actorUserId: input.actorUserId,
              reviewedRevision: input.expectedRevision,
              fileAssetId,
              jobId: job.jobId,
            },
          });
        },
      }
    );
    completed = true;
    if (event) await runtime.events.publishCommitted(event).catch(() => undefined);
    return {
      transferId: input.transferId,
      planId: input.planId,
      status: "completed" as const,
      transferState: "needs_review" as const,
    };
  } finally {
    if (!completed) {
      // No worker takeover: release only after this executor has fully unwound and touched no step.
      await releaseUntouchedMusicImportExecution(db, input.planId, owner, async (trx) => {
        await assertActive(trx);
      }).catch(() => undefined);
    }
  }
}
