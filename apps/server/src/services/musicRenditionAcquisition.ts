import { applicationMessage } from "@mediarr/contracts/api-messages";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import { AcquisitionExclusionRepository, withMusicRepresentationWrite } from "@mediarr/domain";
import { assertCapability, type EffectCapability } from "@mediarr/effects";
import { EventLog, type DomainEvent, type JobContext, type JobEngine } from "@mediarr/jobs";
import { assertMusicRenditionBinding, captureMusicRenditionBinding } from "@mediarr/soulseek";
import type { SoulseekService } from "./soulseek.js";

export const musicRenditionAcquisitionPayload = z
  .object({
    version: z.literal(1),
    actorUserId: z.string().uuid(),
    target: z
      .object({
        albumIdentityId: z.string().uuid(),
        editionId: z.string().uuid(),
        representationId: z.string().uuid(),
      })
      .strict(),
    expectedBindingRevision: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
type Payload = z.infer<typeof musicRenditionAcquisitionPayload>;
export interface MusicRenditionAcquisitionRuntime {
  authorizeDatabaseMutation: (db: Db, operation: string) => Promise<EffectCapability | null>;
  authorizeAcquisition: (db: Db) => Promise<EffectCapability | null>;
  soulseek: Pick<SoulseekService, "acquireRendition">;
  engine: Pick<JobEngine, "enqueueInTransaction">;
  events: Pick<EventLog, "publishCommitted">;
}
const type = "music.rendition.acquire";
const resource = (input: Payload) => `music-rendition:${input.target.representationId}`;
const scope = (input: Payload) => ({
  albumId: input.target.albumIdentityId,
  editionId: input.target.editionId,
  representationId: input.target.representationId,
});
const conflict = () =>
  new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.music_rendition_job_changed_or_c59a11de57"), 409);
export class MusicRenditionDesiredReviewRequiredError extends AppError {
  constructor() {
    super(ErrorCode.CONFLICT, "Desired Music settings require a separate acquisition review", 409);
  }
}
const boundedPayload = (db: Db) => {
  const bytes = isPostgresDb(db)
    ? sql<number>`octet_length(payload)`
    : sql<number>`length(cast(payload as blob))`;
  return sql<string | null>`case when ${bytes} <= 4096 then payload else null end`.as("payload");
};
export async function assertMusicRenditionAcquisitionAccess(
  db: Db,
  runtime: MusicRenditionAcquisitionRuntime,
  input: Payload
) {
  let query = db
    .selectFrom("users")
    .select(["role", "disabled_at"])
    .where("id", "=", input.actorUserId);
  if (db.isTransaction && isPostgresDb(db)) query = query.forShare().noWait();
  const verify = async () => {
    const user = await query.executeTakeFirst();
    if (!user || user.role !== "admin" || user.disabled_at !== null)
      throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
    const desired = await db
      .selectFrom("music_rendition_desired_assignments")
      .select("representation_id")
      .where("representation_id", "=", input.target.representationId)
      .executeTakeFirst();
    if (desired) throw new MusicRenditionDesiredReviewRequiredError();
  };
  await verify();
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
  const slot = await db
    .selectFrom("music_representations")
    .select("slot_key")
    .where("id", "=", input.target.representationId)
    .where("edition_id", "=", input.target.editionId)
    .executeTakeFirst();
  if (
    !slot ||
    (await new AcquisitionExclusionRepository(db).find({
      resourceRef: `album:${input.target.albumIdentityId}`,
      representationSlot: slot.slot_key,
      domain: "music",
    }))
  )
    throw conflict();
  await verify();
}
async function stored(db: Db, id: string, input: Payload) {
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
    ])
    .select(boundedPayload(db))
    .where("id", "=", id);
  if (db.isTransaction && isPostgresDb(db)) query = query.forShare().noWait();
  const row = await query.executeTakeFirst();
  if (
    !row ||
    row.type !== type ||
    row.resource_ref !== resource(input) ||
    row.idempotency_key !== resource(input) ||
    !row.payload ||
    row.cancel_requested !== 0 ||
    !["queued", "running"].includes(row.status)
  )
    throw conflict();
  let payload: Payload;
  try {
    payload = musicRenditionAcquisitionPayload.parse(JSON.parse(row.payload));
  } catch {
    throw conflict();
  }
  if (JSON.stringify(payload) !== JSON.stringify(input)) throw conflict();
  return row;
}

/** Internal admission; public callers must use the reviewed confirmation service. */
export async function enqueueMusicRenditionAcquisition(
  db: Db,
  runtime: MusicRenditionAcquisitionRuntime,
  raw: unknown,
  correlationId: string,
  assertReviewed?: (transaction: Db) => Promise<void>
) {
  const parsed = musicRenditionAcquisitionPayload.safeParse(raw);
  if (!parsed.success || !z.string().min(1).max(256).safeParse(correlationId).success)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_music_rendition_job_0998ce20b7"), 400);
  if (db.isTransaction) throw conflict();
  const input = parsed.data;
  await assertMusicRenditionAcquisitionAccess(db, runtime, input);
  let event: DomainEvent | undefined;
  const registration = await withMusicRepresentationWrite(db, scope(input), async (trx) => {
    await assertMusicRenditionAcquisitionAccess(trx, runtime, input);
    const binding = await captureMusicRenditionBinding(trx, input.target);
    if (binding.revision !== input.expectedBindingRevision) throw conflict();
    if (assertReviewed) await assertReviewed(trx);
    const active = await trx
      .selectFrom("jobs")
      .select("id")
      .where("type", "=", type)
      .where("resource_ref", "=", resource(input))
      .where("status", "in", ["queued", "running"])
      .limit(2)
      .execute();
    if (active.length > 1) throw conflict();
    if (active[0]) await stored(trx, active[0].id, input);
    const outcome = await runtime.engine.enqueueInTransaction(trx, type, input, {
      idempotencyKey: resource(input),
      resourceRef: resource(input),
      correlationId,
      workload: "interactive",
      maxAttempts: 3,
      timeoutMs: 12 * 60_000,
    });
    const row = await stored(trx, outcome.id, input);
    if (active[0] && active[0].id !== outcome.id) throw conflict();
    if (outcome.disposition === "queued") {
      if (row.correlation_id !== correlationId) throw conflict();
      event = await new EventLog(trx).append("music.rendition.queued", {
        correlationId,
        jobId: outcome.id,
        resourceRef: resource(input),
        payload: input,
      });
    }
    await assertMusicRenditionAcquisitionAccess(trx, runtime, input);
    await assertMusicRenditionBinding(trx, binding);
    await assertMusicRenditionAcquisitionAccess(trx, runtime, input);
    return { ...outcome, correlationId: row.correlation_id };
  });
  if (event) await runtime.events.publishCommitted(event).catch(() => undefined);
  return registration;
}

/** The durable engine owns lease/cancellation/progress; the existing Soulseek core owns effects. */
export async function executeMusicRenditionAcquisition(
  db: Db,
  runtime: MusicRenditionAcquisitionRuntime,
  job: JobContext
) {
  const input = musicRenditionAcquisitionPayload.parse(job.payload);
  if (!z.string().uuid().safeParse(job.jobId).success || !job.assertActive || job.signal.aborted)
    throw conflict();
  const assertActive = async (trx: Db = db) => {
    if (job.signal.aborted) throw conflict();
    await job.assertActive!(trx.isTransaction ? trx : undefined);
    const row = await stored(trx, job.jobId, input);
    if (
      row.status !== "running" ||
      row.correlation_id !== job.correlationId ||
      !row.lease_expires_at ||
      !(Date.parse(row.lease_expires_at) > Date.now())
    )
      throw conflict();
    await assertMusicRenditionAcquisitionAccess(trx, runtime, input);
    await job.assertActive!(trx.isTransaction ? trx : undefined);
    const current = await stored(trx, job.jobId, input);
    if (
      current.status !== "running" ||
      current.correlation_id !== job.correlationId ||
      !current.lease_expires_at ||
      !(Date.parse(current.lease_expires_at) > Date.now())
    )
      throw conflict();
  };
  await assertActive();
  const binding = await captureMusicRenditionBinding(db, input.target);
  if (binding.revision !== input.expectedBindingRevision) throw conflict();
  await assertActive();
  await job.setPhase("acquiring");
  const result = await runtime.soulseek.acquireRendition({
    target: input.target,
    expectedBindingRevision: input.expectedBindingRevision,
    executionJobId: job.jobId,
    executionOwnerId: `job:${job.jobId}`,
    signal: job.signal,
    assertActive,
    authorizeDownload: (trx = db) => runtime.authorizeAcquisition(trx),
  });
  let event: DomainEvent | undefined;
  await withMusicRepresentationWrite(db, scope(input), async (trx) => {
    await assertActive(trx);
    await assertMusicRenditionBinding(trx, binding);
    event = await new EventLog(trx).append(`music.rendition.${result.status}`, {
      jobId: job.jobId,
      correlationId: job.correlationId,
      resourceRef: resource(input),
      payload: {
        actorUserId: input.actorUserId,
        target: input.target,
        bindingRevision: input.expectedBindingRevision,
        status: result.status,
        fulfilledTracks: result.fulfilledTracks,
      },
    });
    await assertMusicRenditionBinding(trx, binding);
    await assertActive(trx);
  });
  if (event) await runtime.events.publishCommitted(event).catch(() => undefined);
  return result;
}
