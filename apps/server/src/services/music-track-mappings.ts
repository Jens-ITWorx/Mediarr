import { applicationMessage } from "@mediarr/contracts/api-messages";
import { AppError, ErrorCode, type MusicTrackMappingsSnapshot } from "@mediarr/contracts";
import { isPostgresDb, type Db } from "@mediarr/database";
import { MusicRepository } from "@mediarr/domain";

async function read(db: Db, albumId: string): Promise<MusicTrackMappingsSnapshot> {
  const album = await new MusicRepository(db).getAlbum(albumId);
  if (!album) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.album_not_found_9b39601b46"), 404);
  return {
    albumId: album.identityId,
    artistId: album.artistIdentityId,
    title: album.title,
    editions: [...album.editions]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((edition) => ({
        id: edition.id,
        name: edition.name,
        isDefault: edition.isDefault,
        discCount: edition.discCount,
        tracks: [...edition.tracks]
          .sort(
            (a, b) =>
              a.discNumber - b.discNumber ||
              a.trackNumber - b.trackNumber ||
              a.id.localeCompare(b.id)
          )
          .map((track) => ({
            id: track.id,
            discNumber: track.discNumber,
            trackNumber: track.trackNumber,
            title: track.title,
            monitored: track.monitored,
            mappedFileCount: track.files.length,
          })),
      })),
  };
}

/** Coherent path-redacted projection; authentication session bookkeeping is separate. */
export async function getMusicTrackMappings(
  db: Db,
  albumId: string
): Promise<MusicTrackMappingsSnapshot> {
  if (db.isTransaction) return read(db, albumId);
  const tx = db.transaction();
  return (isPostgresDb(db) ? tx.setIsolationLevel("repeatable read") : tx).execute((trx) =>
    read(trx, albumId)
  );
}
