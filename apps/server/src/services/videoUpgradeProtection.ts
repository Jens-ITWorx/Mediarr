import { AppError, ErrorCode, videoUpgradeProtectionWriteSchema, videoUpgradeProtectionSnapshotSchema, videoUpgradeProtectionReceiptSchema, type VideoUpgradeProtectionSnapshot, type VideoUpgradeProtectionReceipt } from "@mediarr/contracts";
import { isPostgresDb, nowIso, sql, type Db } from "@mediarr/database";
import { initialVideoProtectionRevision, lockVideoUpgradeParents, readVideoUpgradeProtectionRow, videoProtectionDigest, videoUpgradeActivationState, upgradeProtectionConflict, type VideoUpgradeKind } from "@mediarr/domain";

/** Negative privacy predicates require graph fences: adult_scenes.file_asset_id has no FK.
 * These short metadata-only SHARE NOWAIT locks perform no full-table read and never span IO.
 */
export async function lockVideoUpgradePrivacyGraph(db: Db, kind: VideoUpgradeKind, actorId: string): Promise<void> {
  if (!db.isTransaction) throw new Error("Video privacy proof requires an owning transaction");
  if (!isPostgresDb(db)) return;
  const tables = kind === "movie"
    ? ["adult_scenes", "movie_editions", "movie_representations", "movie_edition_files", "movie_representation_files"]
    : ["adult_scenes", "episodes", "episode_representations", "episode_file_mappings", "episode_representation_files"];
  for (const table of tables.sort()) await sql`lock table ${sql.table(table)} in share mode nowait`.execute(db);
  await db.selectFrom("app_settings").select("key").where("key", "=", "adult.enabled").forShare().noWait().execute();
  await db.selectFrom("user_permissions").select("permission").where("user_id", "=", actorId).where("permission", "=", "adult").forShare().noWait().execute();
}

export async function readVideoUpgradeProtection(db: Db, kind: VideoUpgradeKind, id: string, signal?: AbortSignal): Promise<VideoUpgradeProtectionSnapshot> {
  signal?.throwIfAborted();
  const parent = await db.selectFrom(kind === "movie" ? "movies" : "series").select("identity_id").where("identity_id", "=", id).executeTakeFirst();
  if (!parent) throw new AppError(ErrorCode.NOT_FOUND, "Video title not found", 404);
  const row = await readVideoUpgradeProtectionRow(db, kind, id), activationState = await videoUpgradeActivationState(db, kind, id);
  signal?.throwIfAborted();
  return videoUpgradeProtectionSnapshotSchema.parse({ kind, id, protected: row?.protected === 1, revision: row?.revision ?? initialVideoProtectionRevision(kind, id), updatedAt: row?.updated_at ?? null, activationState });
}
export async function setVideoUpgradeProtection(db: Db, kind: VideoUpgradeKind, id: string, input: unknown, actorId: string, authorize: (transaction: Db) => Promise<void>, privacy: (transaction: Db) => Promise<void>): Promise<VideoUpgradeProtectionReceipt> {
  const body = videoUpgradeProtectionWriteSchema.parse(input), requestDigest = videoProtectionDigest([kind, id, actorId, body]);
  try {
    return await db.transaction().execute(async trx => {
      await authorize(trx); await lockVideoUpgradeParents(trx, [{ kind, parentId: id }]); await privacy(trx);
      const previous = (await sql<{ actor_id: string; request_digest: string; receipt: string }>`select actor_id,request_digest,receipt from video_upgrade_protection_operations where operation_id=${body.operationId}`.execute(trx)).rows[0];
      if (previous) {
        if (previous.actor_id !== actorId || previous.request_digest !== requestDigest) throw new AppError(ErrorCode.CONFLICT, "This reviewed operation belongs to a different request", 409);
        const receipt = videoUpgradeProtectionReceiptSchema.parse(JSON.parse(previous.receipt)); await privacy(trx); return receipt;
      }
      const current = await readVideoUpgradeProtection(trx, kind, id);
      if (current.revision !== body.expectedRevision) throw new AppError(ErrorCode.CONFLICT, "Upgrade protection changed; refresh and review again", 409, { reason: "revision_changed" });
      if (body.protected && current.activationState !== "available") upgradeProtectionConflict(current.activationState);
      const at = nowIso(), revision = videoProtectionDigest([current.revision, body.operationId, at]);
      await sql`insert into video_upgrade_protection(kind,parent_id,protected,revision,updated_at,actor_id) values(${kind},${id},${body.protected ? 1 : 0},${revision},${at},${actorId}) on conflict(kind,parent_id) do update set protected=excluded.protected,revision=excluded.revision,updated_at=excluded.updated_at,actor_id=excluded.actor_id`.execute(trx);
      const snapshot = await readVideoUpgradeProtection(trx, kind, id), receipt = videoUpgradeProtectionReceiptSchema.parse({ operationId: body.operationId, reviewedRevision: body.expectedRevision, snapshot });
      await privacy(trx);
      await sql`insert into video_upgrade_protection_operations(operation_id,actor_id,kind,parent_id,request_digest,receipt,completed_at) values(${body.operationId},${actorId},${kind},${id},${requestDigest},${JSON.stringify(receipt)},${at})`.execute(trx);
      return receipt;
    });
  } catch (error) {
    if (error && typeof error === "object" && "code" in error && ["23505", "SQLITE_CONSTRAINT_PRIMARYKEY", "55P03", "40P01", "40001", "SQLITE_BUSY", "SQLITE_BUSY_SNAPSHOT"].includes(String(error.code))) throw new AppError(ErrorCode.CONFLICT, "Upgrade protection changed or an import is being admitted; refresh and review", 409);
    throw error;
  }
}
