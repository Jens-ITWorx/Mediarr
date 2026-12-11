import { applicationMessage } from "@mediarr/contracts/api-messages";
import path from "node:path";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import { EventLog } from "@mediarr/jobs";
import { parseRelease, scoreFormats, validateCustomFormatSpec } from "@mediarr/release-engine";
import { releaseGroupOverrideMatches } from "./fileReleaseGroupOverride.js";

/**
 * Custom-format correction for one imported Movie/Series file (master TODO 142). Release decisions
 * score custom formats on release titles, but a file already in the library has no format score of
 * its own, so format-score upgrades and cutoffs cannot reason about it. The operator states which
 * custom formats the file on disk matches; upgrade decisions then compare candidates against that
 * score. Audited, bound to the current bytes, reversible, and nothing on disk changes.
 */
export const fileCustomFormatOverrideSchema = z
  .object({
    formatIds: z.array(z.string().min(1).max(100)).max(100),
    reason: z.string().trim().min(3).max(300),
  })
  .strict();

const LINKS = [
  ["movie_edition_files", "movie"],
  ["movie_representation_files", "movie"],
  ["episode_file_mappings", "series"],
  ["episode_representation_files", "series"],
] as const;

async function presentLinkedFile(db: Db, fileAssetId: string) {
  const file = await db
    .selectFrom("file_assets")
    .select(["id", "path", "device_id", "inode", "size_bytes", "quick_hash", "missing_since"])
    .where("id", "=", fileAssetId)
    .executeTakeFirst();
  if (!file || file.missing_since !== null)
    throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.present_file_not_found_e41c44aff3"), 404);
  for (const [table, domain] of LINKS) {
    const row = await db
      .selectFrom(table)
      .select("file_asset_id")
      .where("file_asset_id", "=", fileAssetId)
      .executeTakeFirst();
    if (row) return { ...file, domain };
  }
  throw new AppError(
    ErrorCode.VALIDATION_FAILED,
    applicationMessage("apiMessage.custom_format_corrections_apply_to_2aa0e85c5b"),
    400
  );
}

/** Custom formats that can apply to this domain (unscoped formats apply everywhere). */
async function domainFormats(db: Db, domain: "movie" | "series") {
  const rows = await db
    .selectFrom("custom_formats")
    .select(["id", "name", "spec", "media_domains"])
    .orderBy("name")
    .execute();
  const formats = [];
  for (const row of rows) {
    let mediaDomains: string[] | null = null;
    try {
      mediaDomains = row.media_domains ? (JSON.parse(row.media_domains) as string[]) : null;
    } catch {
      continue;
    }
    if (mediaDomains && (!Array.isArray(mediaDomains) || !mediaDomains.includes(domain))) continue;
    let spec;
    try {
      spec = validateCustomFormatSpec(JSON.parse(row.spec));
    } catch {
      spec = null;
    }
    formats.push({ id: row.id, name: row.name, spec, mediaDomains });
  }
  return formats;
}

function parseFormatIds(value: string): string[] | null {
  try {
    const ids = JSON.parse(value) as unknown;
    return Array.isArray(ids) && ids.every((id) => typeof id === "string") ? ids : null;
  } catch {
    return null;
  }
}

/**
 * Live custom-format correction of a file as format ids, or null when there is none or it no
 * longer describes the bytes on disk. Used by upgrade decisions (packages/acquisition reads the
 * same table through `customFormatOverrideIds`).
 */
export async function liveCustomFormatOverride(db: Db, fileAssetId: string) {
  const row = await db
    .selectFrom("file_custom_format_overrides as o")
    .innerJoin("file_assets as f", "f.id", "o.file_asset_id")
    .select([
      "o.format_ids",
      "o.reason",
      "o.set_by",
      "o.set_at",
      "o.active",
      "o.device_id",
      "o.inode",
      "o.size_bytes",
      "o.quick_hash",
      "f.device_id as fileDeviceId",
      "f.inode as fileInode",
      "f.size_bytes as fileSizeBytes",
      "f.quick_hash as fileQuickHash",
    ])
    .where("o.file_asset_id", "=", fileAssetId)
    .where("f.missing_since", "is", null)
    .executeTakeFirst();
  if (!row || Number(row.active) !== 1) return null;
  if (
    !releaseGroupOverrideMatches(row, {
      device_id: row.fileDeviceId,
      inode: row.fileInode,
      size_bytes: row.fileSizeBytes,
      quick_hash: row.fileQuickHash,
    })
  )
    return null;
  const formatIds = parseFormatIds(row.format_ids);
  if (!formatIds) return null;
  return { formatIds, reason: row.reason, setBy: row.set_by, setAt: row.set_at };
}

export async function readFileCustomFormats(db: Db, fileAssetId: string) {
  const file = await presentLinkedFile(db, fileAssetId);
  const formats = await domainFormats(db, file.domain);
  const name = path.basename(file.path);
  // What the file name alone matches: the same evaluation release titles get (no size evidence).
  const parsedMatches = scoreFormats(
    formats.flatMap((format) =>
      format.spec ? [{ id: format.id, name: format.name, spec: format.spec }] : []
    ),
    {},
    parseRelease(name),
    name,
    null,
    file.domain
  ).matches.map((match) => match.id);
  const override = await liveCustomFormatOverride(db, fileAssetId);
  return {
    version: 1 as const,
    fileAssetId,
    formats: formats.map((format) => ({ id: format.id, name: format.name })),
    parsedFormatIds: parsedMatches,
    override,
  };
}

/** Correct which custom formats one imported file matches. Bound to its current bytes. */
export async function setFileCustomFormats(
  db: Db,
  fileAssetId: string,
  raw: unknown,
  actorId: string,
  authorize: (transaction: Db) => Promise<void>
) {
  const parsed = fileCustomFormatOverrideSchema.safeParse(raw);
  if (!parsed.success)
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.choose_the_custom_formats_this_e80dbd13c0"),
      400
    );
  const formatIds = [...new Set(parsed.data.formatIds)].sort();
  await db.transaction().execute(async (trx) => {
    await authorize(trx);
    const file = await presentLinkedFile(trx, fileAssetId);
    if (!file.inode && !file.quick_hash)
      throw new AppError(
        ErrorCode.CONFLICT,
        applicationMessage("apiMessage.this_file_has_no_recorded_f2e5ce6d9d"),
        409
      );
    const known = new Set((await domainFormats(trx, file.domain)).map((format) => format.id));
    const unknown = formatIds.filter((id) => !known.has(id));
    if (unknown.length)
      throw new AppError(
        ErrorCode.VALIDATION_FAILED,
        applicationMessage("apiMessage.unknown_custom_format_for_this_c648f973db", { apiValue0: `${unknown.join(", ")}` }),
        400
      );
    const values = {
      format_ids: JSON.stringify(formatIds),
      reason: parsed.data.reason,
      device_id: file.device_id,
      inode: file.inode,
      size_bytes: Number(file.size_bytes),
      quick_hash: file.quick_hash,
      active: 1,
      set_by: actorId,
      set_at: nowIso(),
    };
    await trx
      .insertInto("file_custom_format_overrides")
      .values({ file_asset_id: fileAssetId, ...values })
      .onConflict((conflict) => conflict.column("file_asset_id").doUpdateSet(values))
      .execute();
    await new EventLog(trx).append("file.custom_formats_overridden", {
      resourceRef: `file:${fileAssetId}`,
      payload: { formatIds, reason: parsed.data.reason, actorId },
    });
  });
  return readFileCustomFormats(db, fileAssetId);
}

export async function clearFileCustomFormats(
  db: Db,
  fileAssetId: string,
  actorId: string,
  authorize: (transaction: Db) => Promise<void>
) {
  await db.transaction().execute(async (trx) => {
    await authorize(trx);
    await presentLinkedFile(trx, fileAssetId);
    const removed = await trx
      .updateTable("file_custom_format_overrides")
      .set({ active: 0 })
      .where("file_asset_id", "=", fileAssetId)
      .where("active", "=", 1)
      .executeTakeFirst();
    if (Number(removed.numUpdatedRows ?? 0) === 0)
      throw new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.this_file_has_no_custom_0eda6944ba"), 409);
    await new EventLog(trx).append("file.custom_formats_override_cleared", {
      resourceRef: `file:${fileAssetId}`,
      payload: { actorId },
    });
  });
  return readFileCustomFormats(db, fileAssetId);
}
