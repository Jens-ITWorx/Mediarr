import { t } from "../i18n/messages.js";
import { episodeRanges, packContents, type PackCoverage, type PackParsedClaims } from "../lib/pack-contents.js";

/**
 * FS075 — under a season pack in interactive search: which episodes its title claims, and which of
 * those the library already has. Coverage is loaded once per search target, only when a pack shows.
 */
export function PackContentsLine({
  parsed,
  coverage,
  loading,
  failed,
}: {
  parsed: PackParsedClaims;
  coverage: PackCoverage | undefined;
  loading: boolean;
  failed: boolean;
}) {
  if (failed)
    return <p className="border-t border-rule bg-raised px-4 py-2 text-meta text-ink-3">{t("fs075.unavailable")}</p>;
  if (loading || !coverage)
    return <p className="border-t border-rule bg-raised px-4 py-2 text-meta text-ink-3" role="status">{t("fs075.loading")}</p>;
  const contents = packContents(parsed, coverage);
  if (!contents) return null;
  return (
    <section
      aria-label={t("fs075.region")}
      className="border-t border-rule bg-raised px-4 py-2 text-meta text-ink-2"
    >
      <p className="font-medium">
        {t("fs075.summary", { have: contents.totalHave, known: contents.totalKnown })}
      </p>
      <ul className="mt-1 grid gap-0.5">
        {contents.seasons.map((season) => (
          <li key={season.seasonNumber} className="min-w-0 break-words">
            <span className="font-medium">{t("fs075.season", { season: season.seasonNumber })}</span>{" "}
            {!season.seasonKnown
              ? t("fs075.seasonUnknown")
              : season.basis === "full-season"
                ? t("fs075.fullSeason", { count: season.episodes.length })
                : t("fs075.listed", { episodes: episodeRanges(season.episodes.map((episode) => episode.episodeNumber)) })}
            {season.seasonKnown && season.episodes.length > 0 ? (
              <>
                {" · "}
                {season.missing.length > 0
                  ? t("fs075.missing", { episodes: episodeRanges(season.missing) })
                  : t("fs075.nothingMissing")}
                {season.episodes.some((episode) => !episode.known)
                  ? ` · ${t("fs075.notInLibrary", { episodes: episodeRanges(season.episodes.filter((episode) => !episode.known).map((episode) => episode.episodeNumber)) })}`
                  : ""}
              </>
            ) : null}
          </li>
        ))}
      </ul>
      {contents.seasons.some((season) => season.basis === "full-season") ? (
        <p className="mt-1 text-ink-3">{t("fs075.basisNote")}</p>
      ) : null}
    </section>
  );
}
