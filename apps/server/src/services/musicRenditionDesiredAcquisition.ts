import { applicationMessage } from "@mediarr/contracts/api-messages";
import { z } from "zod";
import { AppError, ErrorCode, musicRenditionAcquisitionTargetSchema } from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { AcquisitionExclusionRepository, withMusicRepresentationWrite } from "@mediarr/domain";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import { EventLog, type DomainEvent, type JobContext, type JobEngine } from "@mediarr/jobs";
import {
  assertFreshMusicDesiredRenditionBinding,
  captureMusicDesiredRenditionBinding,
  type MusicDesiredRenditionBinding,
} from "@mediarr/soulseek";
import { captureMusicRenditionBinding } from "@mediarr/soulseek";
import type { SoulseekService } from "./soulseek.js";

const targetSchema = musicRenditionAcquisitionTargetSchema;
const revision = z.string().regex(/^[a-f0-9]{64}$/);
export const musicRenditionDesiredAcquisitionPayload = z.strictObject({
  version: z.literal(2),
  actorUserId: z.string().uuid(),
  target: targetSchema,
  trackId: z.string().uuid(),
  expectedPreparedRevision: revision,
  expectedDesiredRevision: revision,
});
type Payload = z.infer<typeof musicRenditionDesiredAcquisitionPayload>;

export interface MusicRenditionDesiredAcquisitionRuntime {
  authorizeDatabaseMutation: (db: Db, operation: string) => Promise<EffectCapability | null>;
  authorizeAcquisition: (db: Db) => Promise<EffectCapability | null>;
  soulseek: Pick<SoulseekService, "acquireDesiredRendition" | "verifyDesiredRenditionAcquisition">;
  engine: Pick<JobEngine, "enqueueInTransaction">;
  events: Pick<EventLog, "publishCommitted">;
}

const type = "music.rendition.desired.acquire";
const resource = (input: Payload) => `music-rendition-desired:${input.target.representationId}`;
const idempotencyKey = (input: Payload) =>
  `${resource(input)}:${input.trackId}:${input.expectedPreparedRevision}:${input.expectedDesiredRevision}`;
const scope = (input: Payload) => ({
  albumId: input.target.albumIdentityId,
  editionId: input.target.editionId,
  representationId: input.target.representationId,
});
const conflict = () =>
  new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.desired_music_acquisition_changed_or_4d96741afd"), 409);
const maxPayloadBytes = 4096;

function boundedPayload(db: Db) {
  const bytes = isPostgresDb(db)
    ? sql<number>`octet_length(payload)`
    : sql<number>`length(cast(payload as blob))`;
  return sql<string | null>`case when ${bytes} <= ${maxPayloadBytes} then payload else null end`.as(
    "payload"
  );
}

async function authorize(db: Db, runtime: MusicRenditionDesiredAcquisitionRuntime, input: Payload) {
  let userQuery = db
    .selectFrom("users")
    .select(["role", "disabled_at"])
    .where("id", "=", input.actorUserId);
  if (db.isTransaction && isPostgresDb(db)) userQuery = userQuery.forShare().noWait();
  const checkUser = async () => {
    const user = await userQuery.executeTakeFirst();
    if (!user || user.role !== "admin" || user.disabled_at !== null)
      throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
  };
  await checkUser();
  const mutation = await runtime.authorizeDatabaseMutation(db, type);
  if (!mutation)
    throw new AppError(
      ErrorCode.EFFECT_DENIED,
      applicationMessage("apiMessage.music_acquisition_is_disabled_in_e7d1268bbf"),
      503
    );
  assertCapability(mutation, "DB_MUTATE", type);
  const acquisition = await runtime.authorizeAcquisition(db);
  if (!acquisition)
    throw new AppError(
      ErrorCode.EFFECT_DENIED,
      applicationMessage("apiMessage.music_acquisition_is_disabled_in_e7d1268bbf"),
      503
    );
  assertCapability(acquisition, "ACQUISITION", type);
  await checkUser();
}

async function bindingFor(db: Db, input: Payload): Promise<MusicDesiredRenditionBinding> {
  const preparedBinding = await captureMusicRenditionBinding(db, input.target);
  if (preparedBinding.revision !== input.expectedPreparedRevision) throw conflict();
  const track = preparedBinding.tracks.find((candidate) => candidate.id === input.trackId);
  if (!track) throw conflict();
  const binding = await captureMusicDesiredRenditionBinding(db, {
    target: input.target,
    preparedBinding,
    track,
  });
  if (
    binding.preparedBinding.revision !== input.expectedPreparedRevision ||
    binding.revision !== input.expectedDesiredRevision ||
    binding.track.id !== input.trackId
  )
    throw conflict();
  return binding;
}

async function assertUnmapped(db: Db, input: Payload) {
  const mappings = await db
    .selectFrom("music_representation_files")
    .select("file_asset_id")
    .where("representation_id", "=", input.target.representationId)
    .where("edition_id", "=", input.target.editionId)
    .where("track_id", "=", input.trackId)
    .limit(1)
    .executeTakeFirst();
  if (mappings) throw conflict();
}

async function stored(db: Db, jobId: string, input: Payload) {
  let query = db
    .selectFrom("jobs")
    .select([
      "id",
      "type",
      "resource_ref",
      "idempotency_key",
      "status",
      "correlation_id",
      "cancel_requested",
      "lease_expires_at",
      "execution_generation",
      "worker_id",
    ])
    .select(boundedPayload(db))
    .where("id", "=", jobId);
  if (db.isTransaction && isPostgresDb(db)) query = query.forShare().noWait();
  const row = await query.executeTakeFirst();
  if (
    !row ||
    row.type !== type ||
    row.resource_ref !== resource(input) ||
    row.idempotency_key !== idempotencyKey(input) ||
    !row.payload ||
    row.cancel_requested !== 0 ||
    !["queued", "running"].includes(row.status)
  )
    throw conflict();
  let saved: Payload;
  try {
    saved = musicRenditionDesiredAcquisitionPayload.parse(JSON.parse(row.payload));
  } catch {
    throw conflict();
  }
  if (JSON.stringify(saved) !== JSON.stringify(input)) throw conflict();
  return row;
}

async function assertAllowedSlot(db: Db, input: Payload, profileSlotKey: string) {
  if (
    await new AcquisitionExclusionRepository(db).find({
      resourceRef: `album:${input.target.albumIdentityId}`,
      representationSlot: profileSlotKey,
      domain: "music",
    })
  )
    throw conflict();
}

async function activeJobs(db: Db, input: Payload) {
  return db
    .selectFrom("jobs")
    .select("id")
    .where("type", "=", type)
    .where("resource_ref", "=", resource(input))
    .where("status", "in", ["queued", "running"])
    .limit(2)
    .execute();
}

async function assertOnlyActiveJob(db: Db, input: Payload, jobId: string) {
  const active = await activeJobs(db, input);
  if (active.length !== 1 || active[0]!.id !== jobId) throw conflict();
}

/** Internal v2 admission only; it records intent and does not dispatch or fulfill acquisition. */
export async function enqueueMusicRenditionDesiredAcquisition(
  db: Db,
  runtime: MusicRenditionDesiredAcquisitionRuntime,
  raw: unknown,
  correlationId: string
) {
  const parsed = musicRenditionDesiredAcquisitionPayload.safeParse(raw);
  if (!parsed.success || !z.string().min(1).max(256).safeParse(correlationId).success)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_desired_music_acquisition_job_085841b7da"), 400);
  if (db.isTransaction) throw conflict();
  const input = Object.freeze({ ...parsed.data, target: Object.freeze(parsed.data.target) });
  await authorize(db, runtime, input);
  await bindingFor(db, input);
  let event: DomainEvent | undefined;
  const result = await withMusicRepresentationWrite(db, scope(input), async (trx) => {
    await authorize(trx, runtime, input);
    const binding = await bindingFor(trx, input);
    await assertUnmapped(trx, input);
    const slot = await trx
      .selectFrom("music_representations")
      .select("slot_key")
      .where("id", "=", input.target.representationId)
      .where("edition_id", "=", input.target.editionId)
      .executeTakeFirst();
    if (!slot || slot.slot_key !== binding.profileSlotKey) throw conflict();
    await assertAllowedSlot(trx, input, binding.profileSlotKey);

    const active = await activeJobs(trx, input);
    if (active.length > 1) throw conflict();

    if (active[0]) {
      const row = await stored(trx, active[0].id, input);
      await authorize(trx, runtime, input);
      await assertFreshMusicDesiredRenditionBinding(trx, binding);
      await assertUnmapped(trx, input);
      await assertAllowedSlot(trx, input, binding.profileSlotKey);
      const current = await stored(trx, row.id, input);
      if (current.correlation_id !== row.correlation_id) throw conflict();
      await assertOnlyActiveJob(trx, input, row.id);
      return { id: row.id, disposition: "reused" as const, correlationId: row.correlation_id };
    }

    const outcome = await runtime.engine.enqueueInTransaction(trx, type, input, {
      idempotencyKey: idempotencyKey(input),
      resourceRef: resource(input),
      correlationId,
      workload: "interactive",
      maxAttempts: 1,
      timeoutMs: 12 * 60_000,
    });
    const row = await stored(trx, outcome.id, input);
    if (outcome.disposition !== "queued" || row.correlation_id !== correlationId) throw conflict();
    event = await new EventLog(trx).append("music.rendition.desired.queued", {
      correlationId,
      jobId: outcome.id,
      resourceRef: resource(input),
      payload: input,
    });
    await authorize(trx, runtime, input);
    await assertFreshMusicDesiredRenditionBinding(trx, binding);
    await assertUnmapped(trx, input);
    await assertAllowedSlot(trx, input, binding.profileSlotKey);
    const current = await stored(trx, row.id, input);
    if (current.correlation_id !== correlationId || current.status !== "queued") throw conflict();
    await assertOnlyActiveJob(trx, input, row.id);
    return { id: outcome.id, disposition: outcome.disposition, correlationId: row.correlation_id };
  });
  if (event) await runtime.events.publishCommitted(event).catch(() => undefined);
  return result;
}

/** Runs one admitted desired track under its durable job fence; fulfillment needs a saved receipt proof. */
export async function executeMusicRenditionDesiredAcquisition(
  db: Db,
  runtime: MusicRenditionDesiredAcquisitionRuntime,
  job: JobContext
) {
  const parsed = musicRenditionDesiredAcquisitionPayload.parse(job.payload);
  if (
    !z.string().uuid().safeParse(job.jobId).success ||
    !z.string().min(1).max(256).safeParse(job.correlationId).success ||
    !job.assertActive ||
    job.signal.aborted
  )
    throw conflict();
  const input = Object.freeze({ ...parsed, target: Object.freeze(parsed.target) });
  job = Object.freeze({ ...job });
  const admitted = await stored(db, job.jobId, input);
  if (!Number.isSafeInteger(admitted.execution_generation) || admitted.execution_generation < 1)
    throw conflict();
  const assertStoredExecution = async (trx: Db) => {
    if (job.signal.aborted) throw conflict();
    const row = await stored(trx, job.jobId, input);
    if (
      row.status !== "running" ||
      row.correlation_id !== job.correlationId ||
      row.execution_generation !== admitted.execution_generation ||
      row.worker_id !== admitted.worker_id ||
      !row.lease_expires_at ||
      !(Date.parse(row.lease_expires_at) > Date.now())
    )
      throw conflict();
  };
  const assertActive = async (trx: Db = db) => {
    const check = async () => {
      if (job.signal.aborted) throw conflict();
      await job.assertActive!(trx.isTransaction ? trx : undefined);
      await assertStoredExecution(trx);
    };
    await check();
    await authorize(trx, runtime, input);
    await check();
    const user = await trx
      .selectFrom("users")
      .select(["role", "disabled_at"])
      .where("id", "=", input.actorUserId)
      .executeTakeFirst();
    if (!user || user.role !== "admin" || user.disabled_at !== null) throw conflict();
    await assertAllowedSlot(trx, input, await currentProfileSlot(trx, input));
    await assertOnlyActiveJob(trx, input, job.jobId);
  };

  await assertActive();
  await job.setPhase("acquiring");
  const rawResult = await runtime.soulseek.acquireDesiredRendition({
    target: input.target,
    trackId: input.trackId,
    expectedPreparedRevision: input.expectedPreparedRevision,
    expectedDesiredRevision: input.expectedDesiredRevision,
    executionJobId: job.jobId,
    executionOwnerId: `job:${job.jobId}`,
    signal: job.signal,
    assertActive,
    authorizeDownload: (trx = db) => runtime.authorizeAcquisition(trx),
  });
  const result = Object.freeze(
    z
      .object({
        status: z.enum([
          "fulfilled",
          "partial",
          "no-winner",
          "degraded",
          "unconfigured",
          "failed",
          "blocked",
        ]),
        reason: z.string().max(262144).nullable(),
        fulfilledTracks: z.number().int().min(0).max(1),
        winnerUsername: z.string().min(1).max(256).nullable(),
        transferId: z.string().uuid().nullable(),
      })
      .strict()
      .parse(rawResult)
  );
  if (result.status !== "fulfilled" && result.fulfilledTracks !== 0) throw conflict();

  let event: DomainEvent | undefined;
  const transaction = db.transaction();
  const outcome = await (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(async (trx) => {
    await assertActive(trx);
    let executionProof:
      | {
          version: 1;
          transferId: string;
          trackId: string;
          preparedRevision: string;
          desiredRevision: string;
          executionGeneration: number;
        }
      | undefined;
    if (result.status === "fulfilled") {
      if (
        result.fulfilledTracks !== 1 ||
        !result.transferId ||
        !z.string().uuid().safeParse(result.transferId).success
      )
        throw conflict();
      if (
        !(await runtime.soulseek.verifyDesiredRenditionAcquisition(
          {
            target: input.target,
            trackId: input.trackId,
            expectedPreparedRevision: input.expectedPreparedRevision,
            expectedDesiredRevision: input.expectedDesiredRevision,
            executionJobId: job.jobId,
            transferId: result.transferId,
          },
          trx
        ))
      )
        throw conflict();
      executionProof = {
        version: 1,
        transferId: result.transferId,
        trackId: input.trackId,
        preparedRevision: input.expectedPreparedRevision,
        desiredRevision: input.expectedDesiredRevision,
        executionGeneration: admitted.execution_generation,
      };
    }
    const savedResult = executionProof ? { ...result, executionProof } : result;
    // Filesystem verification can outlast the lease. No effect callback may invalidate its proof.
    await assertStoredExecution(trx);
    event = await new EventLog(trx).append(`music.rendition.desired.${result.status}`, {
      jobId: job.jobId,
      correlationId: job.correlationId,
      resourceRef: resource(input),
      payload: {
        actorUserId: input.actorUserId,
        target: input.target,
        trackId: input.trackId,
        expectedPreparedRevision: input.expectedPreparedRevision,
        expectedDesiredRevision: input.expectedDesiredRevision,
        result: savedResult,
      },
    });
    await assertStoredExecution(trx);
    return savedResult;
  });
  if (event) await runtime.events.publishCommitted(event).catch(() => undefined);
  return outcome;
}

async function currentProfileSlot(db: Db, input: Payload) {
  const representation = await db
    .selectFrom("music_representations")
    .select("slot_key")
    .where("id", "=", input.target.representationId)
    .where("edition_id", "=", input.target.editionId)
    .executeTakeFirst();
  if (!representation) throw conflict();
  return representation.slot_key;
}
