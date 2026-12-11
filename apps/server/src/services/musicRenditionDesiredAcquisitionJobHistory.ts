import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { AppError, ErrorCode, musicRenditionAcquisitionTargetSchema } from "@mediarr/contracts";
import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import { hasMusicRepresentationWriteAdmission } from "@mediarr/domain";
import { z } from "zod";
import { musicRenditionDesiredAcquisitionPayload } from "./musicRenditionDesiredAcquisition.js";

const MAX_ROWS = 500;
const MAX_BYTES = 1_048_576;
const MAX_EVENT_PAYLOAD = 65_536;
const conflict = () =>
  new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.desired_music_acquisition_history_requires_d4fd539b4c"), 409);
type Budget = { remainingRows: number; remainingBytes: number };
export type MusicRenditionDesiredAcquisitionCompletedEvidence = {
  transferId: string;
  trackId: string;
  preparedRevision: string;
  desiredRevision: string;
  username: string;
  correlationId: string;
  representationId: string;
  editionId: string;
  albumIdentityId: string;
};
type EventRow = {
  id: string | null;
  type: string | null;
  occurred_at: string | null;
  correlation_id: string | null;
  resource_ref: string | null;
  job_id: string | null;
  payload: string | null;
  bounded: number;
  unique_json: number;
};
const uuid = z.string().uuid();
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const evidenceSchema = z.strictObject({
  transferId: uuid,
  trackId: uuid,
  preparedRevision: revision,
  desiredRevision: revision,
  username: z.string().min(1).max(256),
  correlationId: z.string().min(1).max(256),
  representationId: uuid,
  editionId: uuid,
  albumIdentityId: uuid,
});
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const isIso = (value: unknown): value is string =>
  typeof value === "string" &&
  Number.isFinite(Date.parse(value)) &&
  new Date(value).toISOString() === value;
const byteLength = (value: unknown) => Buffer.byteLength(JSON.stringify(value));

function eventBytes(db: Db, column: string) {
  const ref = sql.ref(column);
  return isPostgresDb(db)
    ? sql`octet_length(cast(${ref} as text))`
    : sql`length(cast(${ref} as blob))`;
}

function parseEvidence(value: unknown): MusicRenditionDesiredAcquisitionCompletedEvidence | null {
  const parsed = evidenceSchema.safeParse(value);
  if (
    !parsed.success ||
    Buffer.byteLength(parsed.data.username) > 256 ||
    Buffer.byteLength(parsed.data.correlationId) > 256
  )
    return null;
  return parsed.data;
}

function eventPayload(
  request: z.infer<typeof musicRenditionDesiredAcquisitionPayload>,
  result: unknown
) {
  return {
    actorUserId: request.actorUserId,
    target: request.target,
    trackId: request.trackId,
    expectedPreparedRevision: request.expectedPreparedRevision,
    expectedDesiredRevision: request.expectedDesiredRevision,
    result,
  };
}

function matchesJob(
  raw: unknown,
  target: z.infer<typeof musicRenditionAcquisitionTargetSchema>,
  evidence: MusicRenditionDesiredAcquisitionCompletedEvidence | null
) {
  if (!isRecord(raw) || raw.type !== "music.rendition.desired.acquire") return null;
  if (
    typeof raw.id !== "string" ||
    !uuid.safeParse(raw.id).success ||
    raw.payload_valid !== 1 ||
    raw.result_valid !== 1
  )
    return null;
  if (
    typeof raw.payload !== "string" ||
    Buffer.byteLength(raw.payload) > 262_144 ||
    typeof raw.result !== "string" ||
    Buffer.byteLength(raw.result) > 262_144
  )
    return null;
  let request: z.infer<typeof musicRenditionDesiredAcquisitionPayload>;
  let result: unknown;
  try {
    request = musicRenditionDesiredAcquisitionPayload.parse(JSON.parse(raw.payload));
    result = JSON.parse(raw.result);
  } catch {
    return null;
  }
  const resourceRef = `music-rendition-desired:${target.representationId}`;
  const idempotencyKey = `${resourceRef}:${request.trackId}:${request.expectedPreparedRevision}:${request.expectedDesiredRevision}`;
  if (
    !evidence ||
    request.target.albumIdentityId !== target.albumIdentityId ||
    request.target.editionId !== target.editionId ||
    request.target.representationId !== target.representationId ||
    request.trackId !== evidence.trackId ||
    request.expectedPreparedRevision !== evidence.preparedRevision ||
    request.expectedDesiredRevision !== evidence.desiredRevision ||
    evidence.albumIdentityId !== target.albumIdentityId ||
    evidence.editionId !== target.editionId ||
    evidence.representationId !== target.representationId ||
    raw.resource_ref !== resourceRef ||
    raw.idempotency_key !== idempotencyKey ||
    raw.status !== "succeeded" ||
    raw.lease_expires_at !== null ||
    raw.error !== null ||
    raw.cancel_requested !== 0 ||
    !Number.isSafeInteger(raw.execution_generation) ||
    (raw.execution_generation as number) < 1 ||
    typeof raw.worker_id !== "string" ||
    raw.worker_id.length < 1 ||
    raw.worker_id.length > 256 ||
    !isIso(raw.started_at) ||
    !isIso(raw.finished_at) ||
    Date.parse(raw.started_at) > Date.parse(raw.finished_at) ||
    typeof raw.correlation_id !== "string" ||
    Buffer.byteLength(raw.correlation_id) < 1 ||
    Buffer.byteLength(raw.correlation_id) > 256 ||
    evidence.correlationId !== `music-rendition-desired-job:${raw.id}`
  )
    return null;
  const expected = {
    status: "fulfilled",
    reason: null,
    fulfilledTracks: 1,
    winnerUsername: evidence.username,
    transferId: evidence.transferId,
    executionProof: {
      version: 1,
      transferId: evidence.transferId,
      trackId: evidence.trackId,
      preparedRevision: evidence.preparedRevision,
      desiredRevision: evidence.desiredRevision,
      executionGeneration: raw.execution_generation,
    },
  };
  if (!isDeepStrictEqual(result, expected)) return null;
  return {
    id: raw.id,
    request,
    result,
    correlationId: raw.correlation_id,
    startedAt: Date.parse(raw.started_at),
    finishedAt: Date.parse(raw.finished_at),
  };
}

async function read(
  db: Db,
  target: z.infer<typeof musicRenditionAcquisitionTargetSchema>,
  jobs: readonly unknown[],
  rawEvidence: unknown,
  budget: Budget,
  capturedBytes: number
) {
  if (
    !Number.isSafeInteger(budget.remainingRows) ||
    budget.remainingRows < 0 ||
    budget.remainingRows > MAX_ROWS ||
    !Number.isSafeInteger(budget.remainingBytes) ||
    budget.remainingBytes < 0 ||
    budget.remainingBytes > MAX_BYTES
  )
    throw conflict();
  if (jobs.length + 1 > budget.remainingRows || capturedBytes > budget.remainingBytes)
    throw conflict();
  const evidence = parseEvidence(rawEvidence);
  const matchedCandidates = jobs
    .map((job) => matchesJob(job, target, evidence))
    .filter((job): job is NonNullable<typeof job> => job !== null);
  const candidates = matchedCandidates.length === 1 ? matchedCandidates : [];
  const ids = [
    ...new Set(
      jobs.flatMap((job) => (isRecord(job) && typeof job.id === "string" ? [job.id] : []))
    ),
  ].filter((id) => uuid.safeParse(id).success);
  if (ids.length !== jobs.filter((job) => isRecord(job) && typeof job.id === "string").length)
    throw conflict();

  const postgres = isPostgresDb(db);
  const admitted = hasMusicRepresentationWriteAdmission(db, target.representationId);
  if (!admitted && !(await hasConsistentReadIsolation(db))) throw conflict();
  if (postgres && admitted && ids.length) {
    try {
      let remainingLocks = budget.remainingRows - jobs.length - 1;
      const lockRows = async (table: "jobs" | "events", predicate: ReturnType<typeof sql>) => {
        const locked = await sql<{
          locked: number;
        }>`select 1 as locked from ${sql.table(table)} where ${predicate} order by id limit ${remainingLocks + 1} for share nowait`.execute(
          db
        );
        if (locked.rows.length > remainingLocks) throw conflict();
        remainingLocks -= locked.rows.length;
      };
      await lockRows(
        "jobs",
        sql`id in (${sql.join(
          ids.map((id) => sql`${id}`),
          sql`, `
        )})`
      );
      await lockRows(
        "events",
        sql`type like 'music.rendition.desired.%' and job_id in (${sql.join(
          ids.map((id) => sql`${id}`),
          sql`, `
        )})`
      );
    } catch (error) {
      const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
      if (["55P03", "40001", "40P01"].includes(code)) throw conflict();
      throw error;
    }
  }

  let eventRows: EventRow[] = [];
  let rowCount = jobs.length + 1;
  let rowBytes = capturedBytes;
  if (ids.length) {
    const idList = sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `
    );
    const where = sql`type like 'music.rendition.desired.%' and job_id in (${idList})`;
    const fields = [
      ["id", 36],
      ["type", 128],
      ["occurred_at", 40],
      ["correlation_id", 256],
      ["resource_ref", 1024],
      ["job_id", 36],
      ["payload", MAX_EVENT_PAYLOAD],
    ] as const;
    const bytes = sql.join(
      fields.map(([column]) => sql`coalesce(${eventBytes(db, column)}, 0)`),
      sql` + `
    );
    const safe = sql.join(
      fields.map(([column, maximum]) => {
        const ref = sql.ref(column);
        const storage = postgres ? sql`true` : sql`typeof(${ref}) in ('text', 'null')`;
        return sql`(${storage} and coalesce(${eventBytes(db, column)}, 0) <= ${maximum})`;
      }),
      sql` and `
    );
    const payload = sql.ref("payload");
    const uniqueJson = postgres
      ? sql`case when ${payload} is null then false when ${eventBytes(db, "payload")} > ${MAX_EVENT_PAYLOAD} then false else ${payload} is json with unique keys end`
      : sql`case when typeof(${payload}) != 'text' or ${eventBytes(db, "payload")} > ${MAX_EVENT_PAYLOAD} then false when json_valid(${payload}) then not exists (select 1 from json_tree(${payload}) as members where members.key is not null group by members.parent, members.key having count(*) > 1) else false end`;
    const preflight = await sql<{
      count: number | string;
      bytes: number | string;
      safe: number;
    }>`select count(*) as count, coalesce(sum(${bytes}), 0) as bytes, coalesce(min(case when ${safe} then 1 else 0 end), 1) as safe from events where ${where}`.execute(
      db
    );
    const count = Number(preflight.rows[0]?.count),
      size = Number(preflight.rows[0]?.bytes);
    if (
      !Number.isSafeInteger(count) ||
      count < 0 ||
      !Number.isSafeInteger(size) ||
      size < 0 ||
      preflight.rows[0]?.safe !== 1 ||
      count + rowCount > budget.remainingRows ||
      size + rowBytes > budget.remainingBytes
    )
      throw conflict();
    const within = sql`count(*) over () = ${count} and coalesce(sum(${bytes}) over (), 0) = ${size}`;
    const projected = fields.map(
      ([column]) =>
        sql`case when ${within} and ${safe} then ${sql.ref(column)} else null end as ${sql.id(column)}`
    );
    const selected =
      await sql<EventRow>`select ${sql.join(projected)}, case when ${within} and ${safe} then 1 else 0 end as bounded, case when ${uniqueJson} then 1 else 0 end as unique_json from events where ${where} order by id limit ${count + 1}`.execute(
        db
      );
    eventRows = selected.rows;
    if (
      eventRows.length !== count ||
      eventRows.length + rowCount > budget.remainingRows ||
      eventRows.some((event) => event.bounded !== 1 || event.id === null || event.payload === null)
    )
      throw conflict();
    rowCount += count;
    rowBytes += size;
  }

  const eventsByJob = new Map<string, EventRow[]>();
  for (const event of eventRows)
    if (event.job_id)
      eventsByJob.set(event.job_id, [...(eventsByJob.get(event.job_id) ?? []), event]);
  const verifiedJobIds: string[] = [];
  for (const candidate of candidates) {
    const matching = eventsByJob.get(candidate.id) ?? [];
    if (matching.length !== 2) continue;
    const queuedEvents = matching.filter(
      (event) => event.type === "music.rendition.desired.queued"
    );
    const fulfilledEvents = matching.filter(
      (event) => event.type === "music.rendition.desired.fulfilled"
    );
    if (queuedEvents.length !== 1 || fulfilledEvents.length !== 1) continue;
    const queued = queuedEvents[0]!;
    const fulfilled = fulfilledEvents[0]!;
    if (
      queued.unique_json !== 1 ||
      queued.job_id !== candidate.id ||
      queued.correlation_id !== candidate.correlationId ||
      queued.resource_ref !== `music-rendition-desired:${target.representationId}` ||
      !isIso(queued.occurred_at) ||
      Date.parse(queued.occurred_at) > candidate.startedAt ||
      fulfilled.unique_json !== 1 ||
      fulfilled.job_id !== candidate.id ||
      fulfilled.correlation_id !== candidate.correlationId ||
      fulfilled.resource_ref !== `music-rendition-desired:${target.representationId}` ||
      !isIso(fulfilled.occurred_at) ||
      Date.parse(fulfilled.occurred_at) < candidate.startedAt ||
      Date.parse(fulfilled.occurred_at) > candidate.finishedAt
    )
      continue;
    try {
      if (
        isDeepStrictEqual(JSON.parse(queued.payload!), candidate.request) &&
        isDeepStrictEqual(
          JSON.parse(fulfilled.payload!),
          eventPayload(candidate.request, candidate.result)
        )
      )
        verifiedJobIds.push(candidate.id);
    } catch {
      /* malformed event payload remains unverified */
    }
  }
  const sortedIds = [...verifiedJobIds].sort();
  return {
    verifiedJobIds: sortedIds,
    revision: digest({
      target,
      jobs,
      completed: rawEvidence,
      events: eventRows,
      verifiedJobIds: sortedIds,
    }),
    consumed: { rows: rowCount, bytes: rowBytes },
  };
}

/** Verifies initial successful acquisition history only; it grants no recovery or effect authority. */
export async function inspectMusicRenditionDesiredAcquisitionJobHistory(
  db: Db,
  input: unknown,
  capturedJobs: readonly unknown[],
  completedEvidence: unknown,
  budget: Budget
) {
  let targetSnapshot: unknown,
    jobsSnapshot: unknown[],
    evidenceSnapshot: unknown,
    budgetSnapshot: Budget,
    capturedBytes: number;
  try {
    if (!Array.isArray(capturedJobs)) throw conflict();
    targetSnapshot = structuredClone(input);
    jobsSnapshot = structuredClone(capturedJobs);
    evidenceSnapshot = structuredClone(completedEvidence);
    budgetSnapshot = structuredClone(budget);
    if (jobsSnapshot.length + 1 > MAX_ROWS) throw conflict();
    const jobIds = jobsSnapshot
      .map((job) => (isRecord(job) ? job.id : undefined))
      .filter((id) => typeof id === "string");
    if (new Set(jobIds).size !== jobIds.length) throw conflict();
    capturedBytes = byteLength({
      target: targetSnapshot,
      jobs: jobsSnapshot,
      completed: evidenceSnapshot,
    });
    if (capturedBytes > MAX_BYTES) throw conflict();
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw conflict();
  }
  const parsed = musicRenditionAcquisitionTargetSchema.safeParse(targetSnapshot);
  if (!parsed.success)
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.invalid_desired_music_acquisition_target_6a0afe75ca"),
      400
    );
  const work = (trx: Db) =>
    read(trx, parsed.data, jobsSnapshot, evidenceSnapshot, budgetSnapshot, capturedBytes);
  try {
    if (db.isTransaction) return await work(db);
    const transaction = db.transaction();
    return await (
      isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
    ).execute(work);
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
    if (["55P03", "40001", "40P01"].includes(code)) throw conflict();
    throw error;
  }
}
