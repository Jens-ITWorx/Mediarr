import {
  sql,
  isPostgresDb,
  hasConsistentReadIsolation,
  type Db,
  type Database,
} from "@mediarr/database";
import { z } from "zod";

const identity = z.string().min(1).max(200);
/**
 * Single-file attachments: one domain row owns one file through its own `file_asset_id` column
 * (master TODO 135/136). The table is fixed per domain, never caller-supplied SQL.
 */
export const ATTACHMENT_TABLES = {
  "creator-media": "creator_media",
  "comic-issue": "comic_issues",
  "periodical-issue": "periodical_issues",
  // adult scenes and movies share one item table (TODO 258)
  "adult-scene": "adult_scenes",
} as const;
export type AttachmentDomain = keyof typeof ATTACHMENT_TABLES;
const schema = z
  .discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("audiobook-part"),
        editionId: identity,
        representationId: identity,
        partId: identity,
        fileAssetId: identity,
      })
      .strict(),
    z
      .object({
        kind: z.literal("podcast-episode"),
        episodeId: identity,
        showId: identity,
        fileAssetId: identity,
      })
      .strict(),
    z
      .object({
        // one album track's own file (reviewed track replacement, master TODO 279)
        kind: z.literal("music-track"),
        albumId: identity,
        editionId: identity,
        trackId: identity,
        fileAssetId: identity,
      })
      .strict(),
    z
      .object({
        kind: z.literal("attachment"),
        domain: z.enum(["creator-media", "comic-issue", "periodical-issue", "adult-scene"]),
        identityId: identity,
        fileAssetId: identity,
      })
      .strict(),
  ])
  .readonly();

export type DeletionTargetWitness = z.infer<typeof schema>;

/** The resource ref a deletion plan for this witness must carry. */
export function deletionTargetResourceRef(target: DeletionTargetWitness): string {
  return target.kind === "audiobook-part"
    ? `audiobook-edition:${target.editionId}`
    : target.kind === "podcast-episode"
      ? `podcast-episode:${target.episodeId}`
      : target.kind === "music-track"
        ? `album:${target.albumId}`
        : `${target.domain}:${target.identityId}`;
}

type FileAssetBindingTable = {
  [Table in keyof Database]: "file_asset_id" extends keyof Database[Table] ? Table : never;
}[keyof Database];

const otherFileBindings = [
  "movie_edition_files",
  "movie_representation_files",
  "movie_file_assignments",
  "episode_file_mappings",
  "episode_representation_files",
  "series_file_assignments",
  "track_file_mappings",
  "music_file_assignments",
  "music_representation_files",
  "edition_format_assets",
  "audiobook_parts",
  "comic_issues",
  "creator_media",
  "manga_chapters",
  "game_editions",
  "videos",
  "course_lessons",
  "adult_scenes",
  "periodical_issues",
] as const satisfies readonly FileAssetBindingTable[];

/** Logical consumers can share a canonical asset without creating another physical claim. */
export async function hasOtherDeletionTargetReferences(
  db: Db,
  target: DeletionTargetWitness
): Promise<boolean> {
  return hasOtherFileReferences(db, target);
}

/** Read-only canonical consumer check with no owning-domain exclusion or removal authority. */
export async function hasCanonicalFileReferences(db: Db, fileAssetId: string): Promise<boolean> {
  return hasOtherFileReferences(db, {
    kind: "unbound-file",
    fileAssetId: identity.parse(fileAssetId),
  });
}

/**
 * Ledger #279 / #42: does anything other than exactly this rendition track mapping use the file?
 * Every other rendition slot, track, the primary track mappings, assignments and every other domain
 * count as another consumer.
 */
export async function hasOtherMusicRenditionReferences(
  db: Db,
  input: { representationId: string; trackId: string; fileAssetId: string }
): Promise<boolean> {
  return hasOtherFileReferences(db, {
    kind: "music-rendition-track",
    representationId: identity.parse(input.representationId),
    trackId: identity.parse(input.trackId),
    fileAssetId: identity.parse(input.fileAssetId),
  });
}

/** Source transforms may exclude only their exact owning part, never another representation. */
export async function hasOtherAudiobookPartReferences(
  db: Db,
  fileAssetId: string,
  partId: string
): Promise<boolean> {
  return hasOtherFileReferences(db, { kind: "audiobook-part", fileAssetId, partId });
}

async function hasOtherFileReferences(
  db: Db,
  target:
    | DeletionTargetWitness
    | { kind: "audiobook-part"; fileAssetId: string; partId: string }
    | { kind: "unbound-file"; fileAssetId: string }
    | {
        kind: "music-rendition-track";
        representationId: string;
        trackId: string;
        fileAssetId: string;
      }
): Promise<boolean> {
  const row = await db
    .selectNoFrom((eb) => {
      let podcast = eb
        .selectFrom("podcast_episodes")
        .select("file_asset_id")
        .where("file_asset_id", "=", target.fileAssetId);
      if (target.kind === "podcast-episode")
        podcast = podcast.where("identity_id", "!=", target.episodeId);
      let audiobook = eb
        .selectFrom("audiobook_parts")
        .select("file_asset_id")
        .where("file_asset_id", "=", target.fileAssetId);
      if (target.kind === "audiobook-part") audiobook = audiobook.where("id", "!=", target.partId);
      return eb
        .or([
          eb.exists(podcast),
          eb.exists(audiobook),
          ...otherFileBindings
            .filter((table) => table !== "audiobook_parts")
            .map((table) => {
              let binding = eb
                .selectFrom(table)
                .select("file_asset_id")
                .where("file_asset_id", "=", target.fileAssetId);
              // The attachment's own row is the consumer being removed, not another one.
              if (target.kind === "attachment" && ATTACHMENT_TABLES[target.domain] === table)
                binding = binding.where(sql.ref("identity_id"), "!=", target.identityId);
              // a reviewed track file: only that track's mapping and its edition's assignment are
              // its own; any other track, edition, rendition slot or domain is another consumer
              if (target.kind === "music-track" && table === "track_file_mappings")
                binding = binding.where(sql.ref("track_id"), "!=", target.trackId);
              if (target.kind === "music-track" && table === "music_file_assignments")
                binding = binding.where((inner) =>
                  inner.or([
                    inner(sql.ref("album_identity_id"), "!=", target.albumId),
                    inner(sql.ref("edition_id"), "!=", target.editionId),
                  ])
                );
              if (target.kind === "music-rendition-track" && table === "music_representation_files")
                binding = binding.where((inner) =>
                  inner.or([
                    inner(sql.ref("representation_id"), "!=", target.representationId),
                    inner(sql.ref("track_id"), "!=", target.trackId),
                  ])
                );
              return eb.exists(binding);
            }),
          eb.exists(
            eb
              .selectFrom("subtitle_artifacts as artifact")
              .innerJoin("file_assets as asset", "asset.path", "artifact.path")
              .select("artifact.id")
              .where("asset.id", "=", target.fileAssetId)
              .where("artifact.kind", "=", "external")
              .where("artifact.superseded_at", "is", null)
          ),
        ])
        .as("referenced");
    })
    .executeTakeFirstOrThrow();
  const value: unknown = row.referenced;
  if (value === true || value === 1) return true;
  if (value === false || value === 0) return false;
  throw new DeletionTargetConflict("Canonical file ownership requires review");
}

export async function assertDeletionTargetExclusive(
  db: Db,
  target: DeletionTargetWitness
): Promise<void> {
  await assertDeletionTargetCurrent(db, target);
  if (await hasOtherDeletionTargetReferences(db, target))
    throw new DeletionTargetConflict(
      "The reviewed file has another canonical consumer; review removal again."
    );
}

export class DeletionTargetConflict extends Error {
  override name = "DeletionTargetConflict";
}

export async function lockDeletionFileAsset(db: Db, fileAssetId: string): Promise<void> {
  if (isPostgresDb(db)) {
    await db
      .selectFrom("file_assets")
      .select("id")
      .where("id", "=", fileAssetId)
      .forUpdate()
      .execute();
  } else {
    await db
      .updateTable("file_assets")
      .set({ updated_at: sql.ref("updated_at") })
      .where("id", "=", fileAssetId)
      .execute();
  }
}

/** Paired with destructive journal admission; never hold this transaction over filesystem work. */
export async function withPresentFileBinding<T>(
  db: Db,
  fileAssetId: string,
  write: (trx: Db) => Promise<T>
): Promise<T> {
  const apply = async (trx: Db) => {
    if (isPostgresDb(trx) && (await hasConsistentReadIsolation(trx)))
      throw new DeletionTargetConflict("File binding requires a fresh READ COMMITTED transaction");
    await lockDeletionFileAsset(trx, fileAssetId);
    const asset = await trx
      .selectFrom("file_assets")
      .select(["path", "missing_since"])
      .where("id", "=", fileAssetId)
      .executeTakeFirst();
    if (!asset || asset.missing_since !== null)
      throw new DeletionTargetConflict("A missing file cannot receive a new canonical binding");
    const active = await trx
      .selectFrom("file_operations")
      .select("id")
      .where("kind", "=", "recycle")
      .where("state", "=", "in_progress")
      .where("source_path", "=", asset.path)
      .executeTakeFirst();
    if (active)
      throw new DeletionTargetConflict("An active recycle prevents a new canonical binding");
    return write(trx);
  };
  if (db.isTransaction) return apply(db);
  const transaction = db.transaction();
  return (isPostgresDb(db) ? transaction.setIsolationLevel("read committed") : transaction).execute(
    apply
  );
}

export function parseDeletionTargetWitness(value: unknown): DeletionTargetWitness {
  let result: ReturnType<typeof schema.safeParse>;
  try {
    result = schema.safeParse(value);
  } catch {
    // exotic inputs (e.g. a Buffer) can throw inside the schema instead of failing it
    throw new DeletionTargetConflict("Deletion target witness requires review");
  }
  if (!result.success) throw new DeletionTargetConflict("Deletion target witness requires review");
  return result.data;
}

export async function assertDeletionTargetCurrent(
  db: Db,
  value: DeletionTargetWitness
): Promise<void> {
  const target = parseDeletionTargetWitness(value);
  if (target.kind === "audiobook-part") {
    const row = await db
      .selectFrom("audiobook_parts as p")
      .innerJoin("audiobook_representations as r", "r.id", "p.representation_id")
      .innerJoin("audiobook_editions as e", "e.identity_id", "r.edition_identity_id")
      .innerJoin("media_identities as i", "i.id", "e.identity_id")
      .select("p.id")
      .where("p.id", "=", target.partId)
      .where("p.representation_id", "=", target.representationId)
      .where("r.edition_identity_id", "=", target.editionId)
      .where("p.file_asset_id", "=", target.fileAssetId)
      .where("i.kind", "=", "audiobook-edition")
      .executeTakeFirst();
    if (!row) throw new DeletionTargetConflict("Reviewed Audiobook part changed; review again.");
    return;
  }
  if (target.kind === "music-track") {
    const mapped = await db
      .selectFrom("track_file_mappings as mapping")
      .innerJoin("tracks as track", "track.id", "mapping.track_id")
      .innerJoin("album_editions as edition", "edition.id", "track.album_edition_id")
      .select(sql<number>`1`.as("present"))
      .where("mapping.track_id", "=", target.trackId)
      .where("mapping.file_asset_id", "=", target.fileAssetId)
      .where("edition.id", "=", target.editionId)
      .where("edition.album_group_identity_id", "=", target.albumId)
      .executeTakeFirst();
    if (!mapped)
      throw new DeletionTargetConflict(
        "The reviewed track file changed; review the replacement again."
      );
    return;
  }
  if (target.kind === "attachment") {
    const table = ATTACHMENT_TABLES[target.domain];
    const attached = await db
      .selectFrom(`${table} as owner` as "creator_media as owner")
      .innerJoin("media_identities as owner_identity", "owner_identity.id", "owner.identity_id")
      .select(sql<number>`1`.as("present"))
      .where("owner.identity_id", "=", target.identityId)
      .where("owner.file_asset_id", "=", target.fileAssetId)
      .where("owner_identity.kind", "=", target.domain)
      .executeTakeFirst();
    if (!attached)
      throw new DeletionTargetConflict("Reviewed attachment changed; review the file again.");
    return;
  }
  const row = await db
    .selectFrom("podcast_episodes as episode")
    .innerJoin("podcast_shows as show", "show.identity_id", "episode.show_identity_id")
    .innerJoin("media_identities as episode_identity", "episode_identity.id", "episode.identity_id")
    .innerJoin("media_identities as show_identity", "show_identity.id", "show.identity_id")
    .select(sql<number>`1`.as("present"))
    .where("episode.identity_id", "=", target.episodeId)
    .where("episode.show_identity_id", "=", target.showId)
    .where("episode.file_asset_id", "=", target.fileAssetId)
    .where("episode_identity.kind", "=", "podcast-episode")
    .where("show_identity.kind", "=", "podcast-show")
    .executeTakeFirst();
  if (!row)
    throw new DeletionTargetConflict("Reviewed podcast attachment changed; review the file again.");
}
