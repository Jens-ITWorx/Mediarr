import { applicationMessage } from "@mediarr/contracts/api-messages";
import path from "node:path";
import { z } from "zod";
import {
  AppError,
  ErrorCode,
  musicRenditionFilesSchema,
  type MusicRenditionFiles,
} from "@mediarr/contracts";
import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import { MusicRenditionBindingError, readMusicRenditionTrackState } from "@mediarr/soulseek";
import { knownFileSize } from "./fileSize.js";

type Page = Pick<MusicRenditionFiles["page"], "offset" | "limit" | "sort">;
const conflict = () =>
  new AppError(ErrorCode.CONFLICT, applicationMessage("apiMessage.music_representation_inventory_requires_review_3379355393"), 409);
const uuid = z.string().uuid();
const safeText = (value: unknown): value is string =>
  typeof value === "string" && !!value.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(value);
const boundedText = (db: Db, column: string, max: number) => {
  const ref = sql.ref(column);
  const bytes = isPostgresDb(db) ? sql`octet_length(${ref})` : sql`length(cast(${ref} as blob))`;
  return sql<string | null>`case when ${bytes} <= ${max} then ${ref} else null end`;
};

/** Historical SQL ownership only, independent of current configuration or physical presence. */
export async function readMusicRenditionFiles(
  db: Db,
  albumId: string,
  representationId: string,
  page: Page
): Promise<MusicRenditionFiles> {
  if (db.isTransaction) {
    if (!(await hasConsistentReadIsolation(db))) throw conflict();
    return read(db, albumId, representationId, page);
  }
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute((trx) => read(trx, albumId, representationId, page));
}

async function read(
  db: Db,
  albumId: string,
  representationId: string,
  page: Page
): Promise<MusicRenditionFiles> {
  const slot = await db
    .selectFrom("music_representations as representation")
    .innerJoin("album_editions as edition", "edition.id", "representation.edition_id")
    .select("representation.edition_id")
    .where("representation.id", "=", representationId)
    .where("edition.album_group_identity_id", "=", albumId)
    .executeTakeFirst();
  if (!slot) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_representation_not_found_d72e7a2818"), 404);
  const tracks = await db
    .selectFrom("tracks")
    .select(["id", "disc_number", "track_number", boundedText(db, "title", 1000).as("title")])
    .where("album_edition_id", "=", slot.edition_id)
    .orderBy("disc_number")
    .orderBy("track_number")
    .orderBy("id")
    .limit(10_001)
    .execute();
  if (tracks.length > 10_000) throw conflict();
  try {
    if (tracks.length) {
      await readMusicRenditionTrackState(db, {
        editionId: slot.edition_id,
        representationId,
        tracks,
      });
    } else if (
      await db
        .selectFrom("music_representation_files")
        .select("track_id")
        .where("representation_id", "=", representationId)
        .executeTakeFirst()
    )
      throw conflict();
  } catch (error) {
    if (error instanceof MusicRenditionBindingError) throw conflict();
    throw error;
  }
  const mappings = await db
    .selectFrom("music_representation_files as mapping")
    .leftJoin("file_assets as asset", "asset.id", "mapping.file_asset_id")
    .select([
      "mapping.track_id",
      "mapping.file_asset_id",
      "asset.id as assetId",
      sql<number>`case when asset.missing_since is null then 0 else 1 end`.as("recordedMissing"),
      boundedText(db, "asset.path", 4096).as("assetPath"),
      knownFileSize(db, "asset.size_bytes").as("sizeBytes"),
    ])
    .where("mapping.representation_id", "=", representationId)
    .limit(10_001)
    .execute();
  const byTrack = new Map(mappings.map((mapping) => [mapping.track_id, mapping]));
  const rows: MusicRenditionFiles["rows"] = tracks.map((track) => {
    const mapping = byTrack.get(track.id);
    const base = {
      trackId: track.id,
      disc: track.disc_number,
      number: track.track_number,
      title: safeText(track.title) ? track.title : null,
    };
    if (!mapping) return { ...base, state: "unmapped", file: null };
    if (!uuid.safeParse(mapping.file_asset_id).success) throw conflict();
    const candidate = safeText(mapping.assetPath)
      ? path.posix.basename(mapping.assetPath!.replace(/\\/g, "/"))
      : null;
    const fileName =
      candidate &&
      candidate.trim() &&
      candidate !== "." &&
      candidate !== ".." &&
      candidate.length <= 1024
        ? candidate
        : null;
    return {
      ...base,
      state:
        !mapping.assetId || !fileName
          ? "needs_review"
          : mapping.recordedMissing === 1
            ? "recorded_missing"
            : "registered",
      file: {
        id: mapping.file_asset_id,
        fileName,
        sizeBytes: mapping.assetId ? mapping.sizeBytes : null,
      },
    };
  });
  if (page.sort !== "default")
    rows.sort((a, b) => {
      const first = a.file?.sizeBytes ?? null;
      const second = b.file?.sizeBytes ?? null;
      if (first === null) return second === null ? 0 : 1;
      if (second === null) return -1;
      return page.sort === "size-asc" ? first - second : second - first;
    });
  const parsed = musicRenditionFilesSchema.safeParse({
    version: 1,
    albumId,
    editionId: slot.edition_id,
    representationId,
    rows: rows.slice(page.offset, page.offset + page.limit),
    page: { ...page, total: rows.length, hasMore: page.offset + page.limit < rows.length },
  });
  if (!parsed.success) throw conflict();
  return parsed.data;
}
