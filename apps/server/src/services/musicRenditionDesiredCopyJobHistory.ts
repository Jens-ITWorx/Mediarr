import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { AppError, ErrorCode, musicRenditionAcquisitionTargetSchema } from "@mediarr/contracts";
import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import { hasMusicRepresentationWriteAdmission } from "@mediarr/domain";
import { z } from "zod";
import {
  musicTitleCopyBindingsSchema,
  musicTitleCopyJobSchema,
} from "./musicTitleCopyContracts.js";

const MAX_ROWS = 500;
const MAX_BYTES = 1_048_576;
const MAX_EVENT_PAYLOAD = 65_536;
const conflict = () =>
  new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.music_successful_copy_job_history_983a805b2d"), 409);
type Budget = { remainingRows: number; remainingBytes: number };
type V2Bindings = Extract<ReturnType<typeof musicTitleCopyBindingsSchema.parse>, { version: 2 }>;
type CompletedEvidence = {
  derivationId: string;
  sourceFileAssetId: string;
  derivedFileAssetId: string;
  bindings: V2Bindings;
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

function parseEvidence(value: unknown): CompletedEvidence | null {
  if (!isRecord(value)) return null;
  const bindings = musicTitleCopyBindingsSchema.safeParse(value.bindings);
  if (
    typeof value.derivationId !== "string" ||
    !/^flac-title-[a-f0-9]{64}$/.test(value.derivationId) ||
    !uuid.safeParse(value.sourceFileAssetId).success ||
    !uuid.safeParse(value.derivedFileAssetId).success ||
    !bindings.success ||
    bindings.data.version !== 2 ||
    bindings.data.request.version !== 2 ||
    bindings.data.request.kind !== "music-rendition" ||
    value.derivationId !== `flac-title-${bindings.data.request.token}` ||
    value.sourceFileAssetId !== bindings.data.request.fileId
  )
    return null;
  return { ...value, bindings: bindings.data } as CompletedEvidence;
}

function eventPayload(
  request: Extract<ReturnType<typeof musicTitleCopyJobSchema.parse>, { version: 2 }>,
  evidence: CompletedEvidence,
  jobId: string
) {
  return {
    albumId: request.albumId,
    editionId: request.editionId,
    trackId: request.trackId,
    originalFileId: evidence.sourceFileAssetId,
    derivedFileId: evidence.derivedFileAssetId,
    derivationId: evidence.derivationId,
    actorUserId: request.actorUserId,
    jobId,
    originalRetained: true,
    mode: request.mode,
    representationId: request.representationId,
  };
}

function matchesJob(
  raw: unknown,
  target: ReturnType<typeof musicRenditionAcquisitionTargetSchema.parse>,
  evidenceById: Map<string, CompletedEvidence>
) {
  if (!isRecord(raw) || raw.type !== "music.title-copy") return null;
  const id = raw.id;
  if (typeof id !== "string" || !uuid.safeParse(id).success) return null;
  if (raw.payload_valid !== 1 || raw.result_valid !== 1) return null;
  const requestParsed =
    typeof raw.payload === "string" && Buffer.byteLength(raw.payload) <= 262_144
      ? (() => {
          try {
            return musicTitleCopyJobSchema.safeParse(JSON.parse(raw.payload as string));
          } catch {
            return null;
          }
        })()
      : null;
  if (!requestParsed?.success || requestParsed.data.version !== 2) return null;
  const evidence = evidenceById.get(`flac-title-${requestParsed.data.token}`);
  if (
    !evidence ||
    evidence.sourceFileAssetId !== requestParsed.data.fileId ||
    !isDeepStrictEqual(requestParsed.data, evidence.bindings.request) ||
    raw.resource_ref !== `album:${target.albumIdentityId}` ||
    raw.idempotency_key !== `music-title-copy:${evidence.derivationId}` ||
    raw.status !== "succeeded" ||
    raw.lease_expires_at !== null ||
    raw.error !== null ||
    raw.cancel_requested !== 0 ||
    !Number.isSafeInteger(raw.execution_generation) ||
    (raw.execution_generation as number) < 1 ||
    typeof raw.worker_id !== "string" ||
    raw.worker_id.length < 1 ||
    raw.worker_id.length > 256 ||
    !isIso(raw.finished_at) ||
    !isIso(raw.started_at) ||
    Date.parse(raw.started_at) > Date.parse(raw.finished_at) ||
    typeof raw.correlation_id !== "string" ||
    Buffer.byteLength(raw.correlation_id) < 1 ||
    Buffer.byteLength(raw.correlation_id) > 256 ||
    typeof raw.result !== "string" ||
    Buffer.byteLength(raw.result) > 262_144
  )
    return null;
  let result: unknown;
  try {
    result = JSON.parse(raw.result);
  } catch {
    return null;
  }
  const expected = {
    derivationId: evidence.derivationId,
    originalFileId: evidence.sourceFileAssetId,
    derivedFileId: evidence.derivedFileAssetId,
    originalRetained: true,
    representationId: evidence.bindings.request.representationId,
  };
  if (!isDeepStrictEqual(result, expected)) return null;
  return {
    id,
    correlationId: raw.correlation_id,
    evidence,
    request: requestParsed.data,
    startedAt: Date.parse(raw.started_at),
    finishedAt: Date.parse(raw.finished_at),
  };
}

async function read(
  db: Db,
  target: ReturnType<typeof musicRenditionAcquisitionTargetSchema.parse>,
  jobs: readonly unknown[],
  completed: readonly unknown[],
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
  const inputRows = jobs.length + completed.length;
  if (inputRows > budget.remainingRows || capturedBytes > budget.remainingBytes) throw conflict();

  const postgres = isPostgresDb(db);
  const admitted = hasMusicRepresentationWriteAdmission(db, target.representationId);
  if (!admitted && !(await hasConsistentReadIsolation(db))) throw conflict();

  const evidenceById = new Map<string, CompletedEvidence>();
  for (const raw of completed) {
    const evidence = parseEvidence(raw);
    if (
      evidence &&
      evidence.bindings.request.albumId === target.albumIdentityId &&
      evidence.bindings.request.editionId === target.editionId &&
      evidence.bindings.request.representationId === target.representationId &&
      !evidenceById.has(evidence.derivationId)
    )
      evidenceById.set(evidence.derivationId, evidence);
  }
  const candidates = jobs
    .map((job) => matchesJob(job, target, evidenceById))
    .filter((job): job is NonNullable<typeof job> => job !== null);
  const ids = [
    ...new Set(
      jobs.flatMap((job) => (isRecord(job) && typeof job.id === "string" ? [job.id] : []))
    ),
  ].filter((id) => uuid.safeParse(id).success);

  if (postgres && admitted && ids.length) {
    try {
      let remainingLocks = budget.remainingRows - inputRows;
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
        sql`type = 'music.title-copied' and job_id in (${sql.join(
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
  let rowCount = inputRows;
  let rowBytes = capturedBytes;
  if (ids.length) {
    const idList = sql.join(
      ids.map((id) => sql`${id}`),
      sql`, `
    );
    const where = sql`type = 'music.title-copied' and job_id in (${idList})`;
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
    const count = Number(preflight.rows[0]?.count);
    const size = Number(preflight.rows[0]?.bytes);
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
  for (const event of eventRows) {
    if (event.job_id)
      eventsByJob.set(event.job_id, [...(eventsByJob.get(event.job_id) ?? []), event]);
  }
  const verifiedJobIds: string[] = [];
  for (const candidate of candidates) {
    const matching = eventsByJob.get(candidate.id) ?? [];
    if (matching.length !== 1) continue;
    const event = matching[0]!;
    if (
      event.unique_json !== 1 ||
      event.type !== "music.title-copied" ||
      event.job_id !== candidate.id ||
      event.correlation_id !== candidate.correlationId ||
      event.resource_ref !== `album:${target.albumIdentityId}` ||
      !isIso(event.occurred_at) ||
      Date.parse(event.occurred_at) < candidate.startedAt ||
      Date.parse(event.occurred_at) > candidate.finishedAt
    )
      continue;
    let payload: unknown;
    try {
      payload = JSON.parse(event.payload!);
    } catch {
      continue;
    }
    if (
      isDeepStrictEqual(payload, eventPayload(candidate.request, candidate.evidence, candidate.id))
    )
      verifiedJobIds.push(candidate.id);
  }

  const facts = {
    target,
    jobs,
    completed,
    events: eventRows,
    verifiedJobIds: [...verifiedJobIds].sort(),
  };
  return {
    verifiedJobIds: [...verifiedJobIds].sort(),
    revision: digest(facts),
    consumed: { rows: rowCount, bytes: rowBytes },
  };
}

/** Successful initial V2 job/event history only; grants no recovery, retirement, save, or effect authority. */
/** Captured jobs must carry SQL-derived payload_valid/result_valid unique-JSON flags set to 1. */
export async function inspectMusicRenditionDesiredCopyJobHistory(
  db: Db,
  input: unknown,
  capturedJobs: readonly unknown[],
  completedEvidence: readonly unknown[],
  budget: Budget
) {
  let targetSnapshot: unknown,
    jobsSnapshot: unknown[],
    completedSnapshot: unknown[],
    budgetSnapshot: Budget,
    capturedBytes: number;
  try {
    if (!Array.isArray(capturedJobs) || !Array.isArray(completedEvidence)) throw conflict();
    targetSnapshot = structuredClone(input);
    jobsSnapshot = structuredClone(capturedJobs);
    completedSnapshot = structuredClone(completedEvidence);
    budgetSnapshot = structuredClone(budget);
    if (jobsSnapshot.length + completedSnapshot.length > MAX_ROWS) throw conflict();
    const jobIds = jobsSnapshot
      .map((job) => (isRecord(job) ? job.id : undefined))
      .filter((id) => typeof id === "string");
    const evidenceIds = completedSnapshot
      .map((evidence) => (isRecord(evidence) ? evidence.derivationId : undefined))
      .filter((id) => typeof id === "string");
    const derivedAssetIds = completedSnapshot
      .map((evidence) => (isRecord(evidence) ? evidence.derivedFileAssetId : undefined))
      .filter((id) => typeof id === "string");
    if (
      new Set(jobIds).size !== jobIds.length ||
      new Set(evidenceIds).size !== evidenceIds.length ||
      new Set(derivedAssetIds).size !== derivedAssetIds.length
    )
      throw conflict();
    capturedBytes = byteLength({
      target: targetSnapshot,
      jobs: jobsSnapshot,
      completed: completedSnapshot,
    });
    if (capturedBytes > MAX_BYTES) throw conflict();
  } catch (error) {
    if (error instanceof AppError) throw error;
    throw conflict();
  }
  const parsed = musicRenditionAcquisitionTargetSchema.safeParse(targetSnapshot);
  if (!parsed.success)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_music_copy_job_target_6121a2a23d"), 400);
  const work = (trx: Db) =>
    read(trx, parsed.data, jobsSnapshot, completedSnapshot, budgetSnapshot, capturedBytes);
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
