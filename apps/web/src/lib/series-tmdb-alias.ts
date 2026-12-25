export interface SeriesTmdbAliasReceipt {
  seriesId: string;
  currentTmdbId: string;
  proposedTmdbId: string;
  tvdbId: string;
  localTitle: string;
  localYear: number | null;
  providerTitle: string;
  providerYear: number | null;
  seasonDifferences: { season: number; local: number; provider: number; localBeyondProviderCount: number }[];
  fileLinkCount: number;
  linkedOutsideProviderCount: number;
  /** Episodes without a file that only the current entry has; applying stops searching for them. */
  strayEpisodeCount: number;
  queuedJobCount: number;
  canApply: boolean;
  blockedReason: string | null;
  evidenceRevision: string;
}

const id = (value: unknown): value is string => typeof value === "string" && /^[1-9]\d{0,15}$/.test(value);
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const year = (value: unknown): value is number | null => value === null || (Number.isSafeInteger(value) && (value as number) > 1800 && (value as number) < 3000);
const text = (value: unknown): value is string => typeof value === "string" && value.length <= 500;

/** Strict reader for the TMDB alias correction receipt; anything unexpected is refused. */
export function readSeriesTmdbAliasReceipt(value: unknown, seriesId: string): SeriesTmdbAliasReceipt | null {
  if (!value || typeof value !== "object") return null;
  const r = value as Record<string, unknown>;
  if (r.seriesId !== seriesId || !id(r.currentTmdbId) || !id(r.proposedTmdbId) || !id(r.tvdbId) ||
    r.currentTmdbId === r.proposedTmdbId || !text(r.localTitle) || !year(r.localYear) || !text(r.providerTitle) ||
    !year(r.providerYear) || !count(r.fileLinkCount) || !count(r.linkedOutsideProviderCount) ||
    !count(r.strayEpisodeCount) || !count(r.queuedJobCount) || typeof r.canApply !== "boolean" ||
    !(r.blockedReason === null || text(r.blockedReason)) || r.canApply !== (r.linkedOutsideProviderCount === 0) ||
    typeof r.evidenceRevision !== "string" || !/^[a-f0-9]{64}$/.test(r.evidenceRevision) ||
    !Array.isArray(r.seasonDifferences) || r.seasonDifferences.length > 500)
    return null;
  const seasons = r.seasonDifferences.map((row: unknown) => {
    const s = row as Record<string, unknown> | null;
    return s && count(s.season) && count(s.local) && count(s.provider) && count(s.localBeyondProviderCount)
      ? { season: s.season, local: s.local, provider: s.provider, localBeyondProviderCount: s.localBeyondProviderCount }
      : null;
  });
  if (seasons.some((row) => row === null)) return null;
  return { ...(r as unknown as SeriesTmdbAliasReceipt), seasonDifferences: seasons as SeriesTmdbAliasReceipt["seasonDifferences"] };
}
