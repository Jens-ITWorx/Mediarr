import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  AppError,
  ErrorCode,
  isPartialCalendarDate,
  verifiedMusicAddSchema,
  type VerifiedMusicAdd,
} from "@mediarr/contracts";
import { isPostgresDb, nowIso, sql, type Db, type Database } from "@mediarr/database";
import { assertCapability } from "@mediarr/effects";
import { EventLog, JobEngine, type DomainEvent, type JobContext } from "@mediarr/jobs";
import type { Runtime } from "./runtime.js";
import {
  adoptMusicBrainz,
  musicAdoptionArtistMetadataSchema,
  musicAdoptionMetadataSchema,
  type MusicBrainzAdoptionInput,
} from "./musicAdoption.js";

type AddRuntime = Pick<Runtime, "authorizeDatabaseMutation"> & {
  metadata: Pick<Runtime["metadata"], "fetchProvider">;
  events?: Pick<Runtime["events"], "publishCommitted">;
};
type RequestRow = Database["music_add_requests"];
const operation = "music.add-verify";
const failureMessage = "Music Add verification failed; resume to try again";
const conflict = () =>
  new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.music_add_request_changed_or_1b77a75a2f"), 409);
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const uuid = z.string().uuid();
const mbid = z
  .string()
  .regex(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i)
  .transform((value) => value.toLowerCase());
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const counter = z.number().int().min(0).max(500);
const revision = z.number().int().min(1).max(2147483647);
const displayText = z.string().min(1).max(1000);
const partialDate = z.string().max(10).refine(isPartialCalendarDate);

/** Reviewed selection stays immutable; only dates come from fresh, server-received evidence. */
export const verifiedMusicAddInputSchema = z
  .object({
    mbid,
    name: displayText,
    sortName: z.string().max(300).optional(),
    monitored: z.boolean().default(true),
    releaseGroups: z
      .array(
        z
          .object({
            mbid,
            title: displayText,
            albumType: z.enum(["album", "ep", "single", "compilation", "live"]).default("album"),
            year: z.number().int().min(1).max(9999).nullable().optional(),
            firstReleaseDate: partialDate.nullable().optional(),
            monitored: z.boolean().default(true),
            primaryType: z.string().max(120).nullable().optional(),
            secondaryTypes: z.array(z.string().max(120)).max(32).optional(),
          })
          .strict()
          .refine((group) => musicAdoptionMetadataSchema.safeParse(group).success)
      )
      .max(500)
      .default([]),
  })
  .strict()
  .refine((input) => musicAdoptionArtistMetadataSchema.safeParse(input).success)
  .refine(
    (input) =>
      new Set(input.releaseGroups.map((group) => group.mbid)).size === input.releaseGroups.length
  )
  .transform((input): MusicBrainzAdoptionInput => ({
    mbid: input.mbid,
    name: input.name,
    monitored: input.monitored,
    ...(input.sortName !== undefined ? { sortName: input.sortName } : {}),
    releaseGroups: [...input.releaseGroups]
      .sort((a, b) => a.mbid.localeCompare(b.mbid))
      .map((group) => ({
        mbid: group.mbid,
        title: group.title,
        albumType: group.albumType,
        monitored: group.monitored,
        ...(group.year !== undefined ? { year: group.year } : {}),
        ...(group.firstReleaseDate !== undefined
          ? { firstReleaseDate: group.firstReleaseDate }
          : {}),
        ...(group.primaryType !== undefined ? { primaryType: group.primaryType } : {}),
        ...(group.secondaryTypes !== undefined ? { secondaryTypes: group.secondaryTypes } : {}),
      })),
  }));

const jobPayload = z
  .object({
    version: z.literal(1),
    requestId: uuid,
    actorUserId: uuid,
    inputHash: hash,
    revision,
    cursor: counter,
  })
  .strict();
const witnessSchema = z
  .object({
    version: z.literal(1),
    requestId: uuid,
    inputHash: hash,
    revision,
    groupIndex: z.number().int().min(0).max(499),
    mbid,
    year: z.number().int().min(1).max(9999).nullable(),
    firstReleaseDate: partialDate.nullable(),
    confidence: z.number().min(0).max(1),
    receivedAt: z.string().datetime(),
  })
  .strict()
  .refine(
    (value) =>
      value.firstReleaseDate === null || value.year === Number(value.firstReleaseDate.slice(0, 4))
  );
type Witness = z.infer<typeof witnessSchema>;
const resultSchema = verifiedMusicAddSchema.shape.result.unwrap();
const byteLength = (db: Db, column: string) =>
  isPostgresDb(db)
    ? sql<number>`octet_length(${sql.ref(column)})`
    : sql<number>`length(cast(${sql.ref(column)} as blob))`;
const boundedText = (db: Db, column: string, limit: number) =>
  sql<string>`case when ${byteLength(db, column)} <= ${limit} then ${sql.ref(column)} else null end`;
function json(value: string | null, limit: number): unknown {
  if (typeof value !== "string" || Buffer.byteLength(value) > limit) throw conflict();
  try {
    return JSON.parse(value);
  } catch {
    throw conflict();
  }
}
function parsed<T>(schema: z.ZodType<T>, value: unknown): T {
  const output = schema.safeParse(value);
  if (!output.success) throw conflict();
  return output.data;
}
async function publicCall<T>(work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof AppError) {
      if (error.statusCode === 400)
        throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.review_a_valid_music_add_eb03148b21"), 400);
      if (error.statusCode === 403)
        throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
      if (error.statusCode === 404)
        throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_add_request_not_found_167bb0fdb6"), 404);
      if (error.statusCode === 503)
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.music_add_is_disabled_in_69489328e3"),
          503
        );
    }
    throw conflict();
  }
}
async function transaction<T>(db: Db, work: (trx: Db) => Promise<T>, readOnly = false): Promise<T> {
  if (db.isTransaction) return work(db);
  const tx = db.transaction();
  return (readOnly && isPostgresDb(db) ? tx.setIsolationLevel("repeatable read") : tx).execute(
    work
  );
}
async function admin(db: Db, actorUserId: string, lock = false) {
  if (!uuid.safeParse(actorUserId).success)
    throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
  let query = db.selectFrom("users").select(["role", "disabled_at"]).where("id", "=", actorUserId);
  if (lock && isPostgresDb(db)) query = query.forShare();
  const user = await query.executeTakeFirst();
  if (!user || user.role !== "admin" || user.disabled_at !== null)
    throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
}
async function authority(db: Db, runtime: AddRuntime, actorUserId: string) {
  await admin(db, actorUserId, true);
  const verifyMode = async () => {
    let settings = db
      .selectFrom("app_settings")
      .select(["key", boundedText(db, "value", 32).as("value")])
      .where("key", "in", ["runtime.mode", "runtime.denyAllSideEffects"]);
    if (isPostgresDb(db)) settings = settings.forShare();
    for (const setting of await settings.execute()) {
      if (
        (setting.key === "runtime.denyAllSideEffects" && setting.value !== "0") ||
        (setting.key === "runtime.mode" &&
          !["normal", "paused", "maintenance", "safe", "drain"].includes(setting.value ?? ""))
      )
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.music_add_is_disabled_in_69489328e3"),
          503
        );
    }
  };
  await verifyMode();
  const grant = await runtime.authorizeDatabaseMutation(db, operation);
  if (!grant)
    throw new AppError(
      ErrorCode.EFFECT_DENIED,
      applicationMessage("apiMessage.music_add_is_disabled_in_69489328e3"),
      503
    );
  try {
    assertCapability(grant, "DB_MUTATE", operation);
  } catch {
    throw conflict();
  }
  // Observe's first upsert must have a row to lock too. Initialize only after a real grant,
  // then re-read under that lock in case a concurrent Observe writer won the insert.
  await db
    .insertInto("app_settings")
    .values({ key: "runtime.denyAllSideEffects", value: "0", updated_at: nowIso() })
    .onConflict((oc) => oc.column("key").doNothing())
    .execute();
  await verifyMode();
  await admin(db, actorUserId, true);
}
async function identityLock(db: Db) {
  const key = "music.identity.adoption";
  await db
    .insertInto("app_settings")
    .values({ key, value: "1", updated_at: nowIso() })
    .onConflict((oc) => oc.column("key").doNothing())
    .execute();
  await db
    .updateTable("app_settings")
    .set({ value: sql.ref("value") })
    .where("key", "=", key)
    .execute();
}
async function load(db: Db, actorUserId: string, requestId: string, lock = false) {
  if (!uuid.safeParse(requestId).success)
    throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_add_request_not_found_167bb0fdb6"), 404);
  let query = db
    .selectFrom("music_add_requests")
    .select([
      "id",
      "actor_user_id",
      "input_hash",
      "revision",
      "status",
      "cursor",
      "total",
      "reverify_rounds",
      "current_job_id",
      "result_hash",
      "created_at",
      "updated_at",
      boundedText(db, "input_json", 4_000_000).as("input_json"),
      boundedText(db, "result_json", 128_000).as("result_json"),
      boundedText(db, "correlation_id", 256).as("correlation_id"),
    ])
    .where("id", "=", requestId)
    .where("actor_user_id", "=", actorUserId);
  if (lock && isPostgresDb(db)) query = query.forUpdate();
  const raw = await query.executeTakeFirst();
  if (!raw) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_add_request_not_found_167bb0fdb6"), 404);
  const row = parsed(
    z
      .object({
        id: uuid,
        actor_user_id: uuid,
        input_hash: hash,
        revision,
        status: z.enum(["queued", "verifying", "failed", "cancelled", "applied"]),
        cursor: counter,
        total: counter,
        reverify_rounds: z.number().int().min(0).max(3),
        current_job_id: uuid.nullable(),
        result_hash: hash.nullable(),
        created_at: z.string().max(64),
        updated_at: z.string().max(64),
        input_json: z.string(),
        result_json: z.string().nullable(),
        correlation_id: z.string().max(256),
      })
      .strict(),
    raw
  );
  const input = parsed(verifiedMusicAddInputSchema, json(row.input_json, 4_000_000));
  if (
    row.input_hash !== digest(input) ||
    row.total !== input.releaseGroups.length ||
    row.cursor > row.total
  )
    throw conflict();
  return { row, input };
}
type Loaded = Awaited<ReturnType<typeof load>>;
async function currentJob(db: Db, row: Loaded["row"], lock = false) {
  if (!row.current_job_id) throw conflict();
  let query = db
    .selectFrom("jobs")
    .select([
      "id",
      "type",
      "status",
      "resource_ref",
      "cancel_requested",
      boundedText(db, "payload", 4096).as("payload"),
    ])
    .where("id", "=", row.current_job_id);
  if (lock && isPostgresDb(db)) query = query.forUpdate();
  const job = await query.executeTakeFirst();
  if (!job || job.type !== operation || job.resource_ref !== `music-add:${row.id}`)
    throw conflict();
  const payload = parsed(jobPayload, json(job.payload, 4096));
  const matchesRevision =
    payload.revision === row.revision ||
    (row.status === "cancelled" && payload.revision === row.revision - 1);
  const matchesCursor =
    row.status === "applied" ? payload.cursor <= row.total : payload.cursor === row.cursor;
  if (
    payload.requestId !== row.id ||
    payload.actorUserId !== row.actor_user_id ||
    payload.inputHash !== row.input_hash ||
    !matchesRevision ||
    !matchesCursor
  )
    throw conflict();
  return job;
}
async function witnesses(db: Db, loaded: Loaded) {
  const { row, input } = loaded;
  const rows = await db
    .selectFrom("music_add_witnesses")
    .select([
      "group_index",
      "evidence_hash",
      boundedText(db, "evidence_json", 4096).as("evidence_json"),
    ])
    .where("request_id", "=", row.id)
    .where("revision", "=", row.revision)
    .orderBy("group_index")
    .limit(501)
    .execute();
  if (rows.length > row.total) throw conflict();
  const output = new Map<number, Witness>();
  for (const entry of rows) {
    const evidence = parsed(witnessSchema, json(entry.evidence_json, 4096));
    if (
      digest(evidence) !== entry.evidence_hash ||
      evidence.requestId !== row.id ||
      evidence.inputHash !== row.input_hash ||
      evidence.revision !== row.revision ||
      evidence.groupIndex !== entry.group_index ||
      evidence.mbid !== input.releaseGroups[entry.group_index]?.mbid ||
      output.has(entry.group_index)
    )
      throw conflict();
    output.set(entry.group_index, evidence);
  }
  return output;
}
const fresh = (witness: Witness, now = Date.now()) => {
  const at = Date.parse(witness.receivedAt);
  return at <= now + 30_000 && now - at <= 15 * 60_000;
};
async function view(db: Db, loaded: Loaded): Promise<VerifiedMusicAdd> {
  const { row, input } = loaded;
  let status = row.status;
  let result: VerifiedMusicAdd["result"] = null;
  let verified: number;
  if (status === "applied") {
    result = parsed(resultSchema, json(row.result_json, 128_000));
    if (
      row.result_hash !== digest({ requestId: row.id, inputHash: row.input_hash, result }) ||
      result.albums.length !== row.total ||
      result.albums.some((album, index) => album.mbid !== input.releaseGroups[index]?.mbid)
    )
      throw conflict();
    verified = row.total;
  } else {
    if (row.result_json !== null || row.result_hash !== null) throw conflict();
    verified = [...(await witnesses(db, loaded)).values()].filter((witness) =>
      fresh(witness)
    ).length;
    if (status === "queued" || status === "verifying") {
      const job = await currentJob(db, row);
      if (job.cancel_requested === 1 || job.status === "cancelled") status = "cancelled";
      else if (job.status === "failed" || job.status === "succeeded") status = "failed";
      else if (job.status === "running") status = "verifying";
      else if (job.status !== "queued") throw conflict();
    }
  }
  return parsed(verifiedMusicAddSchema, {
    version: 1,
    requestId: row.id,
    artistName: input.name,
    status,
    currentJobId: row.current_job_id,
    verified,
    total: row.total,
    error: status === "failed" ? failureMessage : null,
    result,
  });
}
async function enqueue(
  db: Db,
  row: Pick<
    RequestRow,
    "id" | "actor_user_id" | "input_hash" | "revision" | "cursor" | "correlation_id"
  >
) {
  const payload = {
    version: 1 as const,
    requestId: row.id,
    actorUserId: row.actor_user_id,
    inputHash: row.input_hash,
    revision: row.revision,
    cursor: row.cursor,
  };
  const { id } = await new JobEngine(db).enqueueInTransaction(db, operation, payload, {
    idempotencyKey: `music-add:${row.id}:${row.revision}:${row.cursor}`,
    resourceRef: `music-add:${row.id}`,
    correlationId: row.correlation_id,
    workload: "enrichment",
    maxAttempts: 3,
    timeoutMs: 120_000,
  });
  const job = await db
    .selectFrom("jobs")
    .select("id")
    .where("id", "=", id)
    .where("type", "=", operation)
    .where("payload", "=", JSON.stringify(payload))
    .where("resource_ref", "=", `music-add:${row.id}`)
    .where("cancel_requested", "=", 0)
    .where("status", "in", ["queued", "running"])
    .executeTakeFirst();
  if (!job) throw conflict();
  return id;
}

export async function registerVerifiedMusicAdd(
  db: Db,
  runtime: AddRuntime,
  input: MusicBrainzAdoptionInput,
  actorUserId: string,
  correlationId: string
): Promise<VerifiedMusicAdd> {
  return publicCall(async () => {
    const result = verifiedMusicAddInputSchema.safeParse(input);
    if (!result.success || typeof correlationId !== "string" || correlationId.length > 256)
      throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.review_a_valid_music_add_eb03148b21"), 400);
    const normalized = result.data;
    const inputJson = JSON.stringify(normalized);
    if (Buffer.byteLength(inputJson) > 4_000_000)
      throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.review_a_valid_music_add_eb03148b21"), 400);
    const inputHash = digest(normalized);
    return transaction(db, async (trx) => {
      await authority(trx, runtime, actorUserId);
      await identityLock(trx);
      await authority(trx, runtime, actorUserId);
      const existing = await trx
        .selectFrom("music_add_requests")
        .select("id")
        .where("actor_user_id", "=", actorUserId)
        .where("input_hash", "=", inputHash)
        .where("status", "in", ["queued", "verifying"])
        .executeTakeFirst();
      if (existing) return view(trx, await load(trx, actorUserId, existing.id));
      const now = nowIso();
      const row: RequestRow = {
        id: randomUUID(),
        actor_user_id: actorUserId,
        input_json: inputJson,
        input_hash: inputHash,
        revision: 1,
        cursor: 0,
        total: normalized.releaseGroups.length,
        reverify_rounds: 0,
        status: "queued",
        current_job_id: null,
        error: null,
        result_json: null,
        result_hash: null,
        correlation_id: correlationId,
        created_at: now,
        updated_at: now,
      };
      await trx.insertInto("music_add_requests").values(row).execute();
      const jobId = await enqueue(trx, row);
      await trx
        .updateTable("music_add_requests")
        .set({ current_job_id: jobId })
        .where("id", "=", row.id)
        .execute();
      await authority(trx, runtime, actorUserId);
      return view(trx, await load(trx, actorUserId, row.id));
    });
  });
}

/** Observation requires current administrator ownership, but never a mutation grant or write. */
export async function readVerifiedMusicAdd(
  db: Db,
  actorUserId: string,
  requestId: string
): Promise<VerifiedMusicAdd> {
  return publicCall(() =>
    transaction(
      db,
      async (trx) => {
        await admin(trx, actorUserId);
        return view(trx, await load(trx, actorUserId, requestId));
      },
      true
    )
  );
}

export async function listVerifiedMusicAdds(
  db: Db,
  actorUserId: string
): Promise<{ requests: VerifiedMusicAdd[] }> {
  return publicCall(() =>
    transaction(
      db,
      async (trx) => {
        await admin(trx, actorUserId);
        const rows = await trx
          .selectFrom("music_add_requests")
          .select("id")
          .where("actor_user_id", "=", actorUserId)
          .orderBy("created_at", "desc")
          .orderBy("id", "desc")
          .limit(50)
          .execute();
        const requests: VerifiedMusicAdd[] = [];
        for (const row of rows)
          requests.push(await view(trx, await load(trx, actorUserId, row.id)));
        return { requests };
      },
      true
    )
  );
}

// Controls lock the current job before the request, matching withActiveTransaction lock order.
async function control(
  db: Db,
  runtime: AddRuntime,
  actorUserId: string,
  requestId: string,
  work: (trx: Db, loaded: Loaded) => Promise<VerifiedMusicAdd>
) {
  return publicCall(() =>
    transaction(db, async (trx) => {
      await authority(trx, runtime, actorUserId);
      const initial = await load(trx, actorUserId, requestId);
      if (initial.row.status !== "applied") await currentJob(trx, initial.row, true);
      const loaded = await load(trx, actorUserId, requestId, true);
      if (
        loaded.row.current_job_id !== initial.row.current_job_id ||
        loaded.row.revision !== initial.row.revision
      )
        throw conflict();
      await authority(trx, runtime, actorUserId);
      const result = await work(trx, loaded);
      await authority(trx, runtime, actorUserId);
      return result;
    })
  );
}
export async function cancelVerifiedMusicAdd(
  db: Db,
  runtime: AddRuntime,
  actorUserId: string,
  requestId: string,
  _correlationId: string
): Promise<VerifiedMusicAdd> {
  return control(db, runtime, actorUserId, requestId, async (trx, loaded) => {
    if (loaded.row.status === "applied" || loaded.row.status === "cancelled")
      return view(trx, loaded);
    if (loaded.row.revision === 2147483647) throw conflict();
    await trx
      .updateTable("jobs")
      .set({ cancel_requested: 1 })
      .where("id", "=", loaded.row.current_job_id)
      .where("status", "in", ["queued", "running"])
      .execute();
    await trx
      .updateTable("jobs")
      .set({ status: "cancelled", finished_at: nowIso() })
      .where("id", "=", loaded.row.current_job_id)
      .where("status", "=", "queued")
      .execute();
    const next = loaded.row.revision + 1;
    for (const entry of (await witnesses(trx, loaded)).values()) {
      const copied = { ...entry, revision: next };
      await trx
        .insertInto("music_add_witnesses")
        .values({
          request_id: requestId,
          revision: next,
          group_index: entry.groupIndex,
          evidence_json: JSON.stringify(copied),
          evidence_hash: digest(copied),
        })
        .execute();
    }
    await trx
      .updateTable("music_add_requests")
      .set({ status: "cancelled", revision: next, updated_at: nowIso(), error: null })
      .where("id", "=", requestId)
      .execute();
    return view(trx, await load(trx, actorUserId, requestId));
  });
}
async function nextRevision(
  db: Db,
  loaded: Loaded,
  evidence: Map<number, Witness>,
  rounds: number,
  correlationId: string
) {
  const { row } = loaded;
  if (row.revision === 2147483647) throw conflict();
  const next = row.revision + 1;
  const now = Date.now();
  const retained = [...evidence.values()].filter((entry) => fresh(entry, now));
  for (const entry of retained) {
    const copied = { ...entry, revision: next };
    await db
      .insertInto("music_add_witnesses")
      .values({
        request_id: row.id,
        revision: next,
        group_index: entry.groupIndex,
        evidence_json: JSON.stringify(copied),
        evidence_hash: digest(copied),
      })
      .execute();
  }
  const present = new Set(retained.map((entry) => entry.groupIndex));
  let cursor = 0;
  while (cursor < row.total && present.has(cursor)) cursor++;
  const jobId = await enqueue(db, {
    ...row,
    revision: next,
    cursor,
    correlation_id: correlationId,
  });
  await db
    .updateTable("music_add_requests")
    .set({
      status: "queued",
      revision: next,
      cursor,
      reverify_rounds: rounds,
      current_job_id: jobId,
      correlation_id: correlationId,
      error: null,
      updated_at: nowIso(),
    })
    .where("id", "=", row.id)
    .execute();
}
export async function resumeVerifiedMusicAdd(
  db: Db,
  runtime: AddRuntime,
  actorUserId: string,
  requestId: string,
  correlationId: string
): Promise<VerifiedMusicAdd> {
  if (typeof correlationId !== "string" || correlationId.length > 256)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_music_add_request_658604c7f8"), 400);
  return control(db, runtime, actorUserId, requestId, async (trx, loaded) => {
    const current = await view(trx, loaded);
    if (current.status !== "failed" && current.status !== "cancelled") throw conflict();
    await nextRevision(trx, loaded, await witnesses(trx, loaded), 0, correlationId);
    return view(trx, await load(trx, actorUserId, requestId));
  });
}

/** Read-only completion replay; never grants authority to resume unfinished verification. */
export async function readCommittedVerifiedMusicAdd(
  db: Db,
  job: JobContext
): Promise<VerifiedMusicAdd | null> {
  return publicCall(() =>
    transaction(
      db,
      async (trx) => {
        const payload = parsed(jobPayload, job.payload);
        const replay = await load(trx, payload.actorUserId, payload.requestId);
        if (replay.row.input_hash !== payload.inputHash || replay.row.revision !== payload.revision)
          throw conflict();
        if (replay.row.status !== "applied") return null;
        if (replay.row.current_job_id !== job.jobId || replay.row.cursor !== replay.row.total)
          throw conflict();
        const stored = await currentJob(trx, replay.row);
        if (digest(parsed(jobPayload, json(stored.payload, 4096))) !== digest(payload))
          throw conflict();
        return view(trx, replay);
      },
      true
    )
  );
}

/** Exactly one fresh group per invocation; continuations are committed with their witness. */
export async function executeVerifiedMusicAdd(
  db: Db,
  runtime: AddRuntime,
  job: JobContext
): Promise<VerifiedMusicAdd> {
  let committedEvent: DomainEvent | undefined;
  const result = await publicCall(async () => {
    const payload = parsed(jobPayload, job.payload);
    const receipt = await readCommittedVerifiedMusicAdd(db, job);
    if (receipt) return receipt;
    if (!job.withActiveTransaction || !job.assertActive) throw conflict();
    const active = async (trx: Db) => {
      job.signal.throwIfAborted();
      await job.assertActive!(trx);
      const loaded = await load(trx, payload.actorUserId, payload.requestId, true);
      const row = loaded.row;
      if (
        (row.status !== "queued" && row.status !== "verifying") ||
        row.current_job_id !== job.jobId ||
        row.revision !== payload.revision ||
        row.input_hash !== payload.inputHash ||
        row.cursor !== payload.cursor
      )
        throw conflict();
      const stored = await currentJob(trx, row);
      if (stored.status !== "running" || stored.cancel_requested !== 0) throw conflict();
      await authority(trx, runtime, payload.actorUserId);
      return loaded;
    };
    const initial = await job.withActiveTransaction(async (trx) => {
      const loaded = await active(trx);
      const evidence = await witnesses(trx, loaded);
      for (let index = 0; index < loaded.row.cursor; index++)
        if (!evidence.has(index)) throw conflict();
      return { loaded, evidence };
    });
    const { row, input } = initial.loaded;
    let witness: Witness | undefined;
    if (row.cursor < row.total && !initial.evidence.has(row.cursor)) {
      const group = input.releaseGroups[row.cursor]!;
      const response = await runtime.metadata.fetchProvider(
        "musicbrainz",
        { domain: "music", aliasValue: group.mbid },
        { fresh: true, priority: "foreground", signal: job.signal }
      );
      const aliases = response.aliases?.filter((alias) => alias.namespace === "music") ?? [];
      if (
        response.noMatch ||
        aliases.length !== 1 ||
        typeof aliases[0]!.value !== "string" ||
        aliases[0]!.value.toLowerCase() !== group.mbid
      )
        throw conflict();
      const temporal = parsed(
        z
          .object({
            year: z.number().int().min(1).max(9999).nullable().optional(),
            firstReleaseDate: partialDate.nullable().optional(),
          })
          .refine(
            (value) =>
              value.firstReleaseDate == null ||
              value.year === undefined ||
              value.year === Number(value.firstReleaseDate.slice(0, 4))
          ),
        response.fields
      );
      const date = temporal.firstReleaseDate ?? null;
      witness = parsed(witnessSchema, {
        version: 1,
        requestId: row.id,
        inputHash: row.input_hash,
        revision: row.revision,
        groupIndex: row.cursor,
        mbid: group.mbid,
        year: temporal.year ?? (date ? Number(date.slice(0, 4)) : null),
        firstReleaseDate: date,
        confidence: response.confidence ?? 0.8,
        receivedAt: nowIso(),
      });
    }
    return job.withActiveTransaction(async (trx) => {
      const loaded = await active(trx);
      if (witness)
        await trx
          .insertInto("music_add_witnesses")
          .values({
            request_id: row.id,
            revision: row.revision,
            group_index: row.cursor,
            evidence_json: JSON.stringify(witness),
            evidence_hash: digest(witness),
          })
          .execute();
      const evidence = await witnesses(trx, loaded);
      let cursor = row.cursor;
      while (cursor < row.total && evidence.has(cursor)) cursor++;
      if (cursor < row.total) {
        const jobId = await enqueue(trx, { ...loaded.row, cursor });
        await trx
          .updateTable("music_add_requests")
          .set({ cursor, current_job_id: jobId, status: "verifying", updated_at: nowIso() })
          .where("id", "=", row.id)
          .execute();
      } else if ([...evidence.values()].some((entry) => !fresh(entry))) {
        if (row.reverify_rounds >= 3) {
          await trx
            .updateTable("music_add_requests")
            .set({ status: "failed", error: failureMessage, updated_at: nowIso() })
            .where("id", "=", row.id)
            .execute();
        } else
          await nextRevision(
            trx,
            loaded,
            evidence,
            row.reverify_rounds + 1,
            loaded.row.correlation_id
          );
      } else {
        if (evidence.size !== row.total) throw conflict();
        const trusted: MusicBrainzAdoptionInput = {
          mbid: input.mbid,
          name: input.name,
          monitored: input.monitored,
          ...(input.sortName !== undefined ? { sortName: input.sortName } : {}),
          releaseGroups: input.releaseGroups.map((group, index) => {
            const proof = evidence.get(index)!;
            return {
              mbid: group.mbid,
              title: group.title,
              albumType: group.albumType,
              monitored: group.monitored,
              year: proof.year,
              firstReleaseDate: proof.firstReleaseDate,
              ...(group.primaryType !== undefined ? { primaryType: group.primaryType } : {}),
              ...(group.secondaryTypes !== undefined
                ? { secondaryTypes: group.secondaryTypes }
                : {}),
            };
          }),
        };
        const dateEvidence = new Map(
          [...evidence.values()].map((entry) => [
            entry.mbid,
            { fetchedAt: entry.receivedAt, confidence: entry.confidence },
          ])
        );
        await authority(trx, runtime, payload.actorUserId);
        // Adoption's global alias lock must be acquired before the last freshness check.
        await identityLock(trx);
        if ([...evidence.values()].some((entry) => !fresh(entry))) throw conflict();
        await authority(trx, runtime, payload.actorUserId);
        const receipt = await adoptMusicBrainz(trx, trusted, loaded.row.correlation_id, {
          dateEvidence,
        });
        parsed(resultSchema, receipt);
        await authority(trx, runtime, payload.actorUserId);
        committedEvent = await new EventLog(trx).append("music.artist.verified-added", {
          jobId: job.jobId,
          resourceRef: `music-add:${row.id}`,
          correlationId: loaded.row.correlation_id,
          payload: {
            requestId: row.id,
            actorUserId: row.actor_user_id,
            inputHash: row.input_hash,
            artistId: receipt.artistId,
            albums: receipt.albums.length,
            trackJobs: receipt.trackJobs,
          },
        });
        await trx
          .updateTable("music_add_requests")
          .set({
            status: "applied",
            cursor: row.total,
            error: null,
            result_json: JSON.stringify(receipt),
            result_hash: digest({ requestId: row.id, inputHash: row.input_hash, result: receipt }),
            updated_at: nowIso(),
          })
          .where("id", "=", row.id)
          .execute();
        if ([...evidence.values()].some((entry) => !fresh(entry))) throw conflict();
      }
      await authority(trx, runtime, payload.actorUserId);
      await job.assertActive!(trx);
      return view(trx, await load(trx, payload.actorUserId, row.id));
    });
  });
  if (committedEvent && runtime.events) {
    try {
      await runtime.events.publishCommitted(committedEvent);
    } catch {
      /* Durable receipt and audit own recovery. */
    }
  }
  return result;
}
