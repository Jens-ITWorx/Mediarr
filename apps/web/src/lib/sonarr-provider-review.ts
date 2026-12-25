/** Files one Sonarr provider review may cover; the server enforces the same bound. */
export const SONARR_PROVIDER_REVIEW_LIMIT = 500;

/** `accept` and `detach` are the administrator's own decision, for files no provider can prove. */
export type SonarrProviderDisposition = "link" | "retain" | "rebind" | "release" | "accept" | "detach";

export interface SonarrProviderReview {
  path: string;
  disposition: SonarrProviderDisposition;
}

export interface SonarrProviderReviewed extends SonarrProviderReview {
  episodeIds: string[];
  previousEpisodeId?: string;
  previousEpisodeIds?: string[];
}

export function parseSonarrProviderReview(
  linkPaths: string,
  retainPaths: string,
  rebindPaths = "",
): { selections: SonarrProviderReview[] } | { error: "empty" | "duplicate" | "limit" } {
  const entries = (paths: string, disposition: SonarrProviderDisposition) =>
    paths.split(/\r?\n/).filter((path) => path.trim() !== "").map((path) => ({ path, disposition }));
  const selections = [
    ...entries(linkPaths, "link"),
    ...entries(retainPaths, "retain"),
    ...entries(rebindPaths, "rebind"),
  ];
  if (!selections.length) return { error: "empty" };
  if (selections.length > SONARR_PROVIDER_REVIEW_LIMIT) return { error: "limit" };
  if (new Set(selections.map(({ path }) => path)).size !== selections.length) return { error: "duplicate" };
  return { selections };
}
