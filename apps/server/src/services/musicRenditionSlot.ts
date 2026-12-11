import { applicationMessage } from "@mediarr/contracts/api-messages";
import { createHash } from "node:crypto";
import path from "node:path";
import {
  AppError,
  AudioRenditionTargetSchema,
  ErrorCode,
  evaluateMusicRenditionQuality,
  musicAudioInspectionSchema,
  musicRenditionSlotReviewSchema,
  musicRenditionSlotReplaceSchema,
  musicRenditionUpgradeCutoffSchema,
  type AudioRenditionTarget,
  type MusicAlbumUpgradeEvidence,
  type MusicRenditionSlotReview,
  type MusicRenditionSlotTrack,
  type MusicRenditionTechnicalEvidence,
  type MusicRenditionUpgradeCutoff,
} from "@mediarr/contracts";
import { sql, type Db } from "@mediarr/database";
import { RepresentationProfileRepository } from "@mediarr/domain";
import {
  hasOtherMusicRenditionReferences,
  isWithin,
  lstatSourceIdentity,
  mediaIntegritySourceSnapshot,
  type MediaIntegritySourceSnapshot,
} from "@mediarr/storage";
import type { MediaDeleteResult, MusicRenditionReviewedFile } from "./commands.js";
import type { Runtime } from "./runtime.js";

/**
 * Ledger #279 — per-slot track file management and automatic better-quality detection for Music
 * rendition (representation) slots.
 *
 * Review: every track of the slot's edition with its registered file, the current audio-analysis
 * evidence, the quality verdict against the slot goal (`audioTarget` + optional `upgradeCutoff`) and
 * a removal revision that binds the mapping, the recorded file row and the LIVE bytes (device, inode,
 * size, mtime, link count, quick content hash). A file that cannot be removed safely right now
 * (missing, unrecorded identity, drift, outside the slot root, shared, hardlinked, busy) gets no
 * revision and says why.
 *
 * Replacement / upgrade: the operator confirms exact revisions; each is recomputed live and must
 * match, an upgrade additionally requires the track to still be upgrade-wanted. The files then go
 * through `recycleMusicRenditionFiles` (release grant + journaled recycle bin + exact mapping
 * removal). The tracks become unmapped, i.e. wanted for the slot, and the desired-rendition
 * acquisition imports the better file through the normal import path. Nothing is overwritten in
 * place and nothing here touches the filesystem except read-only stat/snapshot evidence.
 */
type SlotRuntime = Pick<Runtime, "authorizeDatabaseMutation" | "commands">;
const OPERATION = "music.rendition-replace";
const MAX_TRACKS = 10_000;
const conflict = (message: ConstructorParameters<typeof AppError>[1]) => new AppError(ErrorCode.CONFLICT, message, 409);
const sha = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const safeText = (value: unknown): value is string =>
  typeof value === "string" && !!value.trim() && !/[\u0000-\u001f\u007f-\u009f]/.test(value);

export interface SlotContext {
  albumId: string;
  editionId: string;
  representationId: string;
  slotKey: string;
  slotLabel: string | null;
  rootPath: string | null;
  audioTarget: AudioRenditionTarget | null;
  upgradeCutoff: MusicRenditionUpgradeCutoff | null;
  /** a stored cutoff that does not parse: evaluated as unknown, never as "no cutoff" */
  invalidCutoff: boolean;
}

interface FileFacts {
  id: string;
  path: string;
  sizeBytes: number | null;
  mtime: string | null;
  deviceId: string | null;
  inode: string | null;
  linkCount: number | null;
  missing: boolean;
  mediaInfo: string | null;
  postProcessingUntil: string | null;
}

interface TrackFacts {
  trackId: string;
  disc: number;
  number: number;
  title: string | null;
  file: FileFacts | null;
  /** the mapping points at no file asset row */
  dangling: boolean;
}

export async function readMusicRenditionSlotContext(
  db: Db,
  albumId: string,
  representationId: string
): Promise<SlotContext> {
  const row = await db
    .selectFrom("music_representations as r")
    .innerJoin("album_editions as e", "e.id", "r.edition_id")
    .leftJoin("root_folders as root", "root.id", "r.root_folder_id")
    .select([
      "r.edition_id",
      "r.slot_key",
      "r.profile_id",
      "r.audio_target",
      "root.path as rootPath",
      "root.domain as rootDomain",
    ])
    .where("r.id", "=", representationId)
    .where("e.album_group_identity_id", "=", albumId)
    .executeTakeFirst();
  if (!row) throw new AppError(ErrorCode.NOT_FOUND, applicationMessage("apiMessage.music_representation_not_found_d72e7a2818"), 404);
  let audioTarget: AudioRenditionTarget | null = null;
  try {
    const parsed = AudioRenditionTargetSchema.safeParse(JSON.parse(row.audio_target));
    if (parsed.success) audioTarget = parsed.data;
  } catch {
    audioTarget = null;
  }
  const profile = await new RepresentationProfileRepository(db).get(row.profile_id);
  const slot =
    profile?.domain === "music" ? profile.slots.find((s) => s.key === row.slot_key) : undefined;
  const cutoff =
    slot?.upgradeCutoff === undefined
      ? null
      : musicRenditionUpgradeCutoffSchema.safeParse(slot.upgradeCutoff);
  return {
    albumId,
    editionId: row.edition_id,
    representationId,
    slotKey: row.slot_key,
    slotLabel: slot?.label ?? null,
    rootPath: row.rootDomain === "music" && safeText(row.rootPath) ? row.rootPath : null,
    audioTarget,
    upgradeCutoff: cutoff === null ? null : cutoff.success ? cutoff.data : null,
    invalidCutoff: cutoff !== null && !cutoff.success,
  };
}

async function readTracks(db: Db, slot: SlotContext): Promise<TrackFacts[]> {
  const tracks = await db
    .selectFrom("tracks")
    .select(["id", "disc_number", "track_number", "title"])
    .where("album_edition_id", "=", slot.editionId)
    .orderBy("disc_number")
    .orderBy("track_number")
    .orderBy("id")
    .limit(MAX_TRACKS + 1)
    .execute();
  if (tracks.length > MAX_TRACKS) throw conflict(applicationMessage("apiMessage.this_edition_is_too_large_950b0a5161"));
  const mappings = await db
    .selectFrom("music_representation_files as m")
    .leftJoin("file_assets as f", "f.id", "m.file_asset_id")
    .select([
      "m.track_id",
      "m.edition_id",
      "m.file_asset_id",
      "f.id as assetId",
      "f.path",
      "f.size_bytes",
      "f.mtime",
      "f.device_id",
      "f.inode",
      "f.link_count",
      "f.missing_since",
      "f.media_info",
      "f.post_processing_until",
    ])
    .where("m.representation_id", "=", slot.representationId)
    .limit(MAX_TRACKS + 1)
    .execute();
  const known = new Set(tracks.map((track) => track.id));
  if (
    mappings.length > MAX_TRACKS ||
    mappings.some((row) => row.edition_id !== slot.editionId || !known.has(row.track_id))
  )
    throw conflict(applicationMessage("apiMessage.music_representation_inventory_requires_review_3379355393"));
  const byTrack = new Map(mappings.map((row) => [row.track_id, row]));
  return tracks.map((track) => {
    const mapping = byTrack.get(track.id);
    const asset = mapping && mapping.assetId !== null && safeText(mapping.path) ? mapping : null;
    return {
      trackId: track.id,
      disc: track.disc_number,
      number: track.track_number,
      title: safeText(track.title) ? track.title : null,
      dangling: !!mapping && !asset,
      file: asset
        ? {
            id: asset.file_asset_id,
            path: asset.path!,
            sizeBytes:
              asset.size_bytes === null || asset.size_bytes === undefined
                ? null
                : Number(asset.size_bytes),
            mtime: asset.mtime === null || asset.mtime === undefined ? null : String(asset.mtime),
            deviceId: asset.device_id ?? null,
            inode: asset.inode ?? null,
            linkCount:
              asset.link_count === null || asset.link_count === undefined
                ? null
                : Number(asset.link_count),
            missing: asset.missing_since !== null,
            mediaInfo: asset.media_info ?? null,
            postProcessingUntil: asset.post_processing_until ?? null,
          }
        : null,
    };
  });
}

/** Current recorded analysis only: a stale, invalid or absent inspection is null. */
export function currentTechnicalEvidence(file: FileFacts): MusicRenditionTechnicalEvidence | null {
  // cheap pre-check before parsing: only a recorded analysis can yield a verdict
  if (
    !file.mediaInfo ||
    file.mediaInfo.length > 1024 * 1024 ||
    !file.mediaInfo.includes('"musicAudioInspection"')
  )
    return null;
  let info: unknown;
  try {
    info = JSON.parse(file.mediaInfo);
  } catch {
    return null;
  }
  if (!info || typeof info !== "object" || Array.isArray(info)) return null;
  const record = info as Record<string, unknown>;
  const inspection = musicAudioInspectionSchema.safeParse(record.musicAudioInspection);
  if (!inspection.success) return null;
  const source = record.musicAudioInspectionSource as Record<string, unknown> | undefined;
  if (
    !source ||
    source.sizeBytes !== file.sizeBytes ||
    source.mtime !== file.mtime ||
    source.deviceId !== file.deviceId ||
    source.inode !== file.inode ||
    source.linkCount !== file.linkCount
  )
    return null;
  const technical = inspection.data.technical;
  return {
    codec: technical.codec,
    bitrate: technical.bitrate,
    sampleRate: technical.sampleRate,
    bitsPerSample: technical.bitsPerSample,
  };
}

interface Reviewable {
  revision: string;
  reviewed: MusicRenditionReviewedFile;
}

/** Why this file cannot be removed right now, or the live evidence its revision binds. */
async function reviewable(
  db: Db,
  slot: SlotContext,
  track: TrackFacts,
  file: FileFacts
): Promise<{ blocked: string } | Reviewable> {
  if (file.missing) return { blocked: "The file is recorded missing; rescan the library first." };
  if (
    !file.deviceId ||
    !file.inode ||
    file.sizeBytes === null ||
    !/^\d{1,64}$/.test(file.deviceId) ||
    !/^\d{1,64}$/.test(file.inode)
  )
    return { blocked: "The file's identity is not recorded; rescan the library first." };
  if (!slot.rootPath || !isWithin(path.resolve(slot.rootPath), path.resolve(file.path)))
    return { blocked: "The file is outside this slot's root folder; review it in the Workbench." };
  if (
    file.postProcessingUntil !== null &&
    (!Number.isFinite(Date.parse(file.postProcessingUntil)) ||
      Date.parse(file.postProcessingUntil) > Date.now())
  )
    return { blocked: "An external post-processor is active." };
  const busy =
    (await db
      .selectFrom("rename_operations")
      .select("file_asset_id")
      .where("active_file_asset_id", "=", file.id)
      .executeTakeFirst()) ??
    (await db
      .selectFrom("staged_derivations")
      .select("id")
      .where("active_source_file_asset_id", "=", file.id)
      .executeTakeFirst());
  if (busy) return { blocked: "A rename or tagged-copy operation is active for this file." };
  if (
    await hasOtherMusicRenditionReferences(db, {
      representationId: slot.representationId,
      trackId: track.trackId,
      fileAssetId: file.id,
    })
  )
    return { blocked: "Another track, slot or library item also uses this file." };
  const live = await lstatSourceIdentity(file.path).catch(() => null);
  const snapshot: MediaIntegritySourceSnapshot | null =
    live?.type === "file" ? await mediaIntegritySourceSnapshot(file.path).catch(() => null) : null;
  if (!snapshot) return { blocked: "The file is missing on disk or not a regular file; rescan." };
  if (
    snapshot.deviceId !== file.deviceId ||
    snapshot.inode !== file.inode ||
    snapshot.sizeBytes !== file.sizeBytes ||
    snapshot.mtime !== file.mtime
  )
    return { blocked: "The file on disk differs from the recorded file; rescan the library." };
  if (snapshot.linkCount !== 1)
    return { blocked: "The file is hardlinked; its bytes are shared and are kept." };
  const reviewed: MusicRenditionReviewedFile = {
    trackId: track.trackId,
    fileId: file.id,
    expected: {
      path: file.path,
      deviceId: snapshot.deviceId,
      inode: snapshot.inode,
      sizeBytes: snapshot.sizeBytes,
      mtime: snapshot.mtime,
      linkCount: snapshot.linkCount,
    },
    expectedContent: snapshot,
  };
  return {
    revision: sha({
      version: 1,
      albumId: slot.albumId,
      editionId: slot.editionId,
      representationId: slot.representationId,
      trackId: track.trackId,
      fileId: file.id,
      recorded: {
        path: file.path,
        sizeBytes: file.sizeBytes,
        mtime: file.mtime,
        deviceId: file.deviceId,
        inode: file.inode,
        linkCount: file.linkCount,
        mediaInfo: file.mediaInfo === null ? null : sha(file.mediaInfo),
      },
      live: snapshot,
    }),
    reviewed,
  };
}

async function admin(db: Db, actorUserId: string) {
  const user = await db
    .selectFrom("users")
    .select("id")
    .where("id", "=", actorUserId)
    .where("role", "=", "admin")
    .where("disabled_at", "is", null)
    .executeTakeFirst();
  if (!user) throw new AppError(ErrorCode.FORBIDDEN, applicationMessage("apiMessage.administrator_access_is_required_2066937118"), 403);
}

const denied = "Rendition file replacement is disabled in the current runtime mode";

async function accessReason(db: Db, runtime: SlotRuntime, slot: SlotContext) {
  const observe = await db
    .selectFrom("app_settings")
    .select("value")
    .where("key", "=", "runtime.denyAllSideEffects")
    .executeTakeFirst();
  if (observe && observe.value !== "0") return "Rendition file replacement is disabled in Observe";
  if (!(await runtime.authorizeDatabaseMutation(db, OPERATION))) return denied;
  return runtime.commands.musicRenditionRemovalBlocker(slot.albumId, slot.editionId, db);
}

interface EvaluatedTrack {
  view: MusicRenditionSlotTrack;
  reviewable: Reviewable | null;
}

async function evaluate(db: Db, slot: SlotContext, withRevisions: boolean) {
  const tracks = await readTracks(db, slot);
  const evaluated: EvaluatedTrack[] = [];
  for (const track of tracks) {
    const base = { trackId: track.trackId, disc: track.disc, number: track.number, title: track.title };
    if (!track.file) {
      evaluated.push({
        view: {
          ...base,
          state: track.dangling ? "needs_review" : "unmapped",
          file: null,
          quality: null,
        },
        reviewable: null,
      });
      continue;
    }
    const file = track.file;
    const technical = currentTechnicalEvidence(file);
    const quality = file.missing
      ? null
      : evaluateMusicRenditionQuality(
          slot.audioTarget,
          slot.invalidCutoff ? { invalid: true } : slot.upgradeCutoff,
          technical
        );
    const removal = withRevisions ? await reviewable(db, slot, track, file) : null;
    const candidate = path.posix.basename(file.path.replace(/\\/g, "/"));
    evaluated.push({
      view: {
        ...base,
        state: file.missing ? "recorded_missing" : "registered",
        file: {
          id: file.id,
          fileName: safeText(candidate) && candidate.length <= 1024 ? candidate : null,
          sizeBytes:
            file.sizeBytes !== null && Number.isSafeInteger(file.sizeBytes) && file.sizeBytes >= 0
              ? file.sizeBytes
              : null,
          revision: removal && "revision" in removal ? removal.revision : null,
          blocked: removal && "blocked" in removal ? removal.blocked : null,
          technical,
        },
        quality,
      },
      reviewable: removal && "revision" in removal ? removal : null,
    });
  }
  return evaluated;
}

function summarize(slot: SlotContext, evaluated: EvaluatedTrack[]) {
  const count = (status: string) =>
    evaluated.filter((entry) => entry.view.quality?.status === status).length;
  const registered = evaluated.filter((entry) => entry.view.state === "registered").length;
  const summary = {
    tracks: evaluated.length,
    registered,
    unmapped: evaluated.filter((entry) => entry.view.state === "unmapped").length,
    meets: count("meets"),
    upgradeWanted: count("upgrade_wanted"),
    offTarget: count("off_target"),
    unknown: count("unknown"),
  };
  const slotStatus =
    registered === 0
      ? ("empty" as const)
      : summary.upgradeWanted > 0
        ? ("upgrade_wanted" as const)
        : summary.unknown > 0 || !slot.audioTarget
          ? ("unknown" as const)
          : ("meets" as const);
  return { summary, slotStatus };
}

/** The album page's per-slot track file review with quality verdicts and removal revisions. */
export async function reviewMusicRenditionSlot(
  db: Db,
  runtime: SlotRuntime,
  input: { albumId: string; representationId: string; actorUserId: string }
): Promise<MusicRenditionSlotReview> {
  await admin(db, input.actorUserId);
  const slot = await readMusicRenditionSlotContext(db, input.albumId, input.representationId);
  const evaluated = await evaluate(db, slot, true);
  const reason = await accessReason(db, runtime, slot);
  const { summary, slotStatus } = summarize(slot, evaluated);
  return musicRenditionSlotReviewSchema.parse({
    version: 1,
    albumId: slot.albumId,
    editionId: slot.editionId,
    representationId: slot.representationId,
    slotKey: slot.slotKey,
    slotLabel: slot.slotLabel,
    audioTarget: slot.audioTarget,
    upgradeCutoff: slot.upgradeCutoff,
    summary,
    slotStatus,
    access: { canManage: reason === null, reason },
    tracks: evaluated.map((entry) => entry.view),
  });
}

/**
 * Quality-only evaluation without touching the disk (Wanted cutoff listing). Returns one reason
 * per slot whose registered tracks are below its goal.
 */
export async function musicRenditionUpgradeEvidence(
  db: Db,
  albumIds: readonly string[]
): Promise<Map<string, MusicAlbumUpgradeEvidence[]>> {
  const reasons = new Map<string, MusicAlbumUpgradeEvidence[]>();
  if (!albumIds.length) return reasons;
  const slots = await db
    .selectFrom("music_representations as r")
    .innerJoin("album_editions as e", "e.id", "r.edition_id")
    .select(["r.id", "e.album_group_identity_id as albumId"])
    .where("e.album_group_identity_id", "in", [...albumIds])
    .where(({ exists, selectFrom }) =>
      exists(
        selectFrom("music_representation_files as m")
          .select(sql<number>`1`.as("present"))
          .whereRef("m.representation_id", "=", "r.id")
      )
    )
    .orderBy("r.id")
    .execute();
  for (const row of slots) {
    try {
      const slot = await readMusicRenditionSlotContext(db, row.albumId, row.id);
      const { summary } = summarize(slot, await evaluate(db, slot, false));
      if (summary.upgradeWanted > 0) {
        const list = reasons.get(row.albumId) ?? [];
        list.push({
          representationId: row.id,
          slotLabel: slot.slotLabel ?? slot.slotKey,
          belowGoalTracks: summary.upgradeWanted,
        });
        reasons.set(row.albumId, list);
      }
    } catch (error) {
      if (!(error instanceof AppError)) throw error;
    }
  }
  return reasons;
}

/** Preserve Wanted's existing reason strings and omission of unknown/unanalysed slots. */
export async function musicRenditionUpgradeReasons(
  db: Db,
  albumIds: readonly string[]
): Promise<Map<string, string[]>> {
  const evidence = await musicRenditionUpgradeEvidence(db, albumIds);
  return new Map(
    [...evidence].map(([albumId, upgrades]) => [
      albumId,
      upgrades.map(
        (upgrade) =>
          `${upgrade.slotLabel}: ${upgrade.belowGoalTracks} track(s) below the slot's quality goal`
      ),
    ])
  );
}

/** Reviewed per-slot replacement or upgrade of exact rendition track files. */
export async function replaceMusicRenditionSlotFiles(
  db: Db,
  runtime: SlotRuntime,
  input: {
    albumId: string;
    representationId: string;
    actorUserId: string;
    body: unknown;
    correlationId: string;
  }
): Promise<MediaDeleteResult> {
  const request = musicRenditionSlotReplaceSchema.parse(input.body);
  await admin(db, input.actorUserId);
  const authorize = async (connection: Db) => {
    await admin(connection, input.actorUserId);
    if (!(await runtime.authorizeDatabaseMutation(connection, OPERATION)))
      throw new AppError(ErrorCode.EFFECT_DENIED, denied, 503);
  };
  await authorize(db);
  const slot = await readMusicRenditionSlotContext(db, input.albumId, input.representationId);
  const reason = await accessReason(db, runtime, slot);
  if (reason)
    throw reason === denied || reason.includes("Observe")
      ? new AppError(ErrorCode.EFFECT_DENIED, reason, 503)
      : conflict(reason);
  const evaluated = await evaluate(db, slot, true);
  const byTrack = new Map(evaluated.map((entry) => [entry.view.trackId, entry]));
  if (new Set(request.files.map((file) => file.trackId)).size !== request.files.length)
    throw conflict(applicationMessage("apiMessage.each_track_can_be_reviewed_45c891d152"));
  const reviewed: MusicRenditionReviewedFile[] = [];
  for (const requested of request.files) {
    const entry = byTrack.get(requested.trackId);
    if (
      !entry?.reviewable ||
      entry.view.file?.id !== requested.fileId ||
      entry.reviewable.revision !== requested.expectedRevision
    )
      throw conflict(applicationMessage("apiMessage.a_rendition_file_changed_since_64c17e515d"));
    if (request.purpose === "upgrade" && entry.view.quality?.status !== "upgrade_wanted")
      throw conflict(applicationMessage("apiMessage.a_reviewed_track_no_longer_c4cb37573e"));
    reviewed.push(entry.reviewable.reviewed);
  }
  return runtime.commands.recycleMusicRenditionFiles(
    {
      albumId: slot.albumId,
      editionId: slot.editionId,
      representationId: slot.representationId,
      purpose: request.purpose,
      files: reviewed,
      title: `${slot.slotLabel ?? slot.slotKey}`,
      createdBy: input.actorUserId,
      authorize,
    },
    input.correlationId
  );
}
