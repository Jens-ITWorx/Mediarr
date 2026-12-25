import path from "node:path";
import { z } from "zod";
import {
  AppError,
  ErrorCode,
  musicRenditionOrganizationTargetSchema,
  type MusicRenditionOrganizationTarget,
} from "@mediarr/contracts";
import { isPostgresDb, sql, type Db, type FileAssetsTable } from "@mediarr/database";
import {
  readAlbumMetadataReadiness,
  hasMusicRepresentationOwnedStageAdmission,
} from "@mediarr/domain";
import { DEFAULT_TEMPLATES, NamingEngine } from "@mediarr/naming";
import {
  containPath,
  isWithin,
  readMusicReceiptChain,
  MusicRenameProofConflict,
  verifyTargetContainment,
  sourceContentSnapshot,
  musicRenameBindingSchema as bindingSchema,
  musicRenameOwnershipBindings as projectOwnership,
  musicRenameEditionId as projectEdition,
  musicRenditionRenameBindingSchema,
  type RegisteredRoot,
} from "@mediarr/storage";
import {
  assertCompletedMusicImportBinding,
  MusicImportBindingError,
  validateSavedMusicRenditionBinding,
} from "@mediarr/soulseek";
import type { RenamePreviewResult, RenamePreviewRow } from "./renamePreview.js";
import type { Runtime } from "./runtime.js";
import { hasMusicRenditionStageReviewAdmission } from "./musicRenditionStageOwnership.js";
import { createMusicRenameDirectoryReview } from "./musicRenameDirectory.js";
import { musicDiscNaming } from "./musicDiscFolders.js";

export { assertMusicRenameDirectory } from "./musicRenameDirectory.js";

const LIMIT = 250;
/** The multi-disc track template, or "" (albums with several discs then use the track template). */
async function readMultiDiscTemplate(db: Db): Promise<string> {
  const setting = await db
    .selectFrom("app_settings")
    .select(text(db, "value", 4000).as("value"))
    .where("key", "=", "naming.multiDiscTrackFile")
    .executeTakeFirst();
  return setting ? parse(display, setting.value) : DEFAULT_TEMPLATES.multiDiscTrackFile;
}
export function musicOrganizationTarget(
  rootPath: string,
  templates: Record<"trackFile" | "artistFolder" | "albumFolder", string> & { multiDiscTrackFile?: string },
  track: Parameters<NamingEngine["track"]>[0]
) {
  const named = new NamingEngine({ templates }).track(track);
  return path.relative(rootPath, named.fullPath(rootPath)).split(path.sep).join("/");
}
const uuid = z.string().uuid();
const display = z
  .string()
  .trim()
  .min(1)
  .max(1000)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]+$/);
const filePath = z
  .string()
  .min(1)
  .max(8192)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]+$/);
const date = z
  .string()
  .max(40)
  .refine((value) => Number.isFinite(Date.parse(value)));
const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const objectId = z.string().min(1).max(64).regex(/^\d+$/);
const ownershipSchema = bindingSchema.shape.ownership;
const rootSchema = bindingSchema.shape.root;
const renditionFileProofSchema = musicRenditionRenameBindingSchema.omit({
  naming: true,
  organization: true,
});
export type { MusicRenameBindings } from "@mediarr/storage";

function conflict(
  message = "Music rename evidence is incomplete or exceeds the review limit."
): never {
  throw new AppError(ErrorCode.CONFLICT, message, 409);
}
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success) conflict();
  return result.data;
}
function project<T>(read: () => T): T {
  try {
    return read();
  } catch {
    return conflict();
  }
}
export function musicRenameOwnershipBindings(bindings: string): string {
  return project(() => projectOwnership(bindings));
}
export function musicRenameEditionId(bindings: string): string {
  return project(() => projectEdition(bindings));
}

// Mask before driver hydration, including malformed SQLite values in nominal numeric columns.
function text(db: Db, column: string, bytes: number) {
  const ref = sql.ref(column);
  const size = isPostgresDb(db) ? sql`octet_length(${ref})` : sql`length(cast(${ref} as blob))`;
  return sql<string | null>`case when ${size} <= ${bytes} then ${ref} else null end`;
}
function number(column: string) {
  const ref = sql.ref(column);
  return sql<
    number | null
  >`case when ${ref} >= 0 and ${ref} <= cast(${Number.MAX_SAFE_INTEGER} as bigint) then ${ref} else null end`;
}
const fileSchema = z.object({
  id: uuid,
  path: filePath,
  size_bytes: integer,
  mtime: date,
  device_id: objectId,
  inode: objectId,
  link_count: integer,
  updated_at: date,
  created_at: date,
  discovered_at: date,
  verified_at: date.nullable(),
  missing_since: date.nullable(),
  post_processing_until: date.nullable(),
});
export async function readMusicRenameFile(db: Db, id: string): Promise<FileAssetsTable> {
  parse(uuid, id);
  const row = await db
    .selectFrom("file_assets")
    .select([
      text(db, "id", 36).as("id"),
      text(db, "path", 8192).as("path"),
      number("size_bytes").as("size_bytes"),
      text(db, "mtime", 40).as("mtime"),
      text(db, "device_id", 64).as("device_id"),
      text(db, "inode", 64).as("inode"),
      number("link_count").as("link_count"),
      text(db, "updated_at", 40).as("updated_at"),
      text(db, "created_at", 40).as("created_at"),
      text(db, "discovered_at", 40).as("discovered_at"),
      text(db, "verified_at", 40).as("verified_at"),
      text(db, "missing_since", 40).as("missing_since"),
      text(db, "post_processing_until", 40).as("post_processing_until"),
      sql<number>`case when missing_since is null then 0 else 1 end`.as("missing"),
      sql<number>`case when post_processing_until is null then 0 else 1 end`.as("post_processing"),
      sql<number>`case when verified_at is null then 0 else 1 end`.as("verified"),
    ])
    .where("id", "=", id)
    .executeTakeFirst();
  const file = parse(fileSchema, row);
  if (row?.verified && !file.verified_at) conflict();
  if (
    row?.missing ||
    (row?.post_processing &&
      (!file.post_processing_until || Date.parse(file.post_processing_until) > Date.now()))
  )
    conflict("A missing file or external post-processor prevents rename.");
  if (file.link_count !== 1) conflict("Shared or uncertain physical ownership prevents rename.");
  // finishRows only consumes the physical columns. Unrelated JSON/provenance is never hydrated.
  return {
    ...file,
    media_info: null,
    quick_hash: null,
    import_quality: null,
    import_revision: null,
  };
}

async function readProof(
  db: Db,
  fileAssetId: string,
  albumId: string,
  registeredRoot: RegisteredRoot,
  excludePlanId?: string,
  organize = false
) {
  parse(uuid, albumId);
  const root = parse(rootSchema, registeredRoot);
  const file = await readMusicRenameFile(db, fileAssetId);
  if (!isWithin(path.resolve(root.path), path.resolve(file.path)))
    conflict("Music file is outside its registered library root.");
  const links = await db
    .selectFrom("track_file_mappings as m")
    .leftJoin("tracks as t", "t.id", "m.track_id")
    .leftJoin("album_editions as e", "e.id", "t.album_edition_id")
    .select([
      text(db, "m.track_id", 36).as("trackId"),
      text(db, "t.album_edition_id", 36).as("editionId"),
      text(db, "e.album_group_identity_id", 36).as("albumId"),
    ])
    .where("m.file_asset_id", "=", fileAssetId)
    .orderBy("m.track_id")
    .limit(2)
    .execute();
  if (links.length !== 1)
    conflict(
      "Rename requires exactly one mapped Music track; detached and multi-track files require review."
    );
  const link = parse(z.object({ trackId: uuid, editionId: uuid, albumId: uuid }), links[0]);
  if (link.albumId !== albumId) conflict("Another Music album owns this file.");
  const retained = await db
    .selectFrom("music_file_assignments")
    .select([
      text(db, "album_identity_id", 36).as("albumId"),
      text(db, "edition_id", 36).as("editionId"),
      text(db, "revision", 64).as("revision"),
    ])
    .where("file_asset_id", "=", fileAssetId)
    .executeTakeFirst();
  const anchor = retained ? parse(ownershipSchema.shape.anchor, retained) : null;
  if (anchor && (anchor.albumId !== albumId || anchor.editionId !== link.editionId))
    conflict("The retained Music scope differs from its mapping.");
  const foreignTables = [
    "movie_edition_files",
    "movie_representation_files",
    "movie_file_assignments",
    "episode_file_mappings",
    "episode_representation_files",
    "music_representation_files",
    "series_file_assignments",
    "edition_format_assets",
    "audiobook_parts",
    "comic_issues",
    "podcast_episodes",
    "creator_media",
    "manga_chapters",
    "game_editions",
    "videos",
    "course_lessons",
    "adult_scenes",
  ] as const;
  const associations = await db
    .selectNoFrom((eb) => [
      eb
        .or(
          foreignTables.map((table) =>
            eb.exists(
              eb
                .selectFrom(table)
                .select(sql<number>`1`.as("present"))
                .where("file_asset_id", "=", fileAssetId)
            )
          )
        )
        .as("foreignOwner"),
      eb
        .exists(
          eb
            .selectFrom("subtitle_artifacts")
            .select(sql<number>`1`.as("present"))
            .where("media_file_asset_id", "=", fileAssetId)
            .where("kind", "=", "external")
        )
        .as("externalSubtitle"),
    ])
    .executeTakeFirstOrThrow();
  if (associations.foreignOwner) conflict("Another media domain owns this file.");
  if (associations.externalSubtitle)
    conflict("An external subtitle association requires separate review.");
  let chain: Awaited<ReturnType<typeof readMusicReceiptChain>>;
  try {
    chain = await readMusicReceiptChain(db, fileAssetId, excludePlanId ? { excludePlanId } : {});
    if (chain) {
      if (
        chain.albumId !== albumId ||
        chain.editionId !== link.editionId ||
        chain.trackId !== link.trackId ||
        chain.currentPath !== file.path ||
        path.resolve(chain.libraryRoot) !== path.resolve(root.path) ||
        !(await verifyTargetContainment(chain.originalContainment)) ||
        !(await verifyTargetContainment(chain.currentContainment))
      )
        conflict();
      const confirm = (trx: Db) => assertCompletedMusicImportBinding(trx, chain!.originalBinding);
      if (db.isTransaction) await confirm(db);
      else {
        const transaction = db.transaction();
        await (
          isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
        ).execute(confirm);
      }
    }
  } catch (error) {
    conflict(
      error instanceof MusicRenameProofConflict
        ? error.message
        : "The original Music import binding requires review before rename."
    );
  }
  const readiness = await readAlbumMetadataReadiness(db, albumId);
  if (!readiness.canChange)
    conflict("Unresolved Music imports or incomplete album evidence prevent rename.");

  const album = parse(
    z.object({ title: display, year: bindingSchema.shape.album.shape.year, artistId: uuid }),
    await db
      .selectFrom("album_groups")
      .select([
        text(db, "title", 4000).as("title"),
        number("release_year").as("year"),
        text(db, "artist_identity_id", 36).as("artistId"),
        sql<number>`case when release_year is null then 1 else 0 end`.as("year_null"),
      ])
      .where("identity_id", "=", albumId)
      .executeTakeFirst()
  );
  // A non-null invalid year must not masquerade as an absent year.
  const invalidYear = await db
    .selectFrom("album_groups")
    .select(sql<number>`1`.as("present"))
    .where("identity_id", "=", albumId)
    .where("release_year", "is not", null)
    .where((eb) => eb.or([eb("release_year", "<", 1), eb("release_year", ">", 9999)]))
    .executeTakeFirst();
  if (invalidYear) conflict();
  const artist = parse(
    z.object({ name: display }),
    await db
      .selectFrom("artists")
      .select(text(db, "name", 4000).as("name"))
      .where("identity_id", "=", album.artistId)
      .executeTakeFirst()
  );
  const editionRow = await db
    .selectFrom("album_editions")
    .select([
      text(db, "name", 4000).as("name"),
      sql<number>`case when name is null then 1 else 0 end`.as("name_null"),
      number("disc_count").as("discCount"),
      text(db, "media_formats", 64000).as("mediaFormats"),
    ])
    .where("id", "=", link.editionId)
    .where("album_group_identity_id", "=", albumId)
    .executeTakeFirst();
  if (!editionRow || (!editionRow.name_null && editionRow.name === null)) conflict();
  const edition = parse(z.object({ name: display.nullable() }), editionRow);
  const track = parse(
    z.object({ title: display, disc: integer.min(1), track: integer.min(1) }),
    await db
      .selectFrom("tracks")
      .select([
        text(db, "title", 4000).as("title"),
        number("disc_number").as("disc"),
        number("track_number").as("track"),
      ])
      .where("id", "=", link.trackId)
      .where("album_edition_id", "=", link.editionId)
      .executeTakeFirst()
  );
  const config = await db
    .selectFrom("app_settings")
    .select(text(db, "value", 4000).as("value"))
    .where("key", "=", "naming.trackFile")
    .executeTakeFirst();
  const naming = { trackFile: config ? parse(display, config.value) : DEFAULT_TEMPLATES.trackFile };
  let organization;
  if (organize) {
    const folders: { artistFolder: string; albumFolder: string } = {
      artistFolder: DEFAULT_TEMPLATES.artistFolder,
      albumFolder: DEFAULT_TEMPLATES.albumFolder,
    };
    for (const key of ["artistFolder", "albumFolder"] as const) {
      const setting = await db
        .selectFrom("app_settings")
        .select(text(db, "value", 4000).as("value"))
        .where("key", "=", `naming.${key}`)
        .executeTakeFirst();
      if (setting) folders[key] = parse(display, setting.value);
    }
    const relativePath = musicOrganizationTarget(
      root.path,
      { ...naming, ...folders, multiDiscTrackFile: await readMultiDiscTemplate(db) },
      {
        artist: artist.name,
        album: album.title,
        edition: edition.name,
        year: album.year,
        disc: track.disc,
        ...musicDiscNaming(editionRow!.discCount, editionRow!.mediaFormats, track.disc),
        track: track.track,
        title: track.title,
        extension: path.extname(file.path),
      }
    );
    organization = {
      version: 1,
      ...folders,
      relativePath,
    };
  }
  const aliases = await db
    .selectFrom("file_assets")
    .select(text(db, "id", 36).as("id"))
    .where("device_id", "=", file.device_id)
    .where("inode", "=", file.inode)
    .limit(2)
    .execute();
  if (aliases.length !== 1 || aliases[0]?.id !== fileAssetId)
    conflict("Another FileAsset claims the same object.");
  const claims = await db
    .selectFrom("ownership_claims as c")
    .innerJoin("physical_files as p", "p.id", "c.physical_file_id")
    .select([
      text(db, "c.id", 36).as("id"),
      text(db, "p.id", 36).as("physicalFileId"),
      text(db, "c.owner_kind", 32).as("kind"),
      text(db, "c.owner_ref", 36).as("owner"),
      text(db, "c.path", 8192).as("path"),
      text(db, "p.device_id", 64).as("deviceId"),
      text(db, "p.inode", 64).as("inode"),
    ])
    .where((eb) =>
      eb.or([
        eb.and([eb("p.device_id", "=", file.device_id), eb("p.inode", "=", file.inode)]),
        eb("c.path", "=", file.path),
      ])
    )
    .where("c.active", "=", 1)
    .limit(2)
    .execute();
  if (
    claims.length > 1 ||
    claims.some(
      (claim) =>
        claim.kind !== "library" ||
        claim.owner !== fileAssetId ||
        claim.path !== file.path ||
        claim.deviceId !== file.device_id ||
        claim.inode !== file.inode
    )
  )
    conflict("The physical object has shared or foreign ownership.");
  const proof = parse(bindingSchema, {
    kind: "music",
    version: 1,
    ownership: {
      fileAssetId,
      albumId,
      artistId: album.artistId,
      editionId: link.editionId,
      trackId: link.trackId,
      anchor,
    },
    album: { title: album.title, year: album.year },
    artist,
    edition,
    track,
    root,
    naming,
    ...(organization ? { organization } : {}),
    ...(chain
      ? {
          receiptChain: {
            version: chain.version,
            importPlanId: chain.importPlanId,
            importDigest: chain.importDigest,
            predecessorPlanId: chain.predecessorPlanId,
            predecessorDigest: chain.predecessorDigest,
            chainDigest: chain.chainDigest,
          },
        }
      : {}),
    fileOwnership: {
      deviceId: file.device_id,
      inode: file.inode,
      sizeBytes: file.size_bytes,
      linkCount: file.link_count,
      claims: claims.map(({ id, physicalFileId }) => ({ id, physicalFileId })),
    },
  });
  return { proof, file, renameCount: chain?.renameCount ?? 0 };
}

/** Canonical proof only: never includes the active rename itself or mutable file paths. */
export async function readMusicRenameBindings(
  db: Db,
  fileAssetId: string,
  albumId: string,
  root: RegisteredRoot,
  excludePlanId?: string,
  organize = false
): Promise<string> {
  return JSON.stringify(
    (await readProof(db, fileAssetId, albumId, root, excludePlanId, organize)).proof
  );
}

async function readMusicRenditionFileContext(
  db: Db,
  rawTarget: MusicRenditionOrganizationTarget,
  excludePlanId?: string
) {
  const target = musicRenditionOrganizationTargetSchema.parse(rawTarget);
  const file = await readMusicRenameFile(db, target.fileAssetId);
  const chain = await readMusicReceiptChain(db, target.fileAssetId, {
    ...(excludePlanId ? { excludePlanId } : {}),
    scope: {
      version: 2,
      albumId: target.albumIdentityId,
      editionId: target.editionId,
      representationId: target.representationId,
      trackId: target.trackId,
    },
  });
  if (!chain || chain.currentPath !== file.path)
    conflict("The rendition import receipt requires review.");
  const saved = validateSavedMusicRenditionBinding(chain.originalBinding);
  const confirm = async (trx: Db) => {
    try {
      await assertCompletedMusicImportBinding(trx, {
        version: 1,
        albumIdentityId: saved.albumIdentityId,
        editionId: saved.editionId,
        revision: saved.contentRevision,
        artist: saved.artist,
        title: saved.title,
        releaseYear: saved.releaseYear,
        tracks: saved.tracks,
      });
    } catch (error) {
      if (error instanceof MusicImportBindingError)
        conflict("The historical rendition import binding requires review.");
      throw error;
    }
  };
  if (db.isTransaction) await confirm(db);
  else {
    const tx = db.transaction();
    await (isPostgresDb(db) ? tx.setIsolationLevel("repeatable read") : tx).execute(confirm);
  }
  const slot = await db
    .selectFrom("music_representations")
    .select(["audio_target", "root_folder_id"])
    .where("id", "=", target.representationId)
    .where("edition_id", "=", target.editionId)
    .executeTakeFirst();
  if (
    !slot ||
    slot.audio_target.length > 1024 ||
    JSON.stringify(JSON.parse(slot.audio_target)) !== JSON.stringify(saved.audioGoal)
  )
    conflict();
  const rootRow = await db
    .selectFrom("root_folders")
    .select(["id", "domain", text(db, "path", 8192).as("path")])
    .where("id", "=", slot.root_folder_id)
    .executeTakeFirst();
  const root = parse(musicRenditionRenameBindingSchema.shape.root, {
    id: rootRow?.id,
    domain: rootRow?.domain,
    path: rootRow?.path,
    kind: "library",
    writable: true,
  });
  if (
    !isWithin(path.resolve(root.path), path.resolve(file.path)) ||
    !(await verifyTargetContainment(chain.originalContainment)) ||
    !(await verifyTargetContainment(chain.currentContainment))
  )
    conflict();
  const mappings = await db
    .selectFrom("music_representation_files")
    .selectAll()
    .where("file_asset_id", "=", target.fileAssetId)
    .limit(2)
    .execute();
  if (
    mappings.length !== 1 ||
    mappings[0]?.representation_id !== target.representationId ||
    mappings[0].edition_id !== target.editionId ||
    mappings[0].track_id !== target.trackId
  )
    conflict();
  for (const table of [
    "track_file_mappings",
    "music_file_assignments",
    "movie_edition_files",
    "movie_representation_files",
    "movie_file_assignments",
    "episode_file_mappings",
    "episode_representation_files",
    "series_file_assignments",
    "edition_format_assets",
    "audiobook_parts",
    "comic_issues",
    "podcast_episodes",
    "creator_media",
    "manga_chapters",
    "game_editions",
    "videos",
    "course_lessons",
    "adult_scenes",
  ] as const)
    if (
      await db
        .selectFrom(table)
        .select(sql<number>`1`.as("present"))
        .where("file_asset_id", "=", target.fileAssetId)
        .limit(1)
        .executeTakeFirst()
    )
      conflict("Another owner claims this rendition file.");
  if (
    !(
      hasMusicRepresentationOwnedStageAdmission(db, {
        albumId: target.albumIdentityId,
        editionId: target.editionId,
        representationId: target.representationId,
        trackId: target.trackId,
        fileAssetId: target.fileAssetId,
      }) ||
      hasMusicRenditionStageReviewAdmission(db, {
        albumId: target.albumIdentityId,
        editionId: target.editionId,
        representationId: target.representationId,
        trackId: target.trackId,
        fileAssetId: target.fileAssetId,
      })
    ) &&
    (await db
      .selectFrom("staged_derivations")
      .select("id")
      .where("active_source_file_asset_id", "=", target.fileAssetId)
      .limit(1)
      .executeTakeFirst())
  )
    conflict();
  if (
    await db
      .selectFrom("subtitle_artifacts")
      .select("id")
      .where("media_file_asset_id", "=", target.fileAssetId)
      .where("kind", "=", "external")
      .limit(1)
      .executeTakeFirst()
  )
    conflict();
  if (!(await readAlbumMetadataReadiness(db, target.albumIdentityId)).canChange) conflict();
  const row = await db
    .selectFrom("tracks as t")
    .innerJoin("album_editions as e", "e.id", "t.album_edition_id")
    .innerJoin("album_groups as a", "a.identity_id", "e.album_group_identity_id")
    .innerJoin("artists as artist", "artist.identity_id", "a.artist_identity_id")
    .select([
      "a.artist_identity_id as artistId",
      "a.title as album",
      "a.release_year as year",
      "artist.name as artist",
      "e.name as edition",
      "t.title",
      "t.disc_number as disc",
      "t.track_number as track",
    ])
    .where("t.id", "=", target.trackId)
    .where("e.id", "=", target.editionId)
    .where("a.identity_id", "=", target.albumIdentityId)
    .executeTakeFirstOrThrow();
  const aliases = await db
    .selectFrom("file_assets")
    .select("id")
    .where("device_id", "=", file.device_id)
    .where("inode", "=", file.inode)
    .limit(2)
    .execute();
  const claims = await db
    .selectFrom("ownership_claims as c")
    .innerJoin("physical_files as p", "p.id", "c.physical_file_id")
    .select([
      "c.id",
      "p.id as physicalFileId",
      "c.owner_kind as kind",
      "c.owner_ref as owner",
      "c.path",
      "p.device_id as device",
      "p.inode",
    ])
    .where((eb) =>
      eb.or([
        eb.and([eb("p.device_id", "=", file.device_id), eb("p.inode", "=", file.inode)]),
        eb("c.path", "=", file.path),
      ])
    )
    .where("c.active", "=", 1)
    .limit(2)
    .execute();
  if (
    aliases.length !== 1 ||
    aliases[0]?.id !== target.fileAssetId ||
    claims.length !== 1 ||
    claims.some(
      (claim) =>
        claim.kind !== "library" ||
        claim.owner !== target.fileAssetId ||
        claim.path !== file.path ||
        claim.device !== file.device_id ||
        claim.inode !== file.inode
    )
  )
    conflict();
  const album = parse(musicRenditionRenameBindingSchema.shape.album, {
    title: row.album,
    year: row.year,
  });
  const artist = parse(musicRenditionRenameBindingSchema.shape.artist, { name: row.artist });
  const edition = parse(musicRenditionRenameBindingSchema.shape.edition, { name: row.edition });
  const track = parse(musicRenditionRenameBindingSchema.shape.track, {
    title: row.title,
    disc: row.disc,
    track: row.track,
  });
  const proof = parse(renditionFileProofSchema, {
    kind: "music-rendition",
    version: 2,
    ownership: {
      fileAssetId: target.fileAssetId,
      albumId: target.albumIdentityId,
      artistId: row.artistId,
      editionId: target.editionId,
      representationId: target.representationId,
      trackId: target.trackId,
      anchor: null,
    },
    album,
    artist,
    edition,
    track,
    root,
    receiptChain: {
      version: 2,
      importPlanId: chain.importPlanId,
      importDigest: chain.importDigest,
      predecessorPlanId: chain.predecessorPlanId,
      predecessorDigest: chain.predecessorDigest,
      chainDigest: chain.chainDigest,
    },
    fileOwnership: {
      deviceId: file.device_id,
      inode: file.inode,
      sizeBytes: file.size_bytes,
      linkCount: file.link_count,
      claims: claims.map(({ id, physicalFileId }) => ({ id, physicalFileId })),
    },
  });
  return { proof, file };
}

/** Private structural evidence; callers still authorize effects and verify current source bytes. */
export async function readMusicRenditionFileProof(
  db: Db,
  rawTarget: MusicRenditionOrganizationTarget,
  excludePlanId?: string
) {
  return (await readMusicRenditionFileContext(db, rawTarget, excludePlanId)).proof;
}

/** Private exact-slot evidence; callers must not publish its paths or saved binding. */
export async function readMusicRenditionRenameBindings(
  db: Db,
  rawTarget: MusicRenditionOrganizationTarget,
  excludePlanId?: string
): Promise<string> {
  const { proof, file } = await readMusicRenditionFileContext(db, rawTarget, excludePlanId);
  const naming: { trackFile: string } = { trackFile: DEFAULT_TEMPLATES.trackFile };
  const folders: { artistFolder: string; albumFolder: string } = {
    artistFolder: DEFAULT_TEMPLATES.artistFolder,
    albumFolder: DEFAULT_TEMPLATES.albumFolder,
  };
  for (const key of ["trackFile", "artistFolder", "albumFolder"] as const) {
    const setting = await db
      .selectFrom("app_settings")
      .select(text(db, "value", 4000).as("value"))
      .where("key", "=", `naming.${key}`)
      .executeTakeFirst();
    if (setting) {
      if (key === "trackFile") naming.trackFile = parse(display, setting.value);
      else folders[key] = parse(display, setting.value);
    }
  }
  const discs = await db
    .selectFrom("album_editions")
    .select([number("disc_count").as("discCount"), text(db, "media_formats", 64000).as("mediaFormats")])
    .where("id", "=", proof.ownership.editionId)
    .executeTakeFirst();
  if (!discs) conflict();
  const relativePath = musicOrganizationTarget(
    proof.root.path,
    { ...naming, ...folders, multiDiscTrackFile: await readMultiDiscTemplate(db) },
    {
      artist: proof.artist.name,
      album: proof.album.title,
      edition: proof.edition.name,
      year: proof.album.year,
      disc: proof.track.disc,
      ...musicDiscNaming(discs.discCount, discs.mediaFormats, proof.track.disc),
      track: proof.track.track,
      title: proof.track.title,
      extension: path.extname(file.path),
    }
  );
  return JSON.stringify(
    parse(musicRenditionRenameBindingSchema, {
      kind: proof.kind,
      version: proof.version,
      ownership: proof.ownership,
      album: proof.album,
      artist: proof.artist,
      edition: proof.edition,
      track: proof.track,
      root: proof.root,
      naming,
      organization: { version: 1, ...folders, relativePath },
      receiptChain: proof.receiptChain,
      fileOwnership: proof.fileOwnership,
    })
  );
}

/** Full bytes outside writer admission; also usable for a token-free unchanged public view. */
export async function verifyMusicRenditionRenameSource(
  db: Db,
  rawTarget: MusicRenditionOrganizationTarget,
  currentPath: string
) {
  if (db.isTransaction) conflict("Rendition byte verification must precede writer admission.");
  const target = musicRenditionOrganizationTargetSchema.parse(rawTarget);
  const options = {
    scope: {
      version: 2 as const,
      albumId: target.albumIdentityId,
      editionId: target.editionId,
      representationId: target.representationId,
      trackId: target.trackId,
    },
  };
  const chain = await readMusicReceiptChain(db, target.fileAssetId, options);
  if (!chain || chain.currentPath !== currentPath) conflict();
  validateSavedMusicRenditionBinding(chain.originalBinding);
  const snapshot = await sourceContentSnapshot(currentPath, {
    type: "file",
    deviceId: chain.receipt.deviceId,
    inode: chain.receipt.inode,
    sizeBytes: chain.receipt.sizeBytes,
  });
  if (
    snapshot.sha256 !== chain.receipt.sha256 ||
    snapshot.identity.linkCount !== 1 ||
    !(await verifyTargetContainment(chain.currentContainment)) ||
    JSON.stringify(await readMusicReceiptChain(db, target.fileAssetId, options)) !==
      JSON.stringify(chain)
  )
    conflict("The current rendition bytes differ from their original receipt.");
  return snapshot;
}

/** The app's canonical root conveys its global read-only policy, never the rendition's path. */
export function assertMusicRenditionOrganizationWritable(runtime: Pick<Runtime, "workbench">) {
  const roots = runtime.workbench.roots().filter((root) => root.id === "library:music");
  if (roots.length !== 1 || !roots[0]!.writable)
    conflict("The Music library is read-only or unavailable for organization.");
}

export async function previewMusicRename(
  db: Db,
  runtime: Pick<Runtime, "workbench">,
  resourceRef: string,
  albumId: string,
  finish: (
    rows: RenamePreviewRow[],
    contexts: Map<string, { file: FileAssetsTable; rootPath: string }>
  ) => Promise<RenamePreviewRow[]>,
  organize = false,
  selectedIds?: string[]
): Promise<RenamePreviewResult | null> {
  parse(uuid, albumId);
  if (resourceRef !== `album:${albumId}`) conflict();
  if (
    selectedIds &&
    (!organize ||
      !selectedIds.length ||
      selectedIds.length > LIMIT ||
      new Set(selectedIds).size !== selectedIds.length ||
      selectedIds.some((id) => !uuid.safeParse(id).success))
  )
    conflict();
  if (
    !(await db
      .selectFrom("album_groups")
      .select(sql<number>`1`.as("present"))
      .where("identity_id", "=", albumId)
      .executeTakeFirst())
  )
    return null;
  const roots = runtime.workbench.roots().filter((root) => root.id === "library:music");
  const root = roots.length === 1 ? rootSchema.safeParse(roots[0]) : null;
  const membership = db
    .selectFrom("track_file_mappings as m")
    .innerJoin("tracks as t", "t.id", "m.track_id")
    .innerJoin("album_editions as e", "e.id", "t.album_edition_id")
    .select("m.file_asset_id")
    .where("e.album_group_identity_id", "=", albumId)
    .union(
      db
        .selectFrom("music_file_assignments")
        .select("file_asset_id")
        .where("album_identity_id", "=", albumId)
    );
  const count = await db
    .selectFrom(membership.as("members"))
    .select(sql<number | string>`count(*)`.as("total"))
    .executeTakeFirstOrThrow();
  const totalFiles = Number(count.total);
  if (!Number.isSafeInteger(totalFiles) || totalFiles < 0) conflict();
  let membersQuery = db
    .selectFrom(membership.as("members"))
    .select(text(db, "file_asset_id", 36).as("id"))
    .orderBy("file_asset_id")
    .limit(LIMIT + 1);
  if (selectedIds) membersQuery = membersQuery.where("file_asset_id", "in", selectedIds);
  const members = await membersQuery.execute();
  if (selectedIds && members.length !== selectedIds.length) conflict();
  const contexts = new Map<string, { file: FileAssetsTable; rootPath: string }>();
  const rows: RenamePreviewRow[] = [];
  const directories = createMusicRenameDirectoryReview();
  for (const member of members.slice(0, LIMIT)) {
    const row: RenamePreviewRow = {
      fileAssetId: member.id ?? "",
      currentPath: "",
      proposedPath: null,
      status: "needs_review",
      representation: null,
      quality: null,
      releaseGroup: null,
      warnings: [],
      companions: [],
      companionsTruncated: false,
    };
    rows.push(row);
    try {
      if (!root?.success) conflict("A writable registered Music library root is required.");
      const registeredRoot: RegisteredRoot = {
        id: root.data.id,
        kind: root.data.kind,
        path: root.data.path,
        writable: root.data.writable,
        ...(root.data.domain === undefined ? {} : { domain: root.data.domain }),
        ...(root.data.excludedPaths === undefined
          ? {}
          : { excludedPaths: root.data.excludedPaths }),
      };
      const file = await readMusicRenameFile(db, row.fileAssetId);
      row.currentPath = file.path;
      contexts.set(row.fileAssetId, { file, rootPath: root.data.path });
      const { proof, renameCount } = await readProof(
        db,
        row.fileAssetId,
        albumId,
        registeredRoot,
        undefined,
        organize
      );
      if (renameCount >= 8)
        conflict("The Music receipt chain has reached its reviewed rename limit.");
      row.representation = proof.edition.name ?? "Default edition";
      const directory = path.dirname(file.path);
      await containPath(file.path, [registeredRoot]);
      if (
        await db
          .selectFrom("rename_operations")
          .select(sql<number>`1`.as("present"))
          .where("active_file_asset_id", "=", file.id)
          .limit(1)
          .executeTakeFirst()
      )
        conflict("An existing rename must finish or be reviewed first.");
      const name = new NamingEngine({ templates: proof.naming }).track({
        artist: proof.artist.name,
        album: proof.album.title,
        edition: proof.edition.name,
        year: proof.album.year,
        disc: proof.track.disc,
        track: proof.track.track,
        title: proof.track.title,
        extension: path.extname(file.path),
      }).fileName;
      row.proposedPath = proof.organization
        ? path.resolve(proof.root.path, proof.organization.relativePath)
        : path.join(directory, name);
      parse(filePath, row.proposedPath);
      await containPath(row.proposedPath, [registeredRoot]);
      // No-op previews cannot move a companion; all actual path changes retain the hold.
      if (row.proposedPath !== row.currentPath) await directories.assert(file.path);
      row.status = row.proposedPath === row.currentPath ? "unchanged" : "ready";
    } catch (error) {
      row.warnings.push(
        error instanceof AppError
          ? error.message
          : "Music rename evidence could not be verified safely."
      );
      row.status = "needs_review";
    }
  }
  const finished = await finish(
    rows.filter((row) => contexts.has(row.fileAssetId)),
    contexts
  );
  await directories.verify();
  const byId = new Map(finished.map((row) => [row.fileAssetId, row]));
  return {
    resourceRef,
    previewOnly: true,
    totalFiles,
    rows: rows.map((row) => byId.get(row.fileAssetId) ?? row),
    truncated: selectedIds ? false : totalFiles > LIMIT || members.length > LIMIT,
  };
}
