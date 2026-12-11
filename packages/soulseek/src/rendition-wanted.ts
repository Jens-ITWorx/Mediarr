import { z } from "zod";
import { hasConsistentReadIsolation, isPostgresDb, sql, type Db } from "@mediarr/database";
import { hasMusicRepresentationWriteAdmission } from "@mediarr/domain";
import { MusicRenditionBindingError, type MusicRenditionBinding } from "./rendition-binding.js";

type Scope<T extends { id: string }> = Pick<
  MusicRenditionBinding,
  "editionId" | "representationId"
> & {
  tracks: readonly T[];
};

/** Registered SQL facts only. Missing mapped files stay occupied, never replacement authority. */
export async function readMusicRenditionTrackState<T extends { id: string }>(
  db: Db,
  scope: Scope<T>
) {
  if (db.isTransaction) {
    if (
      !hasMusicRepresentationWriteAdmission(db, scope.representationId) &&
      !(await hasConsistentReadIsolation(db))
    )
      throw new MusicRenditionBindingError();
    return read(db, scope);
  }
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute((trx) => read(trx, scope));
}

async function read<T extends { id: string }>(db: Db, scope: Scope<T>) {
  const refuse = () => new MusicRenditionBindingError();
  if (
    !z.string().uuid().safeParse(scope.editionId).success ||
    !z.string().uuid().safeParse(scope.representationId).success ||
    !scope.tracks.length ||
    scope.tracks.length > 10_000
  )
    throw refuse();
  const tracks = new Set(scope.tracks.map((track) => track.id));
  if (
    tracks.size !== scope.tracks.length ||
    [...tracks].some((id) => !z.string().uuid().safeParse(id).success)
  )
    throw refuse();
  const slot = await db
    .selectFrom("music_representations")
    .select("edition_id")
    .where("id", "=", scope.representationId)
    .executeTakeFirst();
  if (slot?.edition_id !== scope.editionId) throw refuse();
  const currentTracks = await db
    .selectFrom("tracks")
    .select("id")
    .where("album_edition_id", "=", scope.editionId)
    .limit(10_001)
    .execute();
  if (currentTracks.length !== tracks.size || currentTracks.some((track) => !tracks.has(track.id)))
    throw refuse();
  const mappings = await db
    .selectFrom("music_representation_files as mapping")
    .leftJoin("file_assets as asset", "asset.id", "mapping.file_asset_id")
    .select([
      "mapping.track_id",
      "mapping.edition_id",
      "asset.id as assetId",
      sql<number>`case when asset.missing_since is null then 0 else 1 end`.as("recordedMissing"),
    ])
    .where("mapping.representation_id", "=", scope.representationId)
    .limit(10_001)
    .execute();
  const occupied = new Set(mappings.map((row) => row.track_id));
  if (
    mappings.length > 10_000 ||
    occupied.size !== mappings.length ||
    mappings.some((row) => row.edition_id !== scope.editionId || !tracks.has(row.track_id))
  )
    throw refuse();
  const unmappedTracks = scope.tracks.filter((track) => !occupied.has(track.id));
  return {
    counts: {
      total: tracks.size,
      registered: occupied.size,
      unmapped: unmappedTracks.length,
      registeredMissing: mappings.filter((row) => row.assetId === null || row.recordedMissing === 1)
        .length,
    },
    unmappedTracks,
  };
}
