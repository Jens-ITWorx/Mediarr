import { applicationMessage } from "@mediarr/contracts/api-messages";
import { z } from "zod";
import { AppError, ErrorCode } from "@mediarr/contracts";
import { nowIso, type Db } from "@mediarr/database";
import { EventLog } from "@mediarr/jobs";

/**
 * Audio-language correction for one Movie/Series file (master TODO 142). A wrongly tagged or
 * untagged audio track makes subtitle Wanted ask for the wrong languages; the operator records the
 * real spoken languages with a reason. The override applies only while Media Truth still reports
 * the languages it corrected, so a re-analysis of a replaced file never inherits it.
 */
export const fileLanguageOverrideSchema = z
  .object({
    audioLanguages: z
      .array(z.string().regex(/^[a-z]{2,3}$/))
      .min(1)
      .max(8),
    reason: z.string().trim().min(3).max(300),
  })
  .strict();

const LINK_TABLES = [
  "movie_edition_files",
  "movie_representation_files",
  "episode_file_mappings",
  "episode_representation_files",
] as const;

async function presentLinkedFile(db: Db, fileAssetId: string) {
  const file = await db
    .selectFrom("file_assets")
    .select(["id", "media_info", "missing_since", "size_bytes", "mtime"])
    .where("id", "=", fileAssetId)
    .executeTakeFirst();
  if (!file || file.missing_since !== null)
    throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.present_file_not_found_e41c44aff3"), 404);
  for (const table of LINK_TABLES) {
    const row = await db
      .selectFrom(table)
      .select("file_asset_id")
      .where("file_asset_id", "=", fileAssetId)
      .executeTakeFirst();
    if (row) return file;
  }
  throw new AppError(
    ErrorCode.VALIDATION_FAILED,
    applicationMessage("apiMessage.language_corrections_apply_to_movie_c024642045"),
    400
  );
}

/** Audio languages Media Truth reports for a file ([] when unanalysed or untagged). */
export function analysedAudioLanguages(mediaInfo: string | null): string[] {
  try {
    const info = JSON.parse(mediaInfo ?? "{}") as { audio?: { language?: string | null }[] };
    return (info.audio ?? [])
      .map((stream) => stream.language?.toLowerCase() ?? null)
      .filter((language): language is string => Boolean(language));
  } catch {
    return [];
  }
}

const same = (a: string[], b: string[]) => JSON.stringify(a) === JSON.stringify(b);
const fingerprint = (file: { size_bytes: number | string | bigint | null; mtime: string | null }) =>
  `${String(file.size_bytes ?? "")}:${file.mtime ?? ""}`;
const parseList = (raw: string): string[] | null => {
  try {
    const value = JSON.parse(raw) as unknown;
    return Array.isArray(value) && value.every((v) => typeof v === "string") ? value : null;
  } catch {
    return null;
  }
};

/** A stored correction still describes this file: same analysed languages and same content. */
function isLive(
  override: { analysed_languages: string; file_fingerprint: string; audio_languages: string },
  analysed: string[],
  file: { size_bytes: number | string | bigint | null; mtime: string | null }
): string[] | null {
  const recorded = parseList(override.analysed_languages);
  const corrected = parseList(override.audio_languages);
  if (!recorded || !corrected || !same(recorded, analysed)) return null;
  return override.file_fingerprint === fingerprint(file) ? corrected : null;
}

/** The effective audio languages: the live override when there is one, else Media Truth. */
export async function effectiveAudioLanguages(
  db: Db,
  fileAssetId: string,
  mediaInfo: string | null
): Promise<string[]> {
  const analysed = analysedAudioLanguages(mediaInfo);
  const row = await db
    .selectFrom("file_language_overrides as o")
    .innerJoin("file_assets as f", "f.id", "o.file_asset_id")
    .select([
      "o.audio_languages",
      "o.analysed_languages",
      "o.file_fingerprint",
      "f.size_bytes",
      "f.mtime",
    ])
    .where("o.file_asset_id", "=", fileAssetId)
    .executeTakeFirst();
  if (!row) return analysed;
  return isLive(row, analysed, row) ?? analysed;
}

export async function readFileLanguages(db: Db, fileAssetId: string) {
  const file = await presentLinkedFile(db, fileAssetId);
  const analysed = analysedAudioLanguages(file.media_info);
  const override = await db
    .selectFrom("file_language_overrides")
    .selectAll()
    .where("file_asset_id", "=", fileAssetId)
    .executeTakeFirst();
  const live = override ? isLive(override, analysed, file) : null;
  return {
    version: 1 as const,
    fileAssetId,
    analysedLanguages: analysed,
    effectiveLanguages: live ?? analysed,
    override:
      override && live
        ? { reason: override.reason, setBy: override.set_by, setAt: override.set_at }
        : null,
  };
}

export async function setFileLanguages(
  db: Db,
  fileAssetId: string,
  raw: unknown,
  actorId: string,
  authorize: (transaction: Db) => Promise<void>
) {
  const parsed = fileLanguageOverrideSchema.safeParse(raw);
  if (!parsed.success)
    throw new AppError(
      ErrorCode.VALIDATION_FAILED,
      applicationMessage("apiMessage.give_one_or_more_two_4c87f9e85e"),
      400
    );
  await db.transaction().execute(async (trx) => {
    await authorize(trx);
    const file = await presentLinkedFile(trx, fileAssetId);
    const analysed = analysedAudioLanguages(file.media_info);
    const values = {
      audio_languages: JSON.stringify(parsed.data.audioLanguages),
      analysed_languages: JSON.stringify(analysed),
      file_fingerprint: fingerprint(file),
      reason: parsed.data.reason,
      set_by: actorId,
      set_at: nowIso(),
    };
    await trx
      .insertInto("file_language_overrides")
      .values({ file_asset_id: fileAssetId, ...values })
      .onConflict((conflict) => conflict.column("file_asset_id").doUpdateSet(values))
      .execute();
    await new EventLog(trx).append("file.languages_overridden", {
      resourceRef: `file:${fileAssetId}`,
      payload: {
        from: analysed,
        to: parsed.data.audioLanguages,
        reason: parsed.data.reason,
        actorId,
      },
    });
  });
  return readFileLanguages(db, fileAssetId);
}

export async function clearFileLanguages(
  db: Db,
  fileAssetId: string,
  actorId: string,
  authorize: (transaction: Db) => Promise<void>
) {
  await db.transaction().execute(async (trx) => {
    await authorize(trx);
    await presentLinkedFile(trx, fileAssetId);
    const removed = await trx
      .deleteFrom("file_language_overrides")
      .where("file_asset_id", "=", fileAssetId)
      .executeTakeFirst();
    if (Number(removed.numDeletedRows ?? 0n) > 0)
      await new EventLog(trx).append("file.languages_cleared", {
        resourceRef: `file:${fileAssetId}`,
        payload: { actorId },
      });
  });
  return readFileLanguages(db, fileAssetId);
}

/** Batched pure application of the same live override fence used by single-file subtitle Wanted. */
export async function effectiveAudioLanguagesBatch(db:Db,files:readonly {id:string;media_info:string|null;size_bytes:number|string|bigint|null;mtime:string|null}[]) {
  const ids=[...new Set(files.map(file=>file.id))];
  const overrides=ids.length ? await db.selectFrom("file_language_overrides").select(["file_asset_id","audio_languages","analysed_languages","file_fingerprint"]).where("file_asset_id","in",ids).execute() : [];
  const byId=new Map(overrides.map(override=>[override.file_asset_id,override]));
  return new Map(files.map(file=>{
    const analysed=analysedAudioLanguages(file.media_info),override=byId.get(file.id),live=override?isLive(override,analysed,file):null;
    return [file.id,{languages:live??analysed,override:override ? live ? "live" as const : "stale" as const : "none" as const}];
  }));
}
