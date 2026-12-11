import { AppError, ErrorCode } from "@mediarr/contracts";
import { successMessage } from "@mediarr/contracts/success-messages";
import { CredentialMissingError, MetadataNoMatchError } from "@mediarr/metadata";
import type { Runtime } from "./runtime.js";

/** Read-only, identity-verified catalog. An empty stub silently loses Seerr's season selection. */
export async function freshCompatSeriesLookup(
  runtime: Pick<Runtime, "tmdb" | "metadataGovernor">,
  tvdbId: string
) {
  try {
    const catalog = await runtime.metadataGovernor.schedule("tmdb", "foreground", () =>
      runtime.tmdb.seriesStructureByTvdb(tvdbId)
    );
    if (catalog.seasons.length === 0) throw new Error("Series season catalog is not available");
    return {
      id: 0,
      tvdbId: Number(tvdbId),
      title: catalog.title,
      titleSlug: tvdbId,
      year: catalog.year ?? 0,
      monitored: false,
      seasons: catalog.seasons.map((season) => ({
        seasonNumber: season.seasonNumber,
        monitored: false,
        statistics: {
          episodeFileCount: 0,
          episodeCount: season.episodeCount,
          totalEpisodeCount: season.episodeCount,
          percentOfEpisodes: 0,
        },
      })),
    };
  } catch (error) {
    if (error instanceof CredentialMissingError)
      throw new AppError(
        ErrorCode.INTERNAL,
        successMessage("successMessage.compatSeries.metadataNotConfigured"),
        503,
        { reasonCode: "COMPAT_SERIES_METADATA_NOT_CONFIGURED" }
      );
    if (error instanceof MetadataNoMatchError)
      throw new AppError(
        ErrorCode.NOT_FOUND,
        successMessage("successMessage.compatSeries.catalogNotFound"),
        404,
        { reasonCode: "COMPAT_SERIES_CATALOG_NOT_FOUND" }
      );
    throw new AppError(
      ErrorCode.INTERNAL,
      successMessage("successMessage.compatSeries.metadataUnavailable"),
      503,
      { reasonCode: "COMPAT_SERIES_METADATA_UNAVAILABLE" }
    );
  }
}
