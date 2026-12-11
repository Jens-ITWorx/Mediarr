import type { MusicTrackMappingsSnapshot } from "@mediarr/contracts";

export type { MusicTrackMappingsSnapshot };
export type MusicTrackMappingEdition = MusicTrackMappingsSnapshot["editions"][number];
export type MusicTrackMappingTrack = MusicTrackMappingEdition["tracks"][number];

export interface MusicTrackMappingsSummary {
  trackCount: number;
  mappedTrackCount: number;
  unmappedTrackCount: number;
  mappedFileCount: number;
  fullyMapped: boolean;
}

const UUID_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Validate the whole read before presenting any selection as current library truth. */
export function isMusicTrackMappingsSnapshot(
  value: unknown,
  expectedAlbumId: string,
  expectedArtistId: string
): value is MusicTrackMappingsSnapshot {
  if (
    !UUID_PATTERN.test(expectedAlbumId) ||
    !UUID_PATTERN.test(expectedArtistId) ||
    !value ||
    typeof value !== "object"
  ) {
    return false;
  }

  const snapshot = value as Partial<MusicTrackMappingsSnapshot>;
  if (
    snapshot.albumId !== expectedAlbumId ||
    snapshot.artistId !== expectedArtistId ||
    typeof snapshot.title !== "string" ||
    !Array.isArray(snapshot.editions)
  ) {
    return false;
  }

  const editionIds = new Set<string>();
  const trackIds = new Set<string>();
  for (const candidate of snapshot.editions) {
    if (!candidate || typeof candidate !== "object") return false;
    const edition = candidate as Partial<MusicTrackMappingEdition>;
    if (
      !isNonEmptyString(edition.id) ||
      editionIds.has(edition.id) ||
      !(edition.name === null || typeof edition.name === "string") ||
      typeof edition.isDefault !== "boolean" ||
      !isNonNegativeSafeInteger(edition.discCount) ||
      !Array.isArray(edition.tracks)
    ) {
      return false;
    }
    editionIds.add(edition.id);

    for (const candidateTrack of edition.tracks) {
      if (!candidateTrack || typeof candidateTrack !== "object") return false;
      const track = candidateTrack as Partial<MusicTrackMappingTrack>;
      if (
        !isNonEmptyString(track.id) ||
        trackIds.has(track.id) ||
        !isPositiveSafeInteger(track.discNumber) ||
        !isPositiveSafeInteger(track.trackNumber) ||
        typeof track.title !== "string" ||
        typeof track.monitored !== "boolean" ||
        !isNonNegativeSafeInteger(track.mappedFileCount)
      ) {
        return false;
      }
      trackIds.add(track.id);
    }
  }
  return true;
}

/** A missing or ambiguous default never falls back to the first returned edition. */
export function getInitialMusicTrackEditionId(snapshot: MusicTrackMappingsSnapshot): string | null {
  const defaults = snapshot.editions.filter((edition) => edition.isDefault);
  return defaults.length === 1 ? defaults[0]!.id : null;
}

export function findMusicTrackEdition(
  snapshot: MusicTrackMappingsSnapshot,
  editionId: string | null
): MusicTrackMappingEdition | null {
  if (editionId === null) return null;
  return snapshot.editions.find((edition) => edition.id === editionId) ?? null;
}

export function sortMusicTracks(
  tracks: readonly MusicTrackMappingTrack[]
): MusicTrackMappingTrack[] {
  return [...tracks].sort(
    (left, right) =>
      left.discNumber - right.discNumber ||
      left.trackNumber - right.trackNumber ||
      left.title.localeCompare(right.title) ||
      left.id.localeCompare(right.id)
  );
}

export function summarizeMusicTrackMappings(
  tracks: readonly MusicTrackMappingTrack[]
): MusicTrackMappingsSummary {
  const mappedTrackCount = tracks.filter((track) => track.mappedFileCount > 0).length;
  const unmappedTrackCount = tracks.length - mappedTrackCount;
  const mappedFileCount = tracks.reduce((total, track) => total + track.mappedFileCount, 0);
  return {
    trackCount: tracks.length,
    mappedTrackCount,
    unmappedTrackCount,
    mappedFileCount,
    fullyMapped: tracks.length > 0 && unmappedTrackCount === 0,
  };
}
