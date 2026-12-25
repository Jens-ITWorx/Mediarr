import path from "node:path";
import { lstat, readdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import type { Db } from "@mediarr/database";
import { MusicRepository, MusicFileWriteError, withMusicFileWrite } from "@mediarr/domain";
import {
  probeAudiobookFile,
  extensionMatchesTruth,
  type AudioProbeRunner,
  type AudiobookProbe,
} from "@mediarr/audiobooks";
import { existingEditionName, musicAlbumDirectory, parseDiscFolder, withMediaFormat } from "./musicDiscFolders.js";

export interface MusicEvidence {
  path: string;
  artist: string;
  album: string;
  title: string;
  disc: number;
  track: number;
  /** the album folder: the parent of a disc folder such as "CD 02" */
  albumDirectory: string;
  /** the medium a disc folder names ("CD", "Digital Media"); "" when unknown */
  medium: string;
  /** a track loose in an album folder that also has disc folders: another release, kept apart */
  besideDiscFolders?: boolean;
  probe: AudiobookProbe;
}

/** Whether a folder holds disc folders ("CD 01"). Asked only for tracks outside a disc folder. */
async function hasDiscFolders(directory: string): Promise<boolean> {
  const entries = await readdir(directory, { withFileTypes: true }).catch(() => []);
  return entries.some((entry) => entry.isDirectory() && parseDiscFolder(entry.name) !== null);
}
const label = (value: string | null): string | null =>
  value?.trim() && value.length <= 1000 ? value.trim() : null;
export async function inspectExistingMusic(
  filePath: string,
  runner?: AudioProbeRunner
): Promise<MusicEvidence | null> {
  const stat = await lstat(filePath).catch(() => null);
  if (!stat?.isFile() || stat.isSymbolicLink()) return null;
  const probe = await probeAudiobookFile(filePath, runner).catch(() => null);
  if (
    !probe?.hasAudio ||
    probe.container === "unknown" ||
    !extensionMatchesTruth(path.extname(filePath), probe)
  )
    return null;
  const artist = label(probe.tags.albumArtist) ?? label(probe.tags.author);
  const album = label(probe.tags.album);
  const title = label(probe.tags.title);
  const track = probe.tags.track;
  const { directory: albumDirectory, discFolder } = musicAlbumDirectory(filePath);
  const disc = probe.tags.disc ?? discFolder?.disc ?? 1;
  if (
    !artist ||
    !album ||
    !title ||
    track === null ||
    !Number.isInteger(track) ||
    track < 1 ||
    track > 10000 ||
    !Number.isInteger(disc) ||
    disc < 1 ||
    disc > 1000
  )
    return null;
  if (
    probe.durationSeconds !== null &&
    (!Number.isFinite(probe.durationSeconds) || probe.durationSeconds < 0)
  )
    return null;
  return {
    path: filePath,
    artist,
    album,
    title,
    disc,
    track,
    albumDirectory,
    // A folder only names the medium of its own disc.
    medium: discFolder && discFolder.disc === disc ? discFolder.medium : "",
    ...(!discFolder && (await hasDiscFolders(albumDirectory)) ? { besideDiscFolders: true } : {}),
    probe,
  };
}
/** Caller owns the transaction. A local directory edition avoids guessing a MusicBrainz release. */
export async function registerExistingMusic(
  db: Db,
  evidence: MusicEvidence,
  fileAssetId: string
): Promise<string> {
  return withMusicFileWrite(db, fileAssetId, async (trx) => {
    if (
      await trx
        .selectFrom("music_file_assignments")
        .select("file_asset_id")
        .where("file_asset_id", "=", fileAssetId)
        .executeTakeFirst()
    )
      throw new MusicFileWriteError(
        "Music file assignments were reviewed; automatic registration requires review."
      );
    return registerUnreviewedMusic(trx, evidence, fileAssetId);
  });
}

async function registerUnreviewedMusic(
  db: Db,
  evidence: MusicEvidence,
  fileAssetId: string
): Promise<string> {
  const attached = await db
    .selectFrom("track_file_mappings")
    .innerJoin("tracks", "tracks.id", "track_file_mappings.track_id")
    .innerJoin("album_editions", "album_editions.id", "tracks.album_edition_id")
    .select("album_editions.album_group_identity_id")
    .where("file_asset_id", "=", fileAssetId)
    .executeTakeFirst();
  if (attached) return attached.album_group_identity_id;
  const repo = new MusicRepository(db);
  const artist = await db
    .selectFrom("artists")
    .select("identity_id")
    .where("name", "=", evidence.artist)
    .executeTakeFirst();
  const artistId =
    artist?.identity_id ?? (await repo.createArtist({ name: evidence.artist, monitored: false }));
  const album = await db
    .selectFrom("album_groups")
    .select("identity_id")
    .where("artist_identity_id", "=", artistId)
    .where("title", "=", evidence.album)
    .executeTakeFirst();
  // One edition per album folder: the discs in "CD 01", "CD 02" belong to the same album.
  const editionName = existingEditionName(evidence.albumDirectory, evidence.besideDiscFolders === true);
  let albumId = album?.identity_id;
  let editionId: string;
  if (!albumId) {
    const added = await repo.addAlbum(artistId, {
      title: evidence.album,
      editionName,
      discCount: evidence.disc,
      tracks: [],
    });
    albumId = added.albumId;
    editionId = added.editionId;
    await db
      .updateTable("album_groups")
      .set({ monitored: 0 })
      .where("identity_id", "=", albumId)
      .execute();
  } else {
    const edition = await db
      .selectFrom("album_editions")
      .selectAll()
      .where("album_group_identity_id", "=", albumId)
      .where("name", "=", editionName)
      .where("external_release_id", "is", null)
      .executeTakeFirst();
    if (edition) {
      editionId = edition.id;
    } else {
      editionId = randomUUID();
      await db
        .insertInto("album_editions")
        .values({
          id: editionId,
          album_group_identity_id: albumId,
          name: editionName,
          is_default: 0,
          disc_count: evidence.disc,
          external_release_id: null,
        })
        .execute();
    }
  }
  if (evidence.medium) {
    const current = await db
      .selectFrom("album_editions")
      .select("media_formats")
      .where("id", "=", editionId)
      .executeTakeFirst();
    const next = withMediaFormat(current?.media_formats, evidence.disc, evidence.medium);
    if (next !== (current?.media_formats ?? null))
      await db.updateTable("album_editions").set({ media_formats: next }).where("id", "=", editionId).execute();
  }
  const existingTrack = await db
    .selectFrom("tracks")
    .selectAll()
    .where("album_edition_id", "=", editionId)
    .where("disc_number", "=", evidence.disc)
    .where("track_number", "=", evidence.track)
    .executeTakeFirst();
  if (existingTrack && existingTrack.title !== evidence.title)
    throw new Error(
      "Existing music track numbering conflicts with embedded title; review required"
    );
  let trackId = existingTrack?.id;
  if (!trackId) {
    trackId = randomUUID();
    await db
      .insertInto("tracks")
      .values({
        id: trackId,
        album_edition_id: editionId,
        disc_number: evidence.disc,
        track_number: evidence.track,
        title: evidence.title,
        duration_seconds: evidence.probe.durationSeconds,
        recording_external_id: null,
        monitored: 0,
      })
      .execute();
  }
  await repo.mapFileToTracks(fileAssetId, [trackId]);
  // This is our directory-scoped edition, not an existing curated/provider edition.
  await db
    .updateTable("album_editions")
    .set({ disc_count: evidence.disc })
    .where("id", "=", editionId)
    .where("disc_count", "<", evidence.disc)
    .execute();
  return albumId;
}
