import { applicationMessage } from "@mediarr/contracts/api-messages";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import { EventLog } from "@mediarr/jobs";

export const fileReleaseGroupOverrideSchema = z
  .object({
    // The same character class release parsing accepts for a group; no path separators.
    releaseGroup: z
      .string()
      .trim()
      .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
    reason: z.string().trim().min(3).max(300),
  })
  .strict();

const LINKS = [
  "movie_edition_files",
  "movie_representation_files",
  "episode_file_mappings",
  "episode_representation_files",
] as const;

async function presentLinkedFile(db: Db, fileAssetId: string) {
  const file = await db
    .selectFrom("file_assets")
    .select(["id", "device_id", "inode", "size_bytes", "quick_hash", "missing_since"])
    .where("id", "=", fileAssetId)
    .executeTakeFirst();
  if (!file || file.missing_since !== null)
    throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.present_file_not_found_e41c44aff3"), 404);
  for (const table of LINKS) {
    const row = await db
      .selectFrom(table)
      .select("file_asset_id")
      .where("file_asset_id", "=", fileAssetId)
      .executeTakeFirst();
    if (row) return file;
  }
  throw new AppError(
    ErrorCode.VALIDATION_FAILED,
    applicationMessage("apiMessage.release_group_corrections_apply_to_aeb6ddf74a"),
    400
  );
}

/** Whether a stored correction still describes these bytes (device, inode, size and quick hash). */
export function releaseGroupOverrideMatches(
  override: {
    device_id: string | null;
    inode: string | null;
    size_bytes: number | string;
    quick_hash: string | null;
  },
  file: {
    device_id: string | null;
    inode: string | null;
    size_bytes: number | string;
    quick_hash: string | null;
  }
): boolean {
  return (
    override.device_id === file.device_id &&
    override.inode === file.inode &&
    override.quick_hash === file.quick_hash &&
    Number(override.size_bytes) === Number(file.size_bytes)
  );
}

/** Live release-group corrections for files, keyed by file id (stale ones are ignored). */
export async function releaseGroupOverrides(
  db: Db,
  files: {
    id: string;
    device_id: string | null;
    inode: string | null;
    size_bytes: number;
    quick_hash: string | null;
  }[]
): Promise<{ live: Map<string, string>; cleared: Map<string, Set<string>> }> {
  const live = new Map<string, string>();
  const cleared = new Map<string, Set<string>>();
  if (!files.length) return { live, cleared };
  const byId = new Map(files.map((file) => [file.id, file]));
  const rows = await db
    .selectFrom("file_release_group_overrides")
    .selectAll()
    .where("file_asset_id", "in", [...byId.keys()])
    .execute();
  for (const row of rows) {
    const file = byId.get(row.file_asset_id);
    if (!file) continue;
    if (Number(row.active) === 1 && releaseGroupOverrideMatches(row, file))
      live.set(row.file_asset_id, row.release_group);
    else cleared.set(row.file_asset_id, new Set([row.release_group]));
  }
  return { live, cleared };
}

export async function readFileReleaseGroup(db: Db, fileAssetId: string) {
  const file = await presentLinkedFile(db, fileAssetId);
  const row = await db
    .selectFrom("file_release_group_overrides")
    .selectAll()
    .where("file_asset_id", "=", fileAssetId)
    .executeTakeFirst();
  const live =
    row && Number(row.active) === 1 && releaseGroupOverrideMatches(row, file) ? row : null;
  return {
    version: 1 as const,
    fileAssetId,
    override: live
      ? {
          releaseGroup: live.release_group,
          reason: live.reason,
          setBy: live.set_by,
          setAt: live.set_at,
        }
      : null,
  };
}

/**
 * Correct the release group naming and review use for one imported file. Audited, bound to the
 * current bytes, and reversible; nothing on disk changes until a reviewed rename.
 */
export async function setFileReleaseGroup(
  db: Db,
  fileAssetId: string,
  raw: unknown,
  actorId: string,
  authorize: (transaction: Db) => Promise<void>
) {
  const parsed = fileReleaseGroupOverrideSchema.safeParse(raw);
  if (!parsed.success)
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.give_a_release_group_letters_3b7a7885fc"),
      400
    );
  await db.transaction().execute(async (trx) => {
    await authorize(trx);
    const file = await presentLinkedFile(trx, fileAssetId);
    // Without an inode or a content hash the correction could not be bound to these bytes.
    if (!file.inode && !file.quick_hash)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.this_file_has_no_recorded_f2e5ce6d9d"),
        409
      );
    const now = nowIso();
    const values = {
      release_group: parsed.data.releaseGroup,
      reason: parsed.data.reason,
      device_id: file.device_id,
      inode: file.inode,
      size_bytes: Number(file.size_bytes),
      quick_hash: file.quick_hash,
      active: 1,
      set_by: actorId,
      set_at: now,
    };
    await trx
      .insertInto("file_release_group_overrides")
      .values({ file_asset_id: fileAssetId, ...values })
      .onConflict((conflict) => conflict.column("file_asset_id").doUpdateSet(values))
      .execute();
    await new EventLog(trx).append("file.release_group_overridden", {
      resourceRef: `file:${fileAssetId}`,
      payload: { releaseGroup: parsed.data.releaseGroup, reason: parsed.data.reason, actorId },
    });
  });
  return readFileReleaseGroup(db, fileAssetId);
}

export async function clearFileReleaseGroup(
  db: Db,
  fileAssetId: string,
  actorId: string,
  authorize: (transaction: Db) => Promise<void>
) {
  await db.transaction().execute(async (trx) => {
    await authorize(trx);
    await presentLinkedFile(trx, fileAssetId);
    const removed = await trx
      .updateTable("file_release_group_overrides")
      .set({ active: 0 })
      .where("file_asset_id", "=", fileAssetId)
      .where("active", "=", 1)
      .executeTakeFirst();
    if (Number(removed.numUpdatedRows ?? 0) === 0)
      throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.this_file_has_no_release_ea85db2bec"), 409);
    await new EventLog(trx).append("file.release_group_override_cleared", {
      resourceRef: `file:${fileAssetId}`,
      payload: { actorId },
    });
  });
  return readFileReleaseGroup(db, fileAssetId);
}
