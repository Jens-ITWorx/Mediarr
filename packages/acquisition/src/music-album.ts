import type { Db } from "@mediarr/database";
import { getDomain } from "@mediarr/domain";
import {
  createMusicAlbumMatcher,
  MUSIC_INDEXER_CATEGORIES,
  type DecisionTarget,
  type DomainMatcher,
} from "@mediarr/release-engine";
import type { ImportPolicy } from "@mediarr/storage";
import type { SearchIntent } from "@mediarr/indexers";

/**
 * Music albums through the shared indexer/download-client pipeline (Lidarr parity). The resource
 * kind is `album:<album identity>`. The acquisition package owns search, decision and grab; the
 * server composes the music-specific authority it does not own: the wanted state read from the
 * music library and quality policy, and the journaled music import (tag matching, retag, rename,
 * track_file_mappings) that Soulseek transfers already use.
 */
export const MUSIC_ALBUM_RESOURCE_PREFIX = "album:";

export type MusicAlbumWantedStatus =
  /** monitored, released, the edition has tracks without a file */
  | "missing"
  /** every monitored track has a file, but at least one is below the quality policy floor */
  | "cutoff_unmet"
  | "complete"
  | "unmonitored"
  | "unreleased"
  /** no single edition with a bounded track list, or an unreadable quality policy */
  | "unavailable";

export interface MusicAlbumWantedState {
  albumIdentityId: string;
  status: MusicAlbumWantedStatus;
  artist: string;
  title: string;
  releaseYear: number | null;
  totalTracks: number;
  missingTracks: number;
  /** tracks whose file is below the quality policy floor (lossy under a lossless policy) */
  belowCutoffTracks: number;
  minFormatTier: "lossless" | "lossy";
  renditionTarget?: unknown;
  reason: string | null;
}

export interface MusicAlbumImportRequest {
  grabId: string;
  albumIdentityId: string;
  resourceRef: string;
  /** the completed payload (prepared/unpacked output when archives were staged) */
  outputPath: string;
  /** the registered root the payload must stay inside */
  sourceRoot: string;
  /** a seeding torrent keeps its source (hardlink/copy); otherwise the payload is moved */
  preserveSource: boolean;
  importPolicy: ImportPolicy;
  jobId?: string;
  signal?: AbortSignal;
  assertActive?: (transaction?: Db) => Promise<void>;
}

export interface MusicAlbumImportResult {
  status: "imported" | "partial" | "failed" | "needs_review" | "nothing_to_import";
  importedFiles: string[];
  fulfilledTracks: number;
  rejected: { file: string; reason: string }[];
  reason: string | null;
}

export interface MusicAlbumAcquisitionPorts {
  /** Current wanted state from the music library and quality policy; null for an unknown album. */
  wanted(albumIdentityId: string): Promise<MusicAlbumWantedState | null>;
  /** Journaled import of a completed indexer download into the music library. */
  importCompleted(request: MusicAlbumImportRequest): Promise<MusicAlbumImportResult>;
}

export function albumIdOf(resourceRef: string): string | null {
  if (!resourceRef.startsWith(MUSIC_ALBUM_RESOURCE_PREFIX)) return null;
  const id = resourceRef.slice(MUSIC_ALBUM_RESOURCE_PREFIX.length);
  return /^[0-9a-f-]{36}$/i.test(id) ? id : null;
}

/** Newznab audio categories, led by the music domain's declared default category. */
export function musicIndexerCategories(): number[] {
  const declared = Number(getDomain("music").defaultIndexerCategory);
  return [...new Set([...(Number.isFinite(declared) ? [declared] : []), ...MUSIC_INDEXER_CATEGORIES])];
}

/** Search intent, decision target and matcher for a wanted album; null when it is not wanted. */
export async function resolveMusicAlbumTarget(
  ports: MusicAlbumAcquisitionPorts | undefined,
  resourceRef: string
): Promise<{ intent: SearchIntent; target: DecisionTarget; matcher: DomainMatcher } | null> {
  const albumId = albumIdOf(resourceRef);
  if (!ports || !albumId) return null;
  const state = await ports.wanted(albumId);
  if (!state || state.status !== "missing") return null;
  return {
    intent: {
      domain: "music",
      granularity: "item",
      // indexers search "artist album"; the matcher then requires both as whole phrases
      title: `${state.artist} ${state.title}`,
      ...(state.releaseYear != null ? { year: state.releaseYear } : {}),
      categories: musicIndexerCategories(),
    },
    target: {
      resourceRef,
      domain: "music",
      title: state.title,
      ...(state.releaseYear != null ? { year: state.releaseYear } : {}),
    },
    matcher: createMusicAlbumMatcher({
      artist: state.artist,
      album: state.title,
      year: state.releaseYear,
      trackCount: state.totalTracks,
      minFormatTier: state.minFormatTier,
      ...(state.renditionTarget !== undefined ? { renditionTarget: state.renditionTarget } : {}),
    }),
  };
}

/** A refused album acquisition: the reason names the wanted state, nothing was searched. */
export function musicAlbumNotWanted(state: MusicAlbumWantedState | null, configured: boolean) {
  const reason = !configured
    ? "Music album acquisition is not configured"
    : !state
      ? "unknown resource"
      : state.status === "cutoff_unmet"
        ? "Album tracks are below the quality policy; Music never replaces track files automatically, review the upgrade"
        : `Album is not wanted (${state.status}${state.reason ? `: ${state.reason}` : ""})`;
  return {
    attemptId: null,
    snapshotId: null,
    grabbed: false,
    grabId: null,
    winnerTitle: null,
    reason,
  };
}
