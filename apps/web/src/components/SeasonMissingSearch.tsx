import { PagedWantedSearch } from "./PagedWantedSearch.js";

/** Only missing, monitored, aired episodes without an active transfer. Never request a season pack. */
export function SeasonMissingSearch({
  seriesId,
  seasonNumber,
  episodes,
  disabled,
  source,
}: {
  seriesId: string;
  seasonNumber: number;
  episodes: readonly { identityId: string; episodeNumber: number }[];
  disabled: boolean;
  source: unknown;
}) {
  return <PagedWantedSearch
    queryKey={["series", seriesId]}
    source={source}
    disabled={disabled}
    season={seasonNumber}
    targets={episodes.map(episode => ({
      resourceRef: `episode:${episode.identityId}`,
      title: `S${String(seasonNumber).padStart(2, "0")}E${String(episode.episodeNumber).padStart(2, "0")}`,
    }))}
  />;
}
