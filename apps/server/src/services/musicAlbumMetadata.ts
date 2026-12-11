import { applicationMessage } from "@mediarr/contracts/api-messages";
import { z } from "zod";
import { AppError, ErrorCode, isPartialCalendarDate } from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import {
  getLibraryMetadata,
  readAlbumMetadataReadiness,
  saveLibraryMetadata,
  unlockLibraryMetadata,
  withLibraryMetadataWrite,
} from "@mediarr/domain";
import { assertCapability } from "@mediarr/effects";
import { EventLog, type DomainEvent } from "@mediarr/jobs";
import type { Runtime } from "./runtime.js";

type MetadataRuntime = Pick<Runtime, "authorizeDatabaseMutation" | "events">;
type Target = { albumId: string; actorUserId: string };
export { authority as assertMusicAlbumMetadataAuthority };
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const changes = z
  .object({
    title: z.string().trim().min(1).max(1000).optional(),
    year: z.number().int().min(1).max(9999).nullable().optional(),
    firstReleaseDate: z.string().max(10).refine(isPartialCalendarDate).nullable().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.title !== undefined || value.year !== undefined || value.firstReleaseDate !== undefined
  );
const edit = z.discriminatedUnion("action", [
  z.object({ action: z.literal("save"), expectedRevision: revision, changes }).strict(),
  z
    .object({
      action: z.literal("unlock"),
      expectedRevision: revision,
      field: z.enum(["title", "year", "firstReleaseDate"]),
    })
    .strict(),
]);

async function authority(db: Db, runtime: MetadataRuntime, actorUserId: string, lock = false) {
  let query = db
    .selectFrom("users")
    .select("id")
    .where("id", "=", actorUserId)
    .where("role", "=", "admin")
    .where("disabled_at", "is", null);
  if (lock && isPostgresDb(db)) query = query.forShare().noWait();
  const verify = async () => {
    if (!(await query.executeTakeFirst()))
      throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
    const bytes = isPostgresDb(db) ? sql`octet_length(value)` : sql`length(cast(value as blob))`;
    let modes = db
      .selectFrom("app_settings")
      .select([
        "key",
        sql<string | null>`case when ${bytes} <= 32 then value else null end`.as("value"),
      ])
      .where("key", "in", ["runtime.mode", "runtime.denyAllSideEffects"]);
    if (lock && isPostgresDb(db)) modes = modes.forShare().noWait();
    for (const setting of await modes.execute()) {
      if (
        (setting.key === "runtime.denyAllSideEffects" && setting.value !== "0") ||
        (setting.key === "runtime.mode" &&
          !["normal", "paused", "maintenance", "safe", "drain"].includes(setting.value ?? ""))
      )
        throw new AppError(
          ErrorCode.EFFECT_DENIED,
          applicationMessage("apiMessage.metadata_editing_is_disabled_in_e51922eee1"),
          503
        );
    }
  };
  await verify();
  const grant = await runtime.authorizeDatabaseMutation(db, "music.album-metadata.update");
  if (!grant)
    throw new AppError(
      ErrorCode.EFFECT_DENIED,
      applicationMessage("apiMessage.metadata_editing_is_disabled_in_e51922eee1"),
      503
    );
  assertCapability(grant, "DB_MUTATE", "music.album-metadata.update");
  await verify();
}

async function view(db: Db, runtime: MetadataRuntime, target: Target) {
  const snapshot = await getLibraryMetadata(db, "album", target.albumId);
  const readiness = await readAlbumMetadataReadiness(db, target.albumId);
  let reason = readiness.reason;
  try {
    await authority(db, runtime, target.actorUserId);
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    reason = error.message;
  }
  return { ...snapshot, access: { canEdit: readiness.canChange && reason === null, reason } };
}

export async function readMusicAlbumMetadataView(db: Db, runtime: MetadataRuntime, target: Target) {
  if (db.isTransaction) return view(db, runtime, target);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute((trx) => view(trx, runtime, target));
}

export async function editMusicAlbumMetadata(
  db: Db,
  runtime: MetadataRuntime,
  input: Target & { correlationId: string; change: unknown }
) {
  const parsed = edit.safeParse(input.change);
  if (!parsed.success)
    throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_album_metadata_review_b77d673720"), 400);
  const change = parsed.data;
  let event: DomainEvent | undefined;
  const result = await withLibraryMetadataWrite(db, input.albumId, async (trx, domain) => {
    if (domain !== "album") throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_album_not_found_d6403c7984"), 404);
    await authority(trx, runtime, input.actorUserId, true);
    const before = await view(trx, runtime, input);
    if (!before.access.canEdit) await authority(trx, runtime, input.actorUserId, true);
    if (!before.access.canEdit || before.revision !== change.expectedRevision)
      throw new AppError(
        ErrorCode.CONFLICT,
        before.access.reason ?? "Album metadata changed; review current values",
        409
      );
    if (change.action === "save")
      await saveLibraryMetadata(trx, "album", input.albumId, change.expectedRevision, {
        ...(change.changes.title !== undefined ? { title: change.changes.title } : {}),
        ...(change.changes.year !== undefined ? { year: change.changes.year } : {}),
        ...(change.changes.firstReleaseDate !== undefined
          ? { firstReleaseDate: change.changes.firstReleaseDate }
          : {}),
      });
    else
      await unlockLibraryMetadata(
        trx,
        "album",
        input.albumId,
        change.expectedRevision,
        change.field
      );
    await authority(trx, runtime, input.actorUserId, true);
    const after = await view(trx, runtime, input);
    if (!after.access.canEdit) {
      await authority(trx, runtime, input.actorUserId, true);
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.album_metadata_is_no_longer_926b1070c2"),
        409
      );
    }
    event = await new EventLog(trx).append("music.album-metadata.updated", {
      resourceRef: `album:${input.albumId}`,
      correlationId: input.correlationId,
      payload: {
        actorUserId: input.actorUserId,
        albumId: input.albumId,
        action: change.action,
        fields: change.action === "save" ? Object.keys(change.changes) : [change.field],
        reviewedRevision: before.revision,
        revision: after.revision,
      },
    });
    await authority(trx, runtime, input.actorUserId, true);
    const fresh = await getLibraryMetadata(trx, "album", input.albumId);
    const readiness = await readAlbumMetadataReadiness(trx, input.albumId);
    if (fresh.revision !== after.revision || !readiness.canChange)
      throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.album_metadata_changed_review_current_d0f25934dc"), 409);
    return { ...fresh, access: after.access };
  }).catch((error: unknown) => {
    const code = error && typeof error === "object" && "code" in error ? error.code : null;
    if (["SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT", "SQLITE_LOCKED"].includes(String(code)))
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.album_metadata_is_being_changed_e54ab8abea"),
        409
      );
    throw error;
  });
  if (event) {
    try {
      await runtime.events.publishCommitted(event);
    } catch {
      /* Committed metadata and audit remain authoritative if notification fails. */
    }
  }
  return result;
}
