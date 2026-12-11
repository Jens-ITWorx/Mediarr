import { applicationMessage } from "@mediarr/contracts/api-messages";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import { EventLog } from "@mediarr/jobs";
import { QUALITIES, classifyQuality, parseRelease } from "@mediarr/release-engine";
import path from "node:path";

export const fileQualityOverrideSchema = z
  .object({
    quality: z.enum(QUALITIES),
    reason: z.string().trim().min(3).max(300),
  })
  .strict();

/** Movie and Series file links that make a file's quality part of an upgrade decision. */
async function linked(db: Db, fileAssetId: string): Promise<boolean> {
  for (const table of [
    "movie_edition_files",
    "movie_representation_files",
    "episode_file_mappings",
    "episode_representation_files",
  ] as const) {
    const row = await db
      .selectFrom(table)
      .select("file_asset_id")
      .where("file_asset_id", "=", fileAssetId)
      .executeTakeFirst();
    if (row) return true;
  }
  return false;
}

async function presentFile(db: Db, fileAssetId: string) {
  const file = await db
    .selectFrom("file_assets")
    .select(["id", "path", "import_quality", "missing_since"])
    .where("id", "=", fileAssetId)
    .executeTakeFirst();
  if (!file || file.missing_since !== null)
    throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.present_file_not_found_e41c44aff3"), 404);
  if (!(await linked(db, fileAssetId)))
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.quality_corrections_apply_to_movie_001abc96cc"),
      400
    );
  return file;
}

/** Effective quality, what the file name alone parses to, and the audited override if any. */
export async function readFileQuality(db: Db, fileAssetId: string) {
  const file = await presentFile(db, fileAssetId);
  const parsed = classifyQuality(parseRelease(path.basename(file.path)).quality);
  const override = await db
    .selectFrom("file_quality_overrides")
    .selectAll()
    .where("file_asset_id", "=", fileAssetId)
    .executeTakeFirst();
  // An import that rewrote the file's quality since the correction (same-path upgrade) makes the
  // override stale: it no longer describes this file and is not reported as active.
  const active = override && override.quality === file.import_quality ? override : null;
  return {
    version: 1 as const,
    fileAssetId,
    effectiveQuality: file.import_quality ?? parsed,
    parsedQuality: parsed,
    override: active
      ? {
          quality: active.quality,
          originalQuality: active.original_quality,
          reason: active.reason,
          setBy: active.set_by,
          setAt: active.set_at,
        }
      : null,
    options: QUALITIES,
  };
}

/**
 * Correct the recorded quality of one imported file. Upgrade decisions read the effective quality
 * from `import_quality`, so the correction changes what is considered an upgrade. The first
 * override keeps the original value; clearing restores it. Every change is an audited event.
 */
export async function setFileQuality(
  db: Db,
  fileAssetId: string,
  raw: unknown,
  actorId: string,
  authorize: (transaction: Db) => Promise<void>
) {
  const parsed = fileQualityOverrideSchema.safeParse(raw);
  if (!parsed.success)
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.choose_a_known_quality_and_5221bcacb2"),
      400
    );
  await db.transaction().execute(async (trx) => {
    await authorize(trx);
    const file = await presentFile(trx, fileAssetId);
    const existing = await trx
      .selectFrom("file_quality_overrides")
      .select(["original_quality", "quality"])
      .where("file_asset_id", "=", fileAssetId)
      .executeTakeFirst();
    const now = nowIso();
    // A live correction keeps the first import value; a stale one (the file was re-imported since)
    // restarts from the current import value.
    const original =
      existing && existing.quality === file.import_quality
        ? existing.original_quality
        : file.import_quality;
    await trx
      .insertInto("file_quality_overrides")
      .values({
        file_asset_id: fileAssetId,
        original_quality: original,
        quality: parsed.data.quality,
        reason: parsed.data.reason,
        set_by: actorId,
        set_at: now,
      })
      .onConflict((conflict) =>
        conflict.column("file_asset_id").doUpdateSet({
          original_quality: original,
          quality: parsed.data.quality,
          reason: parsed.data.reason,
          set_by: actorId,
          set_at: now,
        })
      )
      .execute();
    await trx
      .updateTable("file_assets")
      .set({ import_quality: parsed.data.quality, updated_at: now })
      .where("id", "=", fileAssetId)
      .execute();
    await new EventLog(trx).append("file.quality_overridden", {
      resourceRef: `file:${fileAssetId}`,
      payload: {
        from: file.import_quality,
        to: parsed.data.quality,
        original,
        reason: parsed.data.reason,
        actorId,
      },
    });
  });
  return readFileQuality(db, fileAssetId);
}

/** Clear the override and restore the quality recorded at import. */
export async function clearFileQuality(
  db: Db,
  fileAssetId: string,
  actorId: string,
  authorize: (transaction: Db) => Promise<void>
) {
  await db.transaction().execute(async (trx) => {
    await authorize(trx);
    const file = await presentFile(trx, fileAssetId);
    const existing = await trx
      .selectFrom("file_quality_overrides")
      .select(["original_quality", "quality"])
      .where("file_asset_id", "=", fileAssetId)
      .executeTakeFirst();
    if (!existing || existing.quality !== file.import_quality) {
      // A stale correction is dropped without restoring: the current import value is the truth.
      if (existing) {
        await trx
          .deleteFrom("file_quality_overrides")
          .where("file_asset_id", "=", fileAssetId)
          .execute();
        await new EventLog(trx).append("file.quality_override_cleared", {
          resourceRef: `file:${fileAssetId}`,
          payload: { stale: true, kept: file.import_quality, actorId },
        });
        return;
      }
      throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.this_file_has_no_quality_f9f4c9e6c4"), 409);
    }
    await trx
      .deleteFrom("file_quality_overrides")
      .where("file_asset_id", "=", fileAssetId)
      .execute();
    await trx
      .updateTable("file_assets")
      .set({ import_quality: existing.original_quality, updated_at: nowIso() })
      .where("id", "=", fileAssetId)
      .execute();
    await new EventLog(trx).append("file.quality_override_cleared", {
      resourceRef: `file:${fileAssetId}`,
      payload: { from: existing.quality, restored: existing.original_quality, actorId },
    });
  });
  return readFileQuality(db, fileAssetId);
}
