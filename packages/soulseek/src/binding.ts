import { createHash } from "node:crypto";
import { isPostgresDb, sql, type Db } from "@mediarr/database";

export class MusicImportBindingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MusicImportBindingError";
  }
}

export interface MusicImportBinding {
  version: 1;
  albumIdentityId: string;
  editionId: string;
  revision: string;
  artist: string;
  title: string;
  releaseYear: number | null;
  tracks: {
    id: string;
    discNumber: number;
    trackNumber: number;
    title: string;
    durationSeconds: number | null;
  }[];
}

async function readBinding(
  db: Db,
  albumIdentityId: string,
  completedMetadata?: Pick<MusicImportBinding, "artist" | "title" | "releaseYear">
): Promise<MusicImportBinding> {
  const album = await db
    .selectFrom("album_groups")
    .select([
      "identity_id",
      "artist_identity_id",
      completedMetadata ? sql<string>`${completedMetadata.title}`.as("title") : "title",
      completedMetadata ? sql<number | null>`cast(${completedMetadata.releaseYear} as integer)`.as("release_year") : "release_year",
      "album_type",
    ])
    .where("identity_id", "=", albumIdentityId)
    .executeTakeFirst();
  if (!album) throw new MusicImportBindingError("Music import album unavailable; review the target");
  const artist = await db
    .selectFrom("artists")
    .select([
      "identity_id",
      completedMetadata ? sql<string>`${completedMetadata.artist}`.as("name") : "name",
      "sort_name",
    ])
    .where("identity_id", "=", album.artist_identity_id)
    .executeTakeFirst();
  if (!artist) throw new MusicImportBindingError("Music import artist unavailable; review the target");
  const editions = await db
    .selectFrom("album_editions")
    // The v1 hash is a wire contract, including original schema column order.
    .select([
      "id", "album_group_identity_id", "name", "is_default", "disc_count", "external_release_id",
    ])
    .where("album_group_identity_id", "=", albumIdentityId)
    .orderBy("id")
    .limit(65)
    .execute();
  const defaults = editions.filter((e) => e.is_default === 1);
  const edition =
    defaults.length === 1 ? defaults[0] : editions.length === 1 ? editions[0] : undefined;
  if (!edition || defaults.length > 1 || editions.length > 64)
    throw new MusicImportBindingError("Music import edition is missing or ambiguous; review the target");
  const tracks = await db
    .selectFrom("tracks")
    .select([
      "id",
      "album_edition_id",
      "disc_number",
      "track_number",
      "title",
      "recording_external_id",
      "duration_seconds",
    ])
    .where("album_edition_id", "=", edition.id)
    .orderBy("id")
    .limit(10_001)
    .execute();
  if (!tracks.length || tracks.length > 10_000)
    throw new MusicImportBindingError("Music import requires a complete bounded track list; review the target");
  const positions = new Set<string>();
  for (const track of tracks) {
    const position = `${track.disc_number}:${track.track_number}`;
    if (
      !Number.isSafeInteger(track.disc_number) ||
      track.disc_number < 1 ||
      !Number.isSafeInteger(track.track_number) ||
      track.track_number < 1 ||
      typeof track.title !== "string" ||
      !track.title.trim() ||
      positions.has(position)
    )
      throw new MusicImportBindingError("Music import track positions are ambiguous; review the target");
    positions.add(position);
  }
  const aliases = await db
    .selectFrom("external_aliases")
    .select([
      "id", "identity_id", "provider", "namespace", "value", "confidence", "verified_at", "created_at",
    ])
    .where("identity_id", "in", [albumIdentityId, artist.identity_id])
    .orderBy("id")
    .limit(257)
    .execute();
  if (aliases.length > 256)
    throw new MusicImportBindingError("Music import identity evidence exceeds the review limit");
  return {
    version: 1,
    albumIdentityId,
    editionId: edition.id,
    revision: createHash("sha256")
      .update(JSON.stringify({ album, artist, editions, tracks, aliases }))
      .digest("hex"),
    artist: artist.name,
    title: album.title,
    releaseYear: album.release_year,
    tracks: tracks.map((t) => ({
      id: t.id,
      discNumber: t.disc_number,
      trackNumber: t.track_number,
      title: t.title,
      durationSeconds: t.duration_seconds,
    })),
  };
}

/** A transfer owns this snapshot, never a newly selected edition on restart. */
export async function captureMusicImportBinding(
  db: Db,
  albumId: string
): Promise<MusicImportBinding> {
  if (db.isTransaction) return readBinding(db, albumId);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute((trx) => readBinding(trx, albumId));
}

export async function assertMusicImportBinding(db: Db, binding: MusicImportBinding): Promise<void> {
  const current = await captureMusicImportBinding(db, binding.albumIdentityId);
  if (JSON.stringify(current) !== JSON.stringify(binding))
    throw new MusicImportBindingError("Music import target changed; review the edition before retrying");
}

/** Only after receipt verification and locked, terminal intent admission; never new import authority. */
export async function assertCompletedMusicImportBinding(db: Db, binding: MusicImportBinding): Promise<void> {
  if (!db.isTransaction || binding.version !== 1 || typeof binding.artist !== "string" || typeof binding.title !== "string" ||
      (binding.releaseYear !== null && !Number.isSafeInteger(binding.releaseYear)))
    throw new MusicImportBindingError("Completed Music replay requires a valid historical binding and transaction");
  // Reconstruct the original hash with historical display values only. Artist identity/sort name,
  // album ownership/type, editions, tracks and aliases must still match the original evidence.
  const current = await readBinding(db, binding.albumIdentityId, binding);
  if (JSON.stringify(current) !== JSON.stringify(binding))
    throw new MusicImportBindingError("Completed Music import ownership changed; review the original binding");
}
