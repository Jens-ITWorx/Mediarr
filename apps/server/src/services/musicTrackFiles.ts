import { successMessage } from "@mediarr/contracts/success-messages";
import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash, randomUUID } from "node:crypto";
import { lstat } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";
import {
  AppError,
  ErrorCode,
  musicAudioInspectionSchema,
  musicTrackFilesSnapshotSchema,
  isPartialCalendarDate,
  musicRenditionOrganizationTargetSchema,
  musicRenditionAudioReviewSchema,
  musicRenditionAudioAnalyzeSchema,
  musicRenditionAudioAnalyzeAckSchema,
  type MusicRenditionOrganizationTarget,
} from "@mediarr/contracts";
import { isPostgresDb, sql, type Db } from "@mediarr/database";
import {
  readAlbumMetadataReadiness,
  withLibraryMetadataWrite,
  withMusicEditionWrite,
  withMusicFileWrite,
  withMusicRepresentationFileWrite,
  hasMusicRepresentationOwnedStageAdmission,
} from "@mediarr/domain";
import { assertCapability } from "@mediarr/effects";
import { EventLog, JobEngine, type DomainEvent, type JobContext } from "@mediarr/jobs";
import { probeAudiobookFile } from "@mediarr/audiobooks";
import {
  captureTargetContainment,
  containPath,
  isWithin,
  musicRenameBindingSchema,
  probeMusicAudio,
  sourceContentSnapshot,
  verifyTargetContainment,
  readFlacPreservation,
  flacCommentValues,
  flacTitleCopyReview,
  flacTagCopyReview,
  readMp3Preservation,
  mp3TagCopyReview,
  type Mp3TagCopyReview,
  type FlacCopyReview,
  type FlacTitleCopyReview,
  type MusicAudioProbeRunner,
  readMusicReceiptChain,
  MusicRenameProofConflict,
} from "@mediarr/storage";
import type { Runtime } from "./runtime.js";
import { knownFileSize } from "./fileSize.js";
import { readMusicTrackArtistCredits, readMusicEditionCreditEvidence, musicTrackArtistCreditsFromEvidence } from "./musicArtistCredits.js";
import { musicBrainzTagReference, projectMusicBrainzTags } from "./musicTagComparison.js";
import { readMusicRenditionFileProof } from "./musicRename.js";
import { hasMusicRenditionStageReviewAdmission } from "./musicRenditionStageOwnership.js";
import {
  musicRetagCurrent,
  musicRetagObservedSchema,
  readMusicRetagPlan,
  readMusicTaggingProfile,
} from "./musicRetagPlan.js";

type TrackRuntime = Pick<Runtime, "authorizeDatabaseMutation" | "workbench" | "events">;
type ReplaceRuntime = TrackRuntime & Pick<Runtime, "commands">;
type Scope = { albumId: string; editionId: string; trackId: string };
type Target = Scope & { fileId: string; actorUserId: string };
type FileScope = Scope & { fileId: string; representationId?: string };
const uuid = z.string().uuid();
const revision = z.string().regex(/^[a-f0-9]{64}$/);
const label = z
  .string()
  .min(1)
  .max(1000)
  .regex(/^[^\u0000-\u001f\u007f-\u009f]+$/);
const date = z
  .string()
  .max(40)
  .refine((v) => Number.isFinite(Date.parse(v)));
const integer = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const MAX_JSON = 1024 * 1024;
const sourceSchema = z
  .object({
    version: z.literal(1),
    sha256: revision,
    sizeBytes: integer,
    mtime: date,
    mtimeNs: z.string().regex(/^\d{1,32}$/),
    ctimeNs: z.string().regex(/^\d{1,32}$/),
    deviceId: z.string().regex(/^\d{1,64}$/),
    inode: z.string().regex(/^\d{1,64}$/),
    linkCount: z.literal(1),
  })
  .strict();
const payloadSchema = z
  .object({
    version: z.literal(1),
    albumId: uuid,
    editionId: uuid,
    trackId: uuid,
    fileId: uuid,
    actorUserId: uuid,
    expectedRevision: revision,
  })
  .strict();
const renditionPayloadSchema = payloadSchema
  .extend({ version: z.literal(2), kind: z.literal("music-rendition"), representationId: uuid })
  .strict();
const analysisPayloadSchema = z.discriminatedUnion("version", [
  payloadSchema,
  renditionPayloadSchema,
]);
const conflict = (message = "Music file evidence changed; refresh and review again") =>
  new AppError(ErrorCode.CONFLICT, message, 409);
const notFound = () => new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_track_file_not_found_f820981c0c"), 404);
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
function text(db: Db, column: string, max: number) {
  const ref = sql.ref(column);
  const size = isPostgresDb(db) ? sql`octet_length(${ref})` : sql`length(cast(${ref} as blob))`;
  return sql<string | null>`case when ${size} <= ${max} then ${ref} else null end`;
}
function numeric(db: Db, column: string, max = Number.MAX_SAFE_INTEGER) {
  const ref = sql.ref(column);
  const typed = isPostgresDb(db) ? sql`true` : sql`typeof(${ref}) in ('integer','real')`;
  return sql<
    number | null
  >`case when ${typed} and ${ref} >= 0 and ${ref} <= cast(${max} as bigint) then ${ref} else null end`;
}
function parse<T>(schema: z.ZodType<T>, value: unknown): T {
  const result = schema.safeParse(value);
  if (!result.success)
    throw conflict("Stored Music evidence is invalid or exceeds the inspection limit");
  return result.data;
}
async function authority(
  db: Db,
  runtime: TrackRuntime,
  actorId: string,
  lock = false,
  operation:
    | "music.audio-analyze"
    | "music.title-copy"
    | "music.title-copy-retire"
    | "music.track-replace" = "music.audio-analyze"
) {
  let query = db
    .selectFrom("users")
    .select("id")
    .where("id", "=", actorId)
    .where("role", "=", "admin")
    .where("disabled_at", "is", null);
  if (lock && isPostgresDb(db)) query = query.forShare();

  const verify = async () => {
    if (!(await query.executeTakeFirst()))
      throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
    let modes = db
      .selectFrom("app_settings")
      .select(["key", text(db, "value", 32).as("value")])
      .where("key", "in", ["runtime.mode", "runtime.denyAllSideEffects"]);
    if (lock && isPostgresDb(db)) modes = modes.forShare();
    for (const setting of await modes.execute()) {
      if (
        setting.key === "runtime.mode" &&
        !["normal", "paused", "maintenance", "safe", "drain"].includes(setting.value ?? "")
      )
        throw new AppError(ErrorCode.EFFECT_DENIED, applicationMessage("apiMessage.runtime_mode_requires_review_2639ab960a"), 503);
      if (setting.key === "runtime.denyAllSideEffects" && setting.value !== "0")
        throw new AppError(ErrorCode.EFFECT_DENIED, successMessage(operation === "music.track-replace"
          ? "successMessage.authority.trackReplacementObserve" : "successMessage.authority.audioAnalysisObserve"), 503);
    }
  };
  await verify();
  const grant = await runtime.authorizeDatabaseMutation(db, operation);
  if (!grant)
    throw new AppError(
      ErrorCode.EFFECT_DENIED,
      successMessage(operation === "music.track-replace"
        ? "successMessage.authority.trackReplacementRuntime" : "successMessage.authority.audioAnalysisRuntime"),
      503
    );
  assertCapability(grant, "DB_MUTATE", operation);
  await verify();
}
function root(runtime: TrackRuntime) {
  const roots = runtime.workbench
    .roots()
    .filter((r) => r.id === "library:music" && r.kind === "library" && r.domain === "music");
  if (roots.length !== 1) throw conflict("Music library root is unavailable");
  return roots[0]!;
}
async function catalog(db: Db, scope: Scope) {
  const row = await db
    .selectFrom("tracks as t")
    .innerJoin("album_editions as e", "e.id", "t.album_edition_id")
    .innerJoin("album_groups as a", "a.identity_id", "e.album_group_identity_id")
    .innerJoin("artists as r", "r.identity_id", "a.artist_identity_id")
    .select([
      text(db, "r.identity_id", 36).as("artistId"),
      text(db, "r.name", 4000).as("artist"),
      text(db, "a.title", 4000).as("album"),
      text(db, "t.title", 4000).as("title"),
      numeric(db, "a.release_year", 9999).as("year"),
      text(db, "a.first_release_date", 10).as("firstReleaseDate"),
      sql<number>`case when a.release_year is null then 0 else 1 end`.as("hasYear"),
      numeric(db, "t.disc_number", 1000).as("discNumber"),
      numeric(db, "t.track_number", 10000).as("trackNumber"),
    ])
    .where("t.id", "=", scope.trackId)
    .where("e.id", "=", scope.editionId)
    .where("a.identity_id", "=", scope.albumId)
    .executeTakeFirst();
  if (!row) throw notFound();
  parse(uuid, row.artistId);
  const result = {
    artist: parse(label, row.artist),
    album: parse(label, row.album),
    title: parse(label, row.title),
    date: row.hasYear ? String(parse(z.number().int().min(1).max(9999), row.year)) : null,
    discNumber: parse(z.number().int().min(1).max(1000), row.discNumber),
    trackNumber: parse(z.number().int().min(1).max(10000), row.trackNumber),
  };
  return {
    artistId: row.artistId!,
    value: result,
    albumFirstReleaseDate:
      isPartialCalendarDate(row.firstReleaseDate) &&
      row.firstReleaseDate.slice(0, 4) === result.date
        ? row.firstReleaseDate
        : null,
  };
}
async function readFile(db: Db, target: FileScope) {
  const query = db
    .selectFrom("file_assets as f")
    .select([
      text(db, "f.path", 8192).as("path"),
      numeric(db, "f.size_bytes").as("sizeBytes"),
      text(db, "f.mtime", 40).as("mtime"),
      text(db, "f.device_id", 64).as("deviceId"),
      text(db, "f.inode", 64).as("inode"),
      numeric(db, "f.link_count").as("linkCount"),
      text(db, "f.updated_at", 40).as("updatedAt"),
      text(db, "f.media_info", MAX_JSON).as("mediaInfo"),
      sql<number>`case when f.media_info is null then 0 else 1 end`.as("hasMediaInfo"),
      sql<number>`case when f.missing_since is null then 0 else 1 end`.as("missing"),
      text(db, "f.post_processing_until", 40).as("postProcessingUntil"),
      sql<number>`case when f.post_processing_until is null then 0 else 1 end`.as(
        "hasPostProcessing"
      ),
      sql<number>`case when (f.mtime is not null and ${text(db, "f.mtime", 40)} is null) or (f.device_id is not null and ${text(db, "f.device_id", 64)} is null) or (f.inode is not null and ${text(db, "f.inode", 64)} is null) or (f.link_count is not null and ${numeric(db, "f.link_count")} is null) then 1 else 0 end`.as(
        "invalidPhysical"
      ),
    ])
    .where("f.id", "=", target.fileId);
  const row = target.representationId
    ? await query
        .innerJoin("music_representation_files as m", "m.file_asset_id", "f.id")
        .where("m.track_id", "=", target.trackId)
        .where("m.edition_id", "=", target.editionId)
        .where("m.representation_id", "=", target.representationId)
        .executeTakeFirst()
    : await query
        .innerJoin("track_file_mappings as m", "m.file_asset_id", "f.id")
        .where("m.track_id", "=", target.trackId)
        .executeTakeFirst();
  if (!row) throw notFound();
  const filePath = parse(
    z
      .string()
      .min(1)
      .max(8192)
      .regex(/^[^\u0000-\u001f\u007f-\u009f]+$/),
    row.path
  );
  let info: Record<string, unknown> | null = null;
  let invalid = false;
  if (row.hasMediaInfo) {
    try {
      const parsed: unknown = JSON.parse(row.mediaInfo ?? "");
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) invalid = true;
      else info = parsed as Record<string, unknown>;
    } catch {
      invalid = true;
    }
  } else info = {};
  const inspection = musicAudioInspectionSchema.safeParse(info?.musicAudioInspection);
  if (info && "musicAudioInspection" in info && !inspection.success) invalid = true;
  const stored = inspection.success ? inspection.data : null;
  const physicalValid =
    integer.safeParse(row.sizeBytes).success &&
    date.safeParse(row.updatedAt).success &&
    date.safeParse(row.mtime).success &&
    row.deviceId !== null &&
    /^\d{1,64}$/.test(row.deviceId) &&
    row.inode !== null &&
    /^\d{1,64}$/.test(row.inode) &&
    row.linkCount === 1;
  invalid ||= !physicalValid || !!row.invalidPhysical;
  const source = sourceSchema.safeParse(info?.musicAudioInspectionSource);
  if (info && "musicAudioInspectionSource" in info && !source.success) invalid = true;
  const stale =
    !!stored &&
    (!!row.missing ||
      !source.success ||
      source.data.sizeBytes !== row.sizeBytes ||
      source.data.mtime !== row.mtime ||
      source.data.deviceId !== row.deviceId ||
      source.data.inode !== row.inode ||
      source.data.linkCount !== row.linkCount);
  return {
    row,
    path: filePath,
    info,
    inspection: stored,
    source: source.success ? source.data : null,
    invalid,
    evidenceStatus: invalid
      ? ("invalid" as const)
      : stale
        ? ("stale" as const)
        : stored
          ? ("recorded" as const)
          : ("unavailable" as const),
  };
}
async function ownership(
  db: Db,
  target: Scope & { fileId: string },
  file: Awaited<ReturnType<typeof readFile>>
) {
  let reason: string | null = null;
  const mappings = await db
    .selectFrom("track_file_mappings")
    .select(text(db, "track_id", 36).as("trackId"))
    .where("file_asset_id", "=", target.fileId)
    .orderBy("track_id")
    .limit(2)
    .execute();
  if (mappings.length !== 1 || mappings[0]?.trackId !== target.trackId)
    reason = "Shared track mappings require review";
  const anchor = await db
    .selectFrom("music_file_assignments")
    .select([
      text(db, "album_identity_id", 36).as("albumId"),
      text(db, "edition_id", 36).as("editionId"),
      text(db, "revision", 64).as("revision"),
      text(db, "updated_at", 40).as("updatedAt"),
    ])
    .where("file_asset_id", "=", target.fileId)
    .executeTakeFirst();
  if (
    anchor &&
    (anchor.albumId !== target.albumId ||
      anchor.editionId !== target.editionId ||
      !musicRenameBindingSchema.shape.ownership.shape.anchor
        .unwrap()
        .shape.revision.safeParse(anchor.revision).success ||
      !date.safeParse(anchor.updatedAt).success)
  )
    reason = "Retained file scope requires review";
  for (const table of [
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
  ] as const) {
    if (
      await db
        .selectFrom(table)
        .select(sql<number>`1`.as("present"))
        .where("file_asset_id", "=", target.fileId)
        .limit(1)
        .executeTakeFirst()
    )
      reason = "Another media domain owns this file";
  }
  const aliases =
    file.row.deviceId && file.row.inode
      ? await db
          .selectFrom("file_assets")
          .select(text(db, "id", 36).as("id"))
          .where("device_id", "=", file.row.deviceId)
          .where("inode", "=", file.row.inode)
          .orderBy("id")
          .limit(2)
          .execute()
      : [];
  if (aliases.length !== 1 || aliases[0]?.id !== target.fileId)
    reason = "Physical file identity is shared or incomplete";
  const claims = await db
    .selectFrom("ownership_claims as c")
    .innerJoin("physical_files as p", "p.id", "c.physical_file_id")
    .select([
      text(db, "c.id", 36).as("id"),
      text(db, "p.id", 36).as("physicalId"),
      text(db, "c.owner_kind", 32).as("kind"),
      text(db, "c.owner_ref", 36).as("owner"),
      text(db, "c.path", 8192).as("path"),
      text(db, "p.device_id", 64).as("device"),
      text(db, "p.inode", 64).as("inode"),
    ])
    .where((eb) =>
      eb.or([
        eb("c.path", "=", file.path),
        eb.and([
          eb("p.device_id", "=", file.row.deviceId ?? ""),
          eb("p.inode", "=", file.row.inode ?? ""),
        ]),
      ])
    )
    .where("c.active", "=", 1)
    .orderBy("c.id")
    .limit(2)
    .execute();
  if (
    claims.length > 1 ||
    claims.some(
      (c) =>
        !uuid.safeParse(c.id).success ||
        !uuid.safeParse(c.physicalId).success ||
        c.kind !== "library" ||
        c.owner !== target.fileId ||
        c.path !== file.path ||
        c.device !== file.row.deviceId ||
        c.inode !== file.row.inode
    )
  )
    reason = "Shared or foreign ownership requires review";
  return { reason, proof: { mappings, anchor: anchor ?? null, aliases, claims } };
}
function renditionTarget(scope: FileScope): MusicRenditionOrganizationTarget {
  return musicRenditionOrganizationTargetSchema.parse({
    albumIdentityId: scope.albumId,
    editionId: scope.editionId,
    representationId: scope.representationId,
    trackId: scope.trackId,
    fileAssetId: scope.fileId,
  });
}
async function renditionRoot(db: Db, scope: FileScope) {
  const target = renditionTarget(scope);
  const row = await db
    .selectFrom("music_representation_files as m")
    .innerJoin("music_representations as r", "r.id", "m.representation_id")
    .innerJoin("root_folders as root", "root.id", "r.root_folder_id")
    .innerJoin("tracks as t", "t.id", "m.track_id")
    .innerJoin("album_editions as e", "e.id", "m.edition_id")
    .select([
      "root.id",
      text(db, "root.path", 8192).as("path"),
      text(db, "root.label", 64).as("label"),
    ])
    .where("m.representation_id", "=", target.representationId)
    .where("m.edition_id", "=", target.editionId)
    .where("r.edition_id", "=", target.editionId)
    .where("t.album_edition_id", "=", target.editionId)
    .where("e.album_group_identity_id", "=", target.albumIdentityId)
    .where("root.domain", "=", "music")
    .where("m.track_id", "=", target.trackId)
    .where("m.file_asset_id", "=", target.fileAssetId)
    .executeTakeFirst();
  if (!row) throw notFound();
  const registered: ReturnType<typeof root> = {
    id: parse(uuid, row.id),
    kind: "library",
    domain: "music",
    writable: true,
    path: parse(
      z
        .string()
        .min(1)
        .max(8192)
        .regex(/^[^\u0000-\u001f\u007f-\u009f]+$/),
      row.path
    ),
  };
  return { registered, label: parse(z.string().min(1).max(64), row.label) };
}
async function renditionOwnership(db: Db, scope: FileScope) {
  const target = renditionTarget(scope);
  let bindings: Awaited<ReturnType<typeof readMusicRenditionFileProof>> | null = null;
  let receipt: NonNullable<Awaited<ReturnType<typeof readMusicReceiptChain>>>["receipt"] | null =
    null;
  let reason: string | null = null;
  try {
    bindings = await readMusicRenditionFileProof(db, target);
    const chain = await readMusicReceiptChain(db, target.fileAssetId, {
      scope: {
        version: 2,
        albumId: target.albumIdentityId,
        editionId: target.editionId,
        representationId: target.representationId,
        trackId: target.trackId,
      },
    });
    if (!chain) throw conflict();
    receipt = chain.receipt;
  } catch (error) {
    if (
      !(error instanceof MusicRenameProofConflict) &&
      !(error instanceof AppError && error.statusCode === 409)
    )
      throw error;
    reason = "Current rendition import and exclusive ownership evidence is required";
  }
  return { reason, proof: { kind: "music-rendition" as const, bindings, sourceReceipt: receipt } };
}
async function evidence(
  db: Db,
  runtime: TrackRuntime,
  target: FileScope,
  ignoredDerivationId?: string
) {
  const current = await catalog(db, target);
  const file = await readFile(db, target);
  const owned = target.representationId
    ? await renditionOwnership(db, target)
    : await ownership(db, target, file);
  let reason: string | null = owned.reason;
  let registered: ReturnType<typeof root> | null = null;
  try {
    registered = target.representationId
      ? (await renditionRoot(db, target)).registered
      : root(runtime);
    if (target.representationId && "bindings" in owned.proof && owned.proof.bindings) {
      const { excludedPaths, ...fields } = owned.proof.bindings.root;
      registered = { ...fields, ...(excludedPaths ? { excludedPaths } : {}) };
    }
  } catch {
    reason = "Music library root is unavailable";
  }
  if (
    registered &&
    (!isWithin(path.resolve(registered.path), path.resolve(file.path)) ||
      registered.excludedPaths?.some((p) => isWithin(path.resolve(p), path.resolve(file.path))))
  )
    reason = "File is outside the Music library scope";
  if (file.invalid) reason = "Stored file evidence is invalid or exceeds the inspection limit";
  if (file.row.missing) reason = "Missing files cannot be analyzed";
  if (
    file.row.hasPostProcessing &&
    (!file.row.postProcessingUntil ||
      !date.safeParse(file.row.postProcessingUntil).success ||
      Date.parse(file.row.postProcessingUntil) > Date.now())
  )
    reason = "An external post-processor is active";
  const rename = await db
    .selectFrom("rename_operations")
    .select("file_asset_id")
    .where("active_file_asset_id", "=", target.fileId)
    .limit(1)
    .executeTakeFirst();
  if (rename) reason = "A filename correction is active";
  let derivations = db
    .selectFrom("staged_derivations")
    .select("id")
    .where("active_source_file_asset_id", "=", target.fileId);
  if (
    ignoredDerivationId &&
    (!target.representationId ||
      hasMusicRepresentationOwnedStageAdmission(db, {
        albumId: target.albumId,
        editionId: target.editionId,
        representationId: target.representationId,
        trackId: target.trackId,
        fileAssetId: target.fileId,
      }) ||
      hasMusicRenditionStageReviewAdmission(db, {
        albumId: target.albumId,
        editionId: target.editionId,
        representationId: target.representationId,
        trackId: target.trackId,
        fileAssetId: target.fileId,
      }))
  )
    derivations = derivations.where("id", "!=", ignoredDerivationId);
  if (await derivations.limit(1).executeTakeFirst()) reason = "A tagged-copy operation is active";
  const readiness = await readAlbumMetadataReadiness(db, target.albumId);
  reason ??= readiness.reason;
  return {
    file,
    ownership: owned.proof,
    artistId: current.artistId,
    catalog: current.value,
    reason,
    root: registered,
    revision: hash({
      scope: target.representationId
        ? {
            albumId: target.albumId,
            editionId: target.editionId,
            trackId: target.trackId,
            fileId: target.fileId,
            representationId: target.representationId,
          }
        : target,
      artistId: current.artistId,
      catalog: current.value,
      file: file.row,
      root: registered,
      ownership: owned.proof,
    }),
  };
}
async function admitted<T>(
  db: Db,
  target: FileScope,
  work: (trx: Db) => Promise<T>,
  options?: {
    derivationId?: string;
    ownedStage?: NonNullable<Parameters<typeof withMusicRepresentationFileWrite>[3]>["ownedStage"];
  }
) {
  if (target.representationId) {
    if (options?.derivationId)
      throw conflict("Rendition staged ownership requires separate admission");
    return withMusicRepresentationFileWrite(
      db,
      {
        albumId: target.albumId,
        editionId: target.editionId,
        representationId: target.representationId,
        trackId: target.trackId,
        fileAssetId: target.fileId,
      },
      work,
      options?.ownedStage ? { ownedStage: options.ownedStage } : {}
    );
  }
  return withMusicFileWrite(
    db,
    target.fileId,
    (trx) =>
      withLibraryMetadataWrite(trx, target.albumId, (albumTx, domain) => {
        if (domain !== "album") throw notFound();
        return withMusicEditionWrite(albumTx, target.editionId, work);
      }),
    options
  );
}
export async function getMusicTrackFiles(
  db: Db,
  runtime: TrackRuntime,
  input: Scope & {
    actorUserId: string;
    offset?: number;
    limit?: number;
    sort?: "default" | "size-asc" | "size-desc";
  }
) {
  const read = async (trx: Db) => {
    const scope = { albumId: input.albumId, editionId: input.editionId, trackId: input.trackId };
    const current = await catalog(trx, scope);
    const creditEvidence = await readMusicEditionCreditEvidence(trx, scope);
    const reference = musicBrainzTagReference(creditEvidence, scope.trackId);
    const tagging = await readMusicTaggingProfile(trx);
    const offset = input.offset ?? 0,
      limit = input.limit ?? 25;
    const sort = input.sort ?? "default";
    if (!["default", "size-asc", "size-desc"].includes(sort))
      throw new AppError(ErrorCode.VALIDATION_FAILED, applicationMessage("apiMessage.invalid_track_file_sort_a970a9a251"), 400);
    const count = await trx
      .selectFrom("track_file_mappings")
      .select((eb) => eb.fn.countAll<number>().as("total"))
      .where("track_id", "=", input.trackId)
      .executeTakeFirstOrThrow();
    const total = parse(integer, Number(count.total));
    let listing = trx
      .selectFrom("track_file_mappings as mapping")
      .leftJoin("file_assets as asset", "asset.id", "mapping.file_asset_id")
      .select(text(trx, "mapping.file_asset_id", 36).as("id"))
      .where("mapping.track_id", "=", input.trackId);
    if (sort !== "default") {
      const size = knownFileSize(trx, "asset.size_bytes");
      listing = listing
        .orderBy(sql`${size} is null`, "asc")
        .orderBy(size, sort === "size-asc" ? "asc" : "desc");
    }
    const ids = await listing
      .orderBy("mapping.file_asset_id")
      .offset(offset)
      .limit(limit)
      .execute();
    let denied: string | null = null;
    try {
      await authority(trx, runtime, input.actorUserId);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      denied = error.message;
    }
    const files = [];
    for (const item of ids) {
      const id = parse(uuid, item.id);
      const data = await evidence(trx, runtime, { ...scope, fileId: id });
      const reason = denied ?? data.reason;
      files.push({
        id,
        fileName: path.basename(data.file.path.replaceAll("\\", "/")),
        sizeBytes: integer.safeParse(data.file.row.sizeBytes).success
          ? data.file.row.sizeBytes
          : null,
        missing: !!data.file.row.missing,
        revision: data.file.invalid ? null : data.revision,
        inspection: data.file.inspection,
        evidenceStatus: data.file.evidenceStatus,
        musicBrainzTags: await projectMusicBrainzTags(reference, {
          path: data.file.path, root: data.root ?? null, source: data.file.source,
          inspection: data.file.inspection, status: data.file.evidenceStatus,
          ownershipProven: data.reason === null && "claims" in data.ownership && data.ownership.claims.length === 1,
        }, tagging.profile),
        access: { canAnalyze: reason === null, reason },
        titleCopy: await titleCopyLineage(
          trx,
          { ...scope, fileId: id },
          input.actorUserId,
          denied === null && !data.file.invalid && !data.file.row.missing,
          data.revision,
          data.file.evidenceStatus === "recorded"
        ),
      });
    }
    return parse(musicTrackFilesSnapshotSchema, {
      ...scope,
      catalog: current.value,
      files,
      albumFirstReleaseDate: current.albumFirstReleaseDate,
      artistCredits: musicTrackArtistCreditsFromEvidence(creditEvidence, scope.trackId),
      page: { offset, limit, sort, total, hasMore: offset + files.length < total },
    });
  };
  if (db.isTransaction) return read(db);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(read);
}

export async function getMusicRenditionAudioReview(
  db: Db,
  runtime: TrackRuntime,
  rawTarget: unknown,
  actorUserId: string
) {
  const target = musicRenditionOrganizationTargetSchema.parse(rawTarget);
  const scope: FileScope = {
    albumId: target.albumIdentityId,
    editionId: target.editionId,
    trackId: target.trackId,
    fileId: target.fileAssetId,
    representationId: target.representationId,
  };
  const read = async (trx: Db) => {
    const checkActor = async () => {
      if (
        !(await trx
          .selectFrom("users")
          .select("id")
          .where("id", "=", actorUserId)
          .where("role", "=", "admin")
          .where("disabled_at", "is", null)
          .executeTakeFirst())
      )
        throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
    };
    await checkActor();
    const selected = await renditionRoot(trx, scope);
    const data = await evidence(trx, runtime, scope);
    let denied: string | null = null;
    try {
      await authority(trx, runtime, actorUserId);
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
      denied = error.message;
    }
    await checkActor();
    const reason = denied ?? data.reason;
    return musicRenditionAudioReviewSchema.parse({
      version: 1,
      actorUserId,
      target,
      root: { id: selected.registered.id, label: selected.label },
      catalog: data.catalog,
      file: {
        id: scope.fileId,
        fileName: path.basename(data.file.path.replaceAll("\\", "/")),
        sizeBytes: integer.safeParse(data.file.row.sizeBytes).success
          ? data.file.row.sizeBytes
          : null,
        missing: !!data.file.row.missing,
        revision: data.file.invalid ? null : data.revision,
        inspection: data.file.inspection,
        evidenceStatus: data.file.evidenceStatus,
        access: { canAnalyze: reason === null, reason },
        titleCopy: null,
      },
      artistCredits: await readMusicTrackArtistCredits(trx, scope),
    });
  };
  if (db.isTransaction) return read(db);
  const transaction = db.transaction();
  return (
    isPostgresDb(db) ? transaction.setIsolationLevel("repeatable read") : transaction
  ).execute(read);
}

export async function queueMusicRenditionAudioAnalysis(
  db: Db,
  runtime: TrackRuntime,
  rawTarget: unknown,
  actorUserId: string,
  rawChange: unknown,
  correlationId: string
) {
  const target = musicRenditionOrganizationTargetSchema.parse(rawTarget);
  const change = musicRenditionAudioAnalyzeSchema.parse(rawChange);
  if (change.expectedActorUserId !== actorUserId)
    throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.analysis_actor_changed_review_the_61ec0218eb"), 403);
  if (change.editionId !== target.editionId || change.fileAssetId !== target.fileAssetId)
    throw conflict();
  const queued = await queueMusicAudioAnalysis(db, runtime, {
    albumId: target.albumIdentityId,
    editionId: target.editionId,
    representationId: target.representationId,
    trackId: target.trackId,
    fileId: target.fileAssetId,
    actorUserId,
    expectedRevision: change.expectedRevision,
    correlationId,
  });
  return musicRenditionAudioAnalyzeAckSchema.parse({
    version: 1,
    target,
    jobId: queued.jobId,
    disposition: queued.disposition,
  });
}

async function titleCopyLineage(
  db: Db,
  target: Scope & { fileId: string },
  actorId: string,
  admittedActor: boolean,
  currentRevision: string,
  recorded: boolean
) {
  const row = await db
    .selectFrom("staged_derivations")
    .select([
      text(db, "id", 128).as("id"),
      text(db, "source_file_asset_id", 36).as("originalFileId"),
      text(db, "phase", 32).as("phase"),
      text(db, "intent", 64_000).as("intent"),
      text(db, "execution_job_id", 36).as("jobId"),
      text(db, "placement_plan_id", 256).as("placementPlanId"),
      "revision",
      "kind",
      text(db, "retirement_evidence", 64_000).as("retirementEvidence"),
      sql<number>`case when placement_plan is null and placement_receipt is null then 0 else 1 end`.as(
        "hasPlacement"
      ),
      sql<number>`case when derived_file_asset_id is null then 0 else 1 end`.as("hasDerived"),
      sql<number>`case when sealed_evidence is null then 0 else 1 end`.as("sealed"),
    ])
    .where("kind", "in", ["flac_title", "flac_tags", "mp3_tags"])
    .where("resource_ref", "=", `album:${target.albumId}`)
    .where((eb) =>
      eb.or([
        eb("source_file_asset_id", "=", target.fileId),
        eb("derived_file_asset_id", "=", target.fileId),
      ])
    )
    .orderBy(sql`active_source_file_asset_id is null`, "asc")
    .orderBy("updated_at", "desc")
    .orderBy("id")
    .limit(1)
    .executeTakeFirst();
  if (!row) return null;
  let canRecover = false;
  let canRetire = false;
  let retired = false;
  let retainedBytes: number | null = null;
  if (row.phase === "cancelled" && row.retirementEvidence) {
    try {
      const proof = JSON.parse(row.retirementEvidence);
      retired =
        proof.version === 1 &&
        uuid.safeParse(proof.actorUserId).success &&
        date.safeParse(proof.retiredAt).success &&
        typeof proof.original?.sha256 === "string" &&
        /^[a-f0-9]{64}$/.test(proof.original.sha256);
      if (retired)
        retainedBytes =
          proof.artifact === null
            ? 0
            : integer.safeParse(proof.artifact?.identity?.sizeBytes).success
              ? proof.artifact.identity.sizeBytes
              : null;
    } catch {
      /* Malformed history cannot claim a reviewed retirement. */
    }
  }
  if (
    admittedActor &&
    !row.hasDerived &&
    !row.hasPlacement &&
    !row.placementPlanId &&
    row.originalFileId === target.fileId &&
    row.intent &&
    !row.retirementEvidence &&
    ["planned", "copying", "copied", "mutating", "sealed", "needs_review"].includes(row.phase ?? "")
  ) {
    try {
      const request = JSON.parse(row.intent).bindings?.request;
      const scoped =
        request?.albumId === target.albumId &&
        request.editionId === target.editionId &&
        request.trackId === target.trackId &&
        request.fileId === target.fileId &&
        typeof request.token === "string" &&
        /^[a-f0-9]{64}$/.test(request.token) &&
        row.id === `flac-title-${request.token}`;
      const prior = row.jobId
        ? await db
            .selectFrom("jobs")
            .select("status")
            .where("id", "=", row.jobId)
            .executeTakeFirst()
        : null;
      const active = await db
        .selectFrom("jobs")
        .select("id")
        .where("resource_ref", "=", `album:${target.albumId}`)
        .where("type", "in", [
          "music.title-copy",
          "music.title-copy-recover",
          "music.title-copy-retire",
        ])
        .where("status", "in", ["queued", "running"])
        .limit(1)
        .executeTakeFirst();
      canRetire = scoped && (!prior || ["failed", "cancelled"].includes(prior.status)) && !active;
    } catch {
      /* Full review remains required before retirement. */
    }
  }
  if (
    admittedActor &&
    recorded &&
    process.platform === "linux" &&
    !row.hasDerived &&
    row.originalFileId === target.fileId &&
    row.sealed &&
    row.intent &&
    row.placementPlanId &&
    row.jobId &&
    ["placing", "metadata_pending", "needs_review"].includes(row.phase ?? "")
  ) {
    let request: Record<string, unknown> | undefined;
    try {
      request = JSON.parse(row.intent).bindings?.request;
    } catch {
      /* Malformed history cannot authorize recovery. */
    }
    if (
      request?.actorUserId === actorId &&
      request.expectedRevision === currentRevision &&
      row.id === `flac-title-${request.token}` &&
      request.albumId === target.albumId &&
      request.editionId === target.editionId &&
      request.trackId === target.trackId &&
      request.fileId === target.fileId
    ) {
      const prior = await db
        .selectFrom("jobs")
        .select("status")
        .where("id", "=", row.jobId)
        .executeTakeFirst();
      const placed = await db
        .selectFrom("import_plans")
        .select("id")
        .where("id", "=", row.placementPlanId)
        .where("status", "=", "completed")
        .where("completed_at", "is not", null)
        .executeTakeFirst();
      canRecover = (!prior || !["queued", "running"].includes(prior.status)) && !!placed;
    }
  }
  const parsed = musicTrackFilesSnapshotSchema.shape.files.element.shape.titleCopy.safeParse({
    role: row.originalFileId === target.fileId ? "original" : "copy",
    ...(row.kind === "mp3_tags"
      ? { mode: "mp3-tags" }
      : row.kind === "flac_tags"
        ? { mode: "tags" }
        : {}),
    derivationId: row.id,
    originalFileId: row.originalFileId,
    status: row.phase,
    canRecover,
    canRetire,
    revision: row.revision,
    retired,
    retainedBytes,
  });
  return parsed.success ? parsed.data : null;
}
export async function queueMusicAudioAnalysis(
  db: Db,
  runtime: TrackRuntime,
  input: Target & { representationId?: string; expectedRevision: string; correlationId: string }
) {
  return admitted(db, input, async (trx) => {
    await authority(trx, runtime, input.actorUserId, true);
    const scope = {
      albumId: input.albumId,
      editionId: input.editionId,
      trackId: input.trackId,
      fileId: input.fileId,
      ...(input.representationId ? { representationId: input.representationId } : {}),
    };
    const view = await evidence(trx, runtime, scope);
    if (view.reason || view.revision !== input.expectedRevision)
      throw conflict(view.reason ?? undefined);
    const payload = analysisPayloadSchema.parse({
      ...(input.representationId ? { version: 2, kind: "music-rendition" } : { version: 1 }),
      ...scope,
      actorUserId: input.actorUserId,
      expectedRevision: input.expectedRevision,
    });
    const active = await trx
      .selectFrom("jobs")
      .select("id")
      .where("type", "=", "music.audio-analyze")
      .where("resource_ref", "=", `album:${input.albumId}`)
      .where("payload", "=", JSON.stringify(payload))
      .where("status", "in", ["queued", "running"])
      .where("cancel_requested", "=", 0)
      .limit(2)
      .execute();
    if (active.length > 1) throw conflict("Multiple audio analysis requests require review");
    const result = active[0]
      ? { id: parse(uuid, active[0].id), disposition: "reused" as const }
      : await new JobEngine(trx).enqueueWithOutcome("music.audio-analyze", payload, {
          resourceRef: `album:${input.albumId}`,
          correlationId: input.correlationId,
          idempotencyKey: `music-audio:${input.fileId}:${randomUUID()}`,
          maxAttempts: 1,
          timeoutMs: 120_000,
          workload: "interactive",
        });
    await authority(trx, runtime, input.actorUserId, true);
    const job = await trx
      .selectFrom("jobs")
      .select("id")
      .where("id", "=", result.id)
      .where("type", "=", "music.audio-analyze")
      .where("resource_ref", "=", `album:${input.albumId}`)
      .where("payload", "=", JSON.stringify(payload))
      .where("status", "in", ["queued", "running"])
      .where("cancel_requested", "=", 0)
      .executeTakeFirst();
    if (!job)
      throw conflict("The previous analysis request is no longer active; refresh before retrying");
    const final = await evidence(trx, runtime, scope);
    if (final.reason || final.revision !== view.revision) throw conflict();
    return {
      ...scope,
      jobId: result.id,
      status: "queued" as const,
      disposition: result.disposition,
    };
  });
}
async function musicEmbeddedTags(filePath: string, tags: Record<string, string>) {
  const parsed = await probeAudiobookFile(filePath, async () =>
    JSON.stringify({ format: { tags } })
  );
  // Audiobook author falls back to album artist; Music must keep these independent.
  const artistTags = Object.fromEntries(
    Object.entries(tags).filter(([key]) => ["artist", "author"].includes(key.toLowerCase()))
  );
  const artist = await probeAudiobookFile(filePath, async () =>
    JSON.stringify({ format: { tags: artistTags } })
  );
  return {
    title: parsed.tags.title,
    artist: artist.tags.author,
    albumArtist: parsed.tags.albumArtist,
    album: parsed.tags.album,
    date: parsed.tags.date,
    discNumber: parsed.tags.disc,
    trackNumber: parsed.tags.track,
    trackTotal: parsed.tags.trackTotal,
  };
}

export async function executeMusicAudioAnalysis(
  db: Db,
  runtime: TrackRuntime,
  job: JobContext,
  runner?: MusicAudioProbeRunner
) {
  const input = parse(analysisPayloadSchema, job.payload);
  if (!job.assertActive) throw conflict("Audio analysis requires a current durable job");
  const scope = {
    albumId: input.albumId,
    editionId: input.editionId,
    trackId: input.trackId,
    fileId: input.fileId,
    ...(input.version === 2 ? { representationId: input.representationId } : {}),
  };
  const assertJob = async (trx: Db) => {
    job.signal.throwIfAborted();
    await job.assertActive!(trx);
    const exact = await trx
      .selectFrom("jobs")
      .select("id")
      .where("id", "=", job.jobId)
      .where("type", "=", "music.audio-analyze")
      .where("resource_ref", "=", `album:${input.albumId}`)
      .where("correlation_id", "=", job.correlationId)
      .where("payload", "=", JSON.stringify(input))
      .where("status", "=", "running")
      .where("cancel_requested", "=", 0)
      .executeTakeFirst();
    if (!exact) throw conflict("Audio analysis job ownership changed");
  };
  const current = async (trx: Db) => {
    await assertJob(trx);
    await authority(trx, runtime, input.actorUserId, true);
    await assertJob(trx);
    const view = await evidence(trx, runtime, scope);
    if (view.reason || view.revision !== input.expectedRevision || !view.root)
      throw conflict(view.reason ?? undefined);
    return view;
  };
  const initial = await admitted(db, input, current);
  let captured: Awaited<ReturnType<typeof sourceContentSnapshot>>;
  let containment: Awaited<ReturnType<typeof captureTargetContainment>>;
  let inspection: z.infer<typeof musicAudioInspectionSchema>;
  let source: z.infer<typeof sourceSchema>;
  let titleCopyReview: FlacTitleCopyReview | null = null;
  let tagCopyReview: FlacCopyReview | null = null;
  let mp3CopyReview: Mp3TagCopyReview | null = null;
  let retagObserved: z.infer<typeof musicRetagObservedSchema> | null = null;
  let titleCopyReason: string | null = "Title correction supports native FLAC files only";
  try {
    await job.assertActive();
    await containPath(initial.file.path, [initial.root!]);
    containment = await captureTargetContainment(initial.root!.path, initial.file.path);
    captured = await sourceContentSnapshot(initial.file.path, undefined, job.signal);
    if (input.version === 2) {
      const receipt = "sourceReceipt" in initial.ownership ? initial.ownership.sourceReceipt : null;
      if (
        !receipt ||
        captured.sha256 !== receipt.sha256 ||
        captured.identity.deviceId !== receipt.deviceId ||
        captured.identity.inode !== receipt.inode ||
        captured.identity.sizeBytes !== receipt.sizeBytes
      )
        throw conflict("The rendition source no longer matches its import receipt");
    }
    source = parse(sourceSchema, {
      version: 1,
      sha256: captured.sha256,
      sizeBytes: captured.identity.sizeBytes,
      mtime: new Date(Number(BigInt(captured.mtimeNs) / 1_000_000n)).toISOString(),
      mtimeNs: captured.mtimeNs,
      ctimeNs: captured.ctimeNs,
      deviceId: captured.identity.deviceId,
      inode: captured.identity.inode,
      linkCount: captured.identity.linkCount,
    });
    if (
      source.sizeBytes !== initial.file.row.sizeBytes ||
      source.mtime !== initial.file.row.mtime ||
      source.deviceId !== initial.file.row.deviceId ||
      source.inode !== initial.file.row.inode ||
      source.linkCount !== initial.file.row.linkCount
    )
      throw conflict();
    await admitted(db, input, current);
    if (!(await verifyTargetContainment(containment))) throw conflict();
    const response = await probeMusicAudio(initial.file.path, runner, job.signal);
    const parsed = await musicEmbeddedTags(initial.file.path, response.formatTags);
    const stream = await musicEmbeddedTags(initial.file.path, response.streamTags);
    inspection = musicAudioInspectionSchema.parse({
      version: 1,
      observedAt: new Date().toISOString(),
      technical: response.technical,
      tags: {
        // The sole audio stream wins per semantic field; container tags fill absent values.
        title: stream.title ?? parsed.title,
        artist: stream.artist ?? parsed.artist,
        albumArtist: stream.albumArtist ?? parsed.albumArtist,
        album: stream.album ?? parsed.album,
        date: stream.date ?? parsed.date,
        discNumber: stream.discNumber ?? parsed.discNumber,
        trackNumber: stream.trackNumber ?? parsed.trackNumber,
        trackTotal: stream.trackTotal ?? parsed.trackTotal,
      },
    });
    if (
      inspection.technical.codec === "flac" &&
      path.extname(initial.file.path).toLowerCase() === ".flac"
    ) {
      titleCopyReason = "FLAC metadata layout requires review";
      try {
        const flac = await readFlacPreservation(initial.file.path, {
          expected: captured.identity,
          signal: job.signal,
        });
        if (
          flac.sha256 !== captured.sha256 ||
          flac.mtimeNs !== captured.mtimeNs ||
          flac.ctimeNs !== captured.ctimeNs ||
          flac.audio.sampleRate !== inspection.technical.sampleRate ||
          flac.audio.channels !== inspection.technical.channels ||
          flac.audio.bitsPerSample !== inspection.technical.bitsPerSample ||
          !initial.catalog.title
        )
          throw conflict();
        try {
          titleCopyReview = flacTitleCopyReview(flac, initial.catalog.title);
          titleCopyReason = null;
        } catch {
          job.signal.throwIfAborted();
          titleCopyReview = null;
        }
        try {
          const single = (name: string) => {
            const values = [...new Set(flacCommentValues(flac, name))];
            return values.length ? values.join("; ").slice(0, 1000) : null;
          };
          retagObserved = musicRetagObservedSchema.parse({
            version: 1,
            musicBrainzReleaseId: single("MUSICBRAINZ_ALBUMID"),
            musicBrainzRecordingId: single("MUSICBRAINZ_TRACKID"),
          });
        } catch {
          retagObserved = null;
        }
        try {
          // The tagging profile decides the reviewed tag set (TODO 277); the default reproduces
          // the bounded title/album/disc/track correction exactly.
          const plan = await readMusicRetagPlan(
            db,
            scope,
            musicRetagCurrent(inspection.tags, retagObserved),
            "flac"
          );
          if (!plan.writerTags) throw conflict();
          tagCopyReview = flacTagCopyReview(flac, plan.writerTags);
        } catch {
          job.signal.throwIfAborted();
          tagCopyReview = null;
        }
      } catch {
        job.signal.throwIfAborted();
        // Analysis remains useful when this conservative, non-remuxing correction subset holds.
        titleCopyReview = null;
      }
    }
    if (
      inspection.technical.codec === "mp3" &&
      inspection.technical.container === "mp3" &&
      path.extname(initial.file.path).toLowerCase() === ".mp3"
    ) {
      try {
        const mp3 = await readMp3Preservation(initial.file.path, {
          expected: captured.identity,
          signal: job.signal,
        });
        if (
          mp3.sha256 !== captured.sha256 ||
          mp3.mtimeNs !== captured.mtimeNs ||
          mp3.ctimeNs !== captured.ctimeNs ||
          !initial.catalog.title ||
          !initial.catalog.album ||
          !initial.catalog.discNumber ||
          !initial.catalog.trackNumber ||
          mp3.tags.title !== inspection.tags.title ||
          mp3.tags.album !== inspection.tags.album ||
          (mp3.tags.discNumber === null ? null : Number(mp3.tags.discNumber.split("/")[0])) !==
            inspection.tags.discNumber ||
          (mp3.tags.trackNumber === null ? null : Number(mp3.tags.trackNumber.split("/")[0])) !==
            inspection.tags.trackNumber
        )
          throw conflict();
        const plan = await readMusicRetagPlan(
          db,
          scope,
          musicRetagCurrent(inspection.tags, null),
          "mp3"
        );
        const tags = plan.writerTags;
        // The pinned MP3 writer re-sets all four core frames together (planMusicRetag holds otherwise).
        if (
          !tags?.title ||
          !tags.album ||
          tags.discNumber === undefined ||
          tags.trackNumber === undefined ||
          Object.keys(tags).some(key => !["title","album","discNumber","trackNumber","albumArtist"].includes(key)) ||
          tags.albumArtist !== undefined && (mp3.albumArtist.status === "ambiguous" || mp3.albumArtist.value !== inspection.tags.albumArtist)
        )
          throw conflict();
        mp3CopyReview = await mp3TagCopyReview(mp3, {
          title: tags.title,
          album: tags.album,
          discNumber: tags.discNumber,
          trackNumber: tags.trackNumber,
          ...(tags.albumArtist !== undefined ? {albumArtist:tags.albumArtist} : {}),
        });
      } catch {
        job.signal.throwIfAborted();
      }
    }
    if (!(await verifyTargetContainment(containment))) throw conflict();
    const after = await sourceContentSnapshot(initial.file.path, captured.identity, job.signal);
    if (hash(captured) !== hash(after)) throw conflict();
    await job.assertActive();
  } catch {
    throw conflict("Audio analysis could not verify the unchanged source file");
  }
  // Bulk hashing/probing is finished; short containment and object-stat fences remain at commit.
  const verifyPhysical = async () => {
    await containPath(initial.file.path, [initial.root!]);
    if (!(await verifyTargetContainment(containment))) throw conflict();
    const now = await lstat(initial.file.path, { bigint: true });
    if (
      !now.isFile() ||
      String(now.dev) !== captured.identity.deviceId ||
      String(now.ino) !== captured.identity.inode ||
      Number(now.size) !== captured.identity.sizeBytes ||
      Number(now.nlink) !== captured.identity.linkCount ||
      String(now.mtimeNs) !== captured.mtimeNs ||
      String(now.ctimeNs) !== captured.ctimeNs
    )
      throw conflict();
  };
  let event: DomainEvent | undefined;
  const result = await admitted(db, input, async (trx) => {
    const before = await current(trx);
    await verifyPhysical();
    const mediaInfo = JSON.stringify({
      ...before.file.info,
      musicAudioInspection: inspection,
      musicAudioInspectionSource: source,
      musicFlacTitleCopyReview: titleCopyReview,
      musicFlacTitleCopyReason: titleCopyReason,
      musicFlacTitleCopyContainment: titleCopyReview ? containment : null,
      musicFlacTagCopyReview: tagCopyReview,
      musicFlacTagCopyContainment: tagCopyReview ? containment : null,
      musicMp3TagCopyReview: mp3CopyReview,
      musicMp3TagCopyContainment: mp3CopyReview ? containment : null,
      musicRetagObserved: retagObserved,
    });
    if (Buffer.byteLength(mediaInfo) > MAX_JSON)
      throw conflict("Stored file evidence exceeds the inspection limit");
    const updated = await trx
      .updateTable("file_assets")
      .set({ media_info: mediaInfo, updated_at: inspection.observedAt })
      .where("id", "=", input.fileId)
      .where(
        "media_info",
        before.file.row.mediaInfo === null ? "is" : "=",
        before.file.row.mediaInfo
      )
      .where("updated_at", "=", before.file.row.updatedAt!)
      .executeTakeFirst();
    if (Number(updated.numUpdatedRows) !== 1) throw conflict();
    event = await new EventLog(trx).append("music.audio-analyzed", {
      resourceRef: `album:${input.albumId}`,
      correlationId: job.correlationId,
      payload: {
        albumId: input.albumId,
        editionId: input.editionId,
        trackId: input.trackId,
        fileId: input.fileId,
        jobId: job.jobId,
        actorUserId: input.actorUserId,
        ...(input.version === 2 ? { representationId: input.representationId } : {}),
      },
    });
    await authority(trx, runtime, input.actorUserId, true);
    await assertJob(trx);
    const after = await evidence(trx, runtime, scope);
    const expected = {
      ...before.file.row,
      mediaInfo,
      hasMediaInfo: 1,
      updatedAt: inspection.observedAt,
    };
    if (
      after.reason ||
      after.revision !==
        hash({
          scope,
          artistId: before.artistId,
          catalog: before.catalog,
          file: expected,
          root: before.root,
          ownership: before.ownership,
        })
    )
      throw conflict();
    await verifyPhysical();
    return { ...scope, status: "analyzed" as const, observedAt: inspection.observedAt };
  });
  if (event) {
    try {
      await runtime.events.publishCommitted(event);
    } catch {
      /* Durable audit already committed. */
    }
  }
  return result;
}

export {
  sourceSchema as musicAudioInspectionSourceSchema,
  evidence as readMusicTrackFileEvidence,
  admitted as admitMusicTrackFileWrite,
  authority as authorizeMusicTrackFileMutation,
};

/**
 * Reviewed track replacement, step one (master TODO 279). The operator reviewed exactly one file
 * (its revision binds path, size, mtime, device, inode, link count, catalog and ownership); if that
 * is still the current evidence and nothing blocks it, the file goes to the recycle bin through the
 * deletion journal and only this track's links are detached. The track is then wanted, and the
 * ordinary acquisition (Soulseek or desired rendition) fetches its replacement. A missing file is
 * never "replaced" on the database's word: the integrity scan reconciles it first.
 */
export async function replaceMusicTrackFile(
  db: Db,
  runtime: ReplaceRuntime,
  input: Target & { expectedRevision: string; correlationId: string }
) {
  // album track files only: rendition-slot files carry import receipts and are not replaced here
  const scope = {
    albumId: input.albumId,
    editionId: input.editionId,
    trackId: input.trackId,
    fileId: input.fileId,
  };
  const reviewed = await admitted(db, scope, async (trx) => {
    await authority(trx, runtime, input.actorUserId, true, "music.track-replace");
    const view = await evidence(trx, runtime, scope);
    if (view.file.row.missing)
      throw conflict("A missing file is reconciled by the library scan before it can be replaced");
    if (view.reason || view.revision !== input.expectedRevision)
      throw conflict(view.reason ?? undefined);
    return {
      path: view.file.path,
      deviceId: view.file.row.deviceId!,
      inode: view.file.row.inode!,
      sizeBytes: Number(view.file.row.sizeBytes),
      mtime: view.file.row.mtime!,
      linkCount: Number(view.file.row.linkCount),
      title: `${view.catalog.artist} – ${view.catalog.album} – ${view.catalog.title}`,
    };
  });
  const result = await runtime.commands.recycleMusicTrackFile(
    {
      albumId: input.albumId,
      editionId: input.editionId,
      trackId: input.trackId,
      fileId: input.fileId,
      expected: {
        path: reviewed.path,
        deviceId: reviewed.deviceId,
        inode: reviewed.inode,
        sizeBytes: reviewed.sizeBytes,
        mtime: reviewed.mtime,
        linkCount: reviewed.linkCount,
      },
      title: reviewed.title,
      authorize: async (trx) =>
        authority(trx, runtime, input.actorUserId, false, "music.track-replace"),
    },
    input.correlationId
  );
  return { ...scope, ...result };
}
