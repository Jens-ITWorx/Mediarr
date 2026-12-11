export interface SeriesSeasonOption {
  seasonNumber: number;
  name: string | null;
  episodeCount: number;
}

export interface SeriesSeasonPreview {
  configured: boolean;
  tmdbId?: string;
  seasons: SeriesSeasonOption[];
}

export function isSeasonPreviewCurrent(
  preview: SeriesSeasonPreview | undefined,
  selectedTmdbId: string | undefined
): preview is SeriesSeasonPreview & { configured: true; tmdbId: string } {
  return Boolean(preview?.configured && selectedTmdbId && preview.tmdbId === selectedTmdbId);
}

export function validSeasonPreview(preview: SeriesSeasonPreview): boolean {
  return (
    preview.seasons.every(
      (season) =>
        Number.isSafeInteger(season.seasonNumber) &&
        season.seasonNumber >= 0 &&
        season.seasonNumber <= 999 &&
        Number.isSafeInteger(season.episodeCount) &&
        season.episodeCount >= 0
    ) &&
    new Set(preview.seasons.map((season) => season.seasonNumber)).size === preview.seasons.length
  );
}
