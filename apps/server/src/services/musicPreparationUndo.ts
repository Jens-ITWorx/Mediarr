import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import { z } from "zod";
import { AppError, ErrorCode, musicPreparationUndoInputSchema } from "@mediarr/contracts";
import {
  hasConsistentReadIsolation,
  isPostgresDb,
  sql,
  type Db,
  type Database,
} from "@mediarr/database";
import {
  MusicRepresentationWriteError,
  withMusicRepresentationWrite,
  withRepresentationWrite,
} from "@mediarr/domain";
import { assertCapability } from "@mediarr/effects";
import { EventLog, type DomainEvent } from "@mediarr/jobs";
import { readMusicRepresentationReadiness } from "./musicRepresentationReadiness.js";
import type { Runtime } from "./runtime.js";

type UndoRuntime = Pick<Runtime, "authorizeDatabaseMutation"> & {
  events: Pick<Runtime["events"], "publishCommitted">;
};
type ConsumerScan = {
  [K in keyof Database]: readonly [K, readonly (keyof Database[K] & string)[]];
}[keyof Database];
const uuid = z.string().uuid();
const rowSchema = z
  .object({
    id: uuid,
    edition_id: uuid,
    profile_id: uuid,
    root_folder_id: uuid,
    slot_key: z.string().min(1).max(32),
    audio_target: z.string().min(1).max(512),
    configuration_revision: z.string().regex(/^[a-f0-9]{64}$/),
    status: z.literal("prepared"),
    created_at: z.string().min(1).max(64),
  })
  .strict();
const conflict = () =>
  new AppError(
    ErrorCode.CONFLICT,
    applicationMessage("apiMessage.preparation_changed_or_has_consumer_7374b8a7a7"),
    409
  );
function admissionFailure(error: unknown): never {
  const code = error && typeof error === "object" && "code" in error ? error.code : null;
  if (
    error instanceof MusicRepresentationWriteError ||
    [
      "SQLITE_BUSY",
      "SQLITE_BUSY_SNAPSHOT",
      "SQLITE_LOCKED",
      "55P03",
      "40001",
      "40P01",
      "22P02",
      "22P05",
      "54001",
    ].includes(String(code))
  )
    throw conflict();
  throw error;
}
const held = "This preparation has file, transfer, job or journal evidence and cannot be undone.";
const bounded = (db: Db, column: string, max: number) => {
  const bytes = isPostgresDb(db)
    ? sql`octet_length(${sql.ref(column)})`
    : sql`length(cast(${sql.ref(column)} as blob))`;
  return sql<string | null>`case when ${bytes} <= ${max} then ${sql.ref(column)} else null end`;
};
async function authority(db: Db, runtime: UndoRuntime, actorUserId: string) {
  const verify = async () => {
    let actor = db
      .selectFrom("users")
      .select("id")
      .where("id", "=", actorUserId)
      .where("role", "=", "admin")
      .where("disabled_at", "is", null);
    if (db.isTransaction && isPostgresDb(db)) actor = actor.forShare().noWait();
    if (!(await actor.executeTakeFirst()))
      throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
    let settings = db
      .selectFrom("app_settings")
      .select(["key", bounded(db, "value", 32).as("value")])
      .where("key", "in", ["runtime.mode", "runtime.denyAllSideEffects"]);
    if (db.isTransaction && isPostgresDb(db)) settings = settings.forShare().noWait();
    for (const row of await settings.execute())
      if (
        (row.key === "runtime.denyAllSideEffects" && row.value !== "0") ||
        (row.key === "runtime.mode" &&
          !["normal", "paused", "maintenance", "safe", "drain"].includes(row.value ?? ""))
      )
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.preparation_undo_is_disabled_in_992b7f8e80"),
          503
        );
  };
  await verify();
  const grant = await runtime.authorizeDatabaseMutation(db, "music.rendition.unprepare");
  if (!grant)
    throw new AppError(
      ErrorCode.EFFECT_DENIED,
      applicationMessage("apiMessage.preparation_undo_is_disabled_in_992b7f8e80"),
      503
    );
  assertCapability(grant, "DB_MUTATE", "music.rendition.unprepare");
  await verify();
}
async function configuration(db: Db, albumId: string) {
  if (
    !(await db
      .selectFrom("album_groups")
      .select("identity_id")
      .where("identity_id", "=", albumId)
      .executeTakeFirst())
  )
    throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_album_not_found_d6403c7984"), 404);
  const editions = await db
    .selectFrom("album_editions")
    .select(bounded(db, "id", 36).as("id"))
    .where("album_group_identity_id", "=", albumId)
    .orderBy("id")
    .limit(65)
    .execute();
  if (
    !editions.length ||
    editions.length > 64 ||
    editions.some((row) => !uuid.safeParse(row.id).success)
  )
    throw conflict();
  const editionIds = editions.map((row) => row.id!);
  const rows = await db
    .selectFrom("music_representations")
    .select(bounded(db, "id", 36).as("id"))
    .select(bounded(db, "edition_id", 36).as("edition_id"))
    .select(bounded(db, "status", 16).as("status"))
    .select(bounded(db, "profile_id", 36).as("profile_id"))
    .select(bounded(db, "root_folder_id", 36).as("root_folder_id"))
    .select(bounded(db, "slot_key", 32).as("slot_key"))
    .select(bounded(db, "audio_target", 512).as("audio_target"))
    .select(bounded(db, "configuration_revision", 64).as("configuration_revision"))
    .select(bounded(db, "created_at", 64).as("created_at"))
    .where("edition_id", "in", editionIds)
    .orderBy("id")
    .limit(65)
    .execute();
  const parsed = z.array(rowSchema).min(1).max(64).safeParse(rows);
  if (!parsed.success) throw conflict();
  const slots = parsed.data;
  if (
    new Set(slots.map((row) => row.edition_id)).size !== 1 ||
    new Set(slots.map((row) => row.profile_id)).size !== 1 ||
    new Set(slots.map((row) => row.configuration_revision)).size !== 1 ||
    new Set(slots.map((row) => row.slot_key)).size !== slots.length
  )
    throw conflict();
  return {
    albumId,
    editionIds,
    slots,
    revision: createHash("sha256")
      .update(JSON.stringify({ albumId, editionIds, slots }))
      .digest("hex"),
  };
}
type Configuration = Awaited<ReturnType<typeof configuration>>;
async function hasConsumers(db: Db, current: Configuration) {
  const ids = current.slots.map((row) => row.id);
  if (
    await db
      .selectFrom("music_rendition_desired_assignments")
      .select("representation_id")
      .where("representation_id", "in", ids)
      .limit(1)
      .executeTakeFirst()
  )
    return true;
  for (const table of ["music_representation_files", "music_rendition_imports"] as const)
    if (
      await db
        .selectFrom(table)
        .select(sql<number>`1`.as("present"))
        .where((eb) =>
          eb.or([
            eb("representation_id", "in", ids),
            eb("edition_id", "in", current.editionIds),
            eb(
              "track_id",
              "in",
              eb
                .selectFrom("tracks")
                .select("id")
                .where("album_edition_id", "in", current.editionIds)
            ),
          ])
        )
        .limit(1)
        .executeTakeFirst()
    )
      return true;
  if (
    await db
      .selectFrom("music_import_fulfillments")
      .select(sql<number>`1`.as("present"))
      .where((eb) =>
        eb.or([
          eb("edition_id", "in", current.editionIds),
          eb(
            "track_id",
            "in",
            eb.selectFrom("tracks").select("id").where("album_edition_id", "in", current.editionIds)
          ),
        ])
      )
      .limit(1)
      .executeTakeFirst()
  )
    return true;
  if (
    await db
      .selectFrom("music_file_assignments")
      .select(sql<number>`1`.as("present"))
      .where((eb) =>
        eb.or([
          eb("album_identity_id", "=", current.albumId),
          eb("edition_id", "in", current.editionIds),
        ])
      )
      .limit(1)
      .executeTakeFirst()
  )
    return true;
  if (
    await db
      .selectFrom("track_file_mappings")
      .innerJoin("tracks", "tracks.id", "track_file_mappings.track_id")
      .select(sql<number>`1`.as("present"))
      .where("tracks.album_edition_id", "in", current.editionIds)
      .limit(1)
      .executeTakeFirst()
  )
    return true;
  if (
    await db
      .selectFrom("soulseek_transfers")
      .select("id")
      .where("album_identity_id", "=", current.albumId)
      .limit(1)
      .executeTakeFirst()
  )
    return true;
  // Historical/failed records are still consumers. Opaque payloads stay in SQL, never hydrated.
  const tokens = [current.albumId, ...current.editionIds, ...ids].map((id) => id.toLowerCase());
  if (
    await db
      .selectFrom("policy_assignments")
      .select("id")
      .where("scope_type", "=", "representation")
      .where("scope_id", "in", ids)
      .limit(1)
      .executeTakeFirst()
  )
    return true;
  const scans = [
    ["jobs", ["resource_ref", "idempotency_key"]],
    ["grabs", ["resource_ref", "representation_slot_id"]],
    ["soulseek_transfers", ["resource_ref"]],
    ["soulseek_candidate_snapshots", ["resource_ref"]],
    ["rename_operations", ["resource_ref"]],
    ["staged_derivations", ["resource_ref"]],
    ["ownership_claims", ["owner_ref"]],
    ["acquisition_delays", ["resource_ref", "slot_id"]],
    ["recovery_rehunts", ["resource_ref", "representation"]],
    ["deletion_tombstones", ["resource_ref", "identity_id"]],
    ["search_attempts", ["resource_ref", "representation_slot"]],
    ["decision_snapshots", ["resource_ref"]],
  ] as const satisfies readonly ConsumerScan[];
  for (const [table, columns] of scans) {
    const clauses = columns.flatMap((column) =>
      tokens.map((token) => sql`lower(cast(${sql.ref(column)} as text)) like ${`%${token}%`}`)
    );
    const unrelatedMetadata = table === "jobs" ? sql`type != 'music.metadata-review'` : sql`true`;
    if (
      (
        await sql`select 1 as present from ${sql.table(table)} where ${unrelatedMetadata} and (${sql.join(clauses, sql` or `)}) limit 1`.execute(
          db
        )
      ).rows.length
    )
      return true;
  }
  const jsonScans = [
    ["jobs", ["payload", "result"]],
    ["job_schedules", ["payload"]],
    ["soulseek_transfers", ["candidate"]],
    ["soulseek_candidate_snapshots", ["candidate", "match_evidence", "completeness"]],
    ["rename_operations", ["payload"]],
    ["staged_derivations", ["intent", "placement_plan"]],
    ["import_plans", ["plan"]],
    ["resource_leases", ["keys"]],
    ["search_attempts", ["intent", "plan"]],
    ["decision_snapshots", ["candidates"]],
  ] as const satisfies readonly ConsumerScan[];
  for (const [table, columns] of jsonScans) {
    const unrelatedMetadata =
      table === "jobs"
        ? sql`type != 'music.metadata-review'`
        : table === "job_schedules"
          ? sql`job_type != 'music.metadata-review'`
          : sql`true`;
    const clauses = columns.map((column) => {
      const ref = sql.ref(`${table}.${column}`);
      const bytes = isPostgresDb(db)
        ? sql`octet_length(${ref})`
        : sql`length(cast(${ref} as blob))`;
      // A known sibling's file-list snapshot may be larger; still inspect every decoded witness.
      // Unknown scope retains the conservative limit, and a cross-binding is never exempted.
      const maximum =
        table === "soulseek_candidate_snapshots"
          ? sql`case when exists (select 1 from album_groups as sibling where sibling.identity_id != ${current.albumId} and ${sql.ref(`${table}.resource_ref`)} = 'album:' || sibling.identity_id) then 8388608 else 262144 end`
          : sql`262144`;
      const matches = sql.join(
        tokens.map((token) =>
          isPostgresDb(db)
            ? sql`lower(witness.item #>> '{}') like ${`%${token}%`}`
            : sql`lower(cast(witness.atom as text)) like ${`%${token}%`} or lower(cast(witness.key as text)) like ${`%${token}%`}`
        ),
        sql` or `
      );
      return isPostgresDb(db)
        ? sql`case when ${ref} is null then false when ${bytes} > ${maximum} then true when ${ref} is json with unique keys then exists (select 1 from jsonb_path_query(jsonb_build_array(cast(${ref} as jsonb)), 'strict $.**') as witness(item) where ${matches}) else true end`
        : sql`case when ${ref} is null then false when typeof(${ref}) != 'text' or ${bytes} > ${maximum} then true when json_valid(${ref}) then exists (select 1 from json_tree(${ref}) as witness where ${matches}) else true end`;
    });
    if (
      (
        await sql`select 1 as present from ${sql.table(table)} where ${unrelatedMetadata} and (${sql.join(clauses, sql` or `)}) limit 1`.execute(
          db
        )
      ).rows.length
    )
      return true;
  }
  return false;
}
async function review(db: Db, runtime: UndoRuntime, albumId: string, actorUserId: string) {
  const current = await configuration(db, albumId);
  let reason: string | null = (await hasConsumers(db, current)) ? held : null;
  try {
    await authority(db, runtime, actorUserId);
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    reason = error.message;
  }
  return {
    version: 1 as const,
    albumId,
    revision: current.revision,
    canActivate: false as const,
    slots: current.slots.map((row) => ({
      id: row.id,
      editionId: row.edition_id,
      key: row.slot_key,
    })),
    access: { canUndo: reason === null, reason },
  };
}
export async function previewMusicPreparationUndo(
  db: Db,
  runtime: UndoRuntime,
  albumId: string,
  actorUserId: string
) {
  if (!uuid.safeParse(albumId).success) throw conflict();
  if (db.isTransaction) throw conflict();
  const transaction = db.transaction();
  return (isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction)
    .execute((trx) => review(trx, runtime, albumId, actorUserId))
    .catch(admissionFailure);
}
export async function undoMusicPreparation(
  db: Db,
  runtime: UndoRuntime,
  input: { albumId: string; actorUserId: string; correlationId: string; change: unknown }
) {
  const parsed = musicPreparationUndoInputSchema.safeParse(input.change);
  if (
    !parsed.success ||
    !uuid.safeParse(input.albumId).success ||
    !uuid.safeParse(input.actorUserId).success
  )
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_preparation_undo_review_6d3ceb340a"), 400);
  if (db.isTransaction) throw conflict();
  let event: DomainEvent | undefined;
  const transaction = db.transaction();
  await (isPostgresDb(db) ? transaction.setIsolationLevel("read committed") : transaction)
    .execute((trx) =>
      withRepresentationWrite(trx, async (fenced) => {
        if (isPostgresDb(fenced) && (await hasConsistentReadIsolation(fenced))) throw conflict();
        await authority(fenced, runtime, input.actorUserId);
        const initial = await configuration(fenced, input.albumId);
        if (initial.revision !== parsed.data.expectedRevision) throw conflict();
        // The immutable representation writer verifies each row; its locks live until TX commit.
        // Delete only AFTER those callbacks, so no existing writer exemption is weakened.
        for (const row of initial.slots)
          await withMusicRepresentationWrite(
            fenced,
            { albumId: input.albumId, editionId: row.edition_id, representationId: row.id },
            async () => {}
          );
        const current = await configuration(fenced, input.albumId);
        const fence = await fenced
          .selectFrom("app_settings")
          .select(bounded(fenced, "value", 64).as("value"))
          .where("key", "=", "representation.config.write-lock")
          .executeTakeFirstOrThrow();
        if (!uuid.safeParse(fence.value).success) throw conflict();
        if (current.revision !== initial.revision || (await hasConsumers(fenced, current)))
          throw conflict();
        event = await new EventLog(fenced).append("music.renditions.unprepared", {
          resourceRef: `album:${input.albumId}`,
          correlationId: input.correlationId,
          payload: {
            actorUserId: input.actorUserId,
            albumId: input.albumId,
            reviewedRevision: current.revision,
            representationIds: current.slots.map((row) => row.id),
          },
        });
        await authority(fenced, runtime, input.actorUserId);
        if (
          (await configuration(fenced, input.albumId)).revision !== current.revision ||
          (await hasConsumers(fenced, current))
        )
          throw conflict();
        const removed = await fenced
          .deleteFrom("music_representations")
          .where(
            "id",
            "in",
            current.slots.map((row) => row.id)
          )
          .executeTakeFirst();
        if (Number(removed.numDeletedRows) !== current.slots.length) throw conflict();
        await authority(fenced, runtime, input.actorUserId);
        const finalEditions = await fenced
          .selectFrom("album_editions")
          .select(bounded(fenced, "id", 36).as("id"))
          .where("album_group_identity_id", "=", input.albumId)
          .orderBy("id")
          .limit(65)
          .execute();
        if (
          JSON.stringify(finalEditions.map((row) => row.id)) !== JSON.stringify(current.editionIds)
        )
          throw conflict();
        if (
          (await hasConsumers(fenced, current)) ||
          (await fenced
            .selectFrom("music_representations")
            .select("id")
            .where("edition_id", "in", current.editionIds)
            .limit(1)
            .executeTakeFirst())
        )
          throw conflict();
        const finalFence = await fenced
          .selectFrom("app_settings")
          .select(bounded(fenced, "value", 64).as("value"))
          .where("key", "=", "representation.config.write-lock")
          .executeTakeFirstOrThrow();
        if (finalFence.value !== fence.value) throw conflict();
      })
    )
    .catch(admissionFailure);
  if (event)
    try {
      await runtime.events.publishCommitted(event);
    } catch {
      /* Durable audit remains authoritative. */
    }
  return readMusicRepresentationReadiness(db, input.albumId);
}
