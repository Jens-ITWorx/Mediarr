import path from "node:path";
import type {
  MusicAlbumAcquisitionPorts,
  MusicAlbumImportRequest,
  MusicAlbumImportResult,
  MusicAlbumWantedState,
} from "@mediarr/acquisition";
import { musicAudioFormatClaimTier } from "@mediarr/contracts";
import type { Db } from "@mediarr/database";
import type { EffectCapability } from "@mediarr/effects";
import type { NamingEngine } from "@mediarr/naming";
import {
  captureMusicImportBinding,
  MusicImportBindingError,
  MusicQualityPolicyError,
  readMusicQualityPolicy,
  SoulseekMusicImport,
  type MusicImportBinding,
  type MusicQualityEvidence,
} from "@mediarr/soulseek";
import { containExistingPath, type FfprobeRunner } from "@mediarr/storage";

/**
 * Server composition of music album acquisition (Lidarr parity). The acquisition orchestrator owns
 * search, decision and grab for `album:<id>`; this module supplies what only the music library
 * knows: whether the album is wanted (monitoring, release date, missing tracks, the music quality
 * policy floor) and the journaled music import that places a completed indexer download exactly
 * like a Soulseek transfer (actual-stream probe, track matching, retag, rename, track mappings).
 */

/** A release date or year in the future means the album is not out yet. Unknown dates are out. */
export function musicAlbumReleased(
  firstReleaseDate: string | null,
  releaseYear: number | null,
  now: Date = new Date()
): boolean {
  const today = now.toISOString().slice(0, 10);
  const date = firstReleaseDate?.trim();
  if (date && /^\d{4}(-\d{2}(-\d{2})?)?$/.test(date)) return date <= today.slice(0, date.length);
  if (releaseYear !== null && Number.isSafeInteger(releaseYear)) return releaseYear <= now.getUTCFullYear();
  return true;
}

const unavailable = (
  base: Omit<MusicAlbumWantedState, "status" | "reason">,
  reason: string
): MusicAlbumWantedState => ({ ...base, status: "unavailable", reason });

export async function readMusicAlbumWantedState(
  db: Db,
  albumIdentityId: string,
  now: Date = new Date()
): Promise<MusicAlbumWantedState | null> {
  const album = await db
    .selectFrom("album_groups")
    .innerJoin("artists", "artists.identity_id", "album_groups.artist_identity_id")
    .select([
      "album_groups.title",
      "album_groups.release_year",
      "album_groups.first_release_date",
      "album_groups.monitored",
      "artists.name as artist",
      "artists.monitored as artistMonitored",
    ])
    .where("album_groups.identity_id", "=", albumIdentityId)
    .executeTakeFirst();
  if (!album) return null;
  const base: Omit<MusicAlbumWantedState, "status" | "reason"> = {
    albumIdentityId,
    artist: album.artist,
    title: album.title,
    releaseYear: album.release_year,
    totalTracks: 0,
    missingTracks: 0,
    belowCutoffTracks: 0,
    minFormatTier: "lossless",
  };
  if (album.monitored !== 1 || album.artistMonitored !== 1)
    return {
      ...base,
      status: "unmonitored",
      reason: album.artistMonitored !== 1 ? "the artist is not monitored" : "the album is not monitored",
    };
  if (!musicAlbumReleased(album.first_release_date, album.release_year, now))
    return { ...base, status: "unreleased", reason: `releases ${album.first_release_date ?? album.release_year}` };
  let binding: MusicImportBinding;
  let quality: MusicQualityEvidence;
  try {
    binding = await captureMusicImportBinding(db, albumIdentityId);
    quality = await readMusicQualityPolicy(db, binding);
  } catch (error) {
    if (error instanceof MusicImportBindingError || error instanceof MusicQualityPolicyError)
      return unavailable(base, error.message);
    throw error;
  }
  const tracks = await db
    .selectFrom("tracks")
    .leftJoin("track_file_mappings", "track_file_mappings.track_id", "tracks.id")
    .leftJoin("file_assets", (join) =>
      join
        .onRef("file_assets.id", "=", "track_file_mappings.file_asset_id")
        .on("file_assets.missing_since", "is", null)
    )
    .select(["tracks.id", "tracks.monitored", "file_assets.path"])
    .where("tracks.album_edition_id", "=", binding.editionId)
    .execute();
  const byTrack = new Map<string, { monitored: boolean; paths: string[] }>();
  for (const row of tracks) {
    const entry = byTrack.get(row.id) ?? { monitored: row.monitored === 1, paths: [] };
    if (row.path) entry.paths.push(row.path);
    byTrack.set(row.id, entry);
  }
  const monitored = [...byTrack.values()].filter((track) => track.monitored);
  const minFormatTier = quality.policy.minFormatTier;
  const state: Omit<MusicAlbumWantedState, "status" | "reason"> = {
    ...base,
    totalTracks: binding.tracks.length,
    missingTracks: monitored.filter((track) => track.paths.length === 0).length,
    // advisory: the file's format claim, the same buckets the album quality badge uses
    belowCutoffTracks:
      minFormatTier === "lossless"
        ? monitored.filter(
            (track) =>
              track.paths.length > 0 &&
              track.paths.every((file) => musicAudioFormatClaimTier(path.extname(file).slice(1)) === "lossy")
          ).length
        : 0,
    minFormatTier,
    ...(quality.policy.renditionTarget !== undefined ? { renditionTarget: quality.policy.renditionTarget } : {}),
  };
  if (monitored.length === 0) return { ...state, status: "unmonitored", reason: "no track of the album is monitored" };
  if (state.missingTracks > 0) return { ...state, status: "missing", reason: null };
  if (state.belowCutoffTracks > 0)
    return { ...state, status: "cutoff_unmet", reason: `${state.belowCutoffTracks} tracks are lossy` };
  return { ...state, status: "complete", reason: null };
}

export interface MusicAlbumAcquisitionOptions {
  musicLibraryRoot: string;
  authorizeWrite: () => Promise<EffectCapability | null>;
  authorizeMutate: (transaction?: Db) => Promise<EffectCapability | null>;
  verifyTarget?: (targetPath: string) => Promise<boolean>;
  verifyImportResources?: (resourceRefs: string[]) => Promise<boolean>;
  ffprobeRunner?: FfprobeRunner;
  namingEngine?: NamingEngine;
  now?: () => Date;
}

const failed = (reason: string): MusicAlbumImportResult => ({
  status: "failed",
  importedFiles: [],
  fulfilledTracks: 0,
  rejected: [],
  reason,
});

export function createMusicAlbumAcquisitionPorts(
  db: Db,
  options: MusicAlbumAcquisitionOptions
): MusicAlbumAcquisitionPorts {
  const now = options.now ?? (() => new Date());
  return {
    wanted: (albumIdentityId) => readMusicAlbumWantedState(db, albumIdentityId, now()),
    importCompleted: async (request: MusicAlbumImportRequest): Promise<MusicAlbumImportResult> => {
      const contained = await containExistingPath(request.sourceRoot, request.outputPath);
      if (!contained) return failed("completed download is outside its registered download root");
      let binding: MusicImportBinding;
      let quality: MusicQualityEvidence;
      try {
        binding = await captureMusicImportBinding(db, request.albumIdentityId);
        quality = await readMusicQualityPolicy(db, binding);
      } catch (error) {
        if (error instanceof MusicImportBindingError || error instanceof MusicQualityPolicyError)
          return { ...failed(error.message), status: "needs_review" };
        throw error;
      }
      const assertActive = request.assertActive;
      const importer = new SoulseekMusicImport(db, {
        importPolicy: request.importPolicy,
        musicLibraryRoot: options.musicLibraryRoot,
        // the payload stays inside the registered download root it completed in
        pathMapper: { toContainedRelative: (candidate) => containExistingPath(request.sourceRoot, candidate) },
        authorizeWrite: options.authorizeWrite,
        authorizeMutate: options.authorizeMutate,
        ...(assertActive
          ? { assertActive: () => assertActive(), assertTransactionActive: (trx: Db) => assertActive(trx) }
          : {}),
        ...(request.jobId ? { executionOwnerId: `job:${request.jobId}` } : {}),
        ...(request.signal ? { signal: request.signal } : {}),
        ...(options.verifyTarget ? { verifyTarget: options.verifyTarget } : {}),
        ...(options.verifyImportResources ? { verifyImportResources: options.verifyImportResources } : {}),
        ...(options.ffprobeRunner ? { ffprobeRunner: options.ffprobeRunner } : {}),
        ...(options.namingEngine ? { namingEngine: options.namingEngine } : {}),
      });
      const result = await importer.importAlbumTransfer({
        resourceRef: request.resourceRef,
        albumIdentityId: request.albumIdentityId,
        completedPath: contained,
        policy: {
          requireLossless: quality.policy.minFormatTier === "lossless",
          // a seeding torrent keeps its payload; otherwise the download is released into the library
          preserveSource: request.preserveSource,
        },
        binding,
        // one journal per grab: an interrupted import resumes its own receipts, never duplicates
        transferId: `grab:${request.grabId}`,
        qualityPolicy: quality,
      });
      const importedFiles = result.fulfilled.map((track) => track.file);
      const reason = result.reason ?? result.rejected[0]?.reason ?? null;
      if (result.status === "needs_review")
        return { status: "needs_review", importedFiles, fulfilledTracks: importedFiles.length, rejected: result.rejected, reason };
      if (importedFiles.length === 0)
        return {
          ...failed(reason ?? "no file of the download matched a missing track of the album"),
          rejected: result.rejected,
        };
      const after = await readMusicAlbumWantedState(db, request.albumIdentityId, now());
      return {
        status: after?.status === "missing" ? "partial" : "imported",
        importedFiles,
        fulfilledTracks: importedFiles.length,
        rejected: result.rejected,
        reason: after?.status === "missing" ? `${after.missingTracks} tracks are still missing` : null,
      };
    },
  };
}
