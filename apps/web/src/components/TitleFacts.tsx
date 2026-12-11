import { Link } from "@tanstack/react-router";
import { t } from "../i18n/messages.js";

export interface TitleFactsData {
  genres: string[];
  runtimeMinutes: number | null;
  tagline: string | null;
  /** VI034: the original-language title when it differs (optional on older servers) */
  originalTitle?: string | null;
  /** ST066: the import lists this title came from (administrators only; absent otherwise) */
  lists?: { id: string; name: string }[];
}

/** Genres and runtime first, as a viewer reads a title; nothing is shown that enrichment lacks. */
export function TitleFacts({
  facts,
  perEpisode = false,
  genreLibrary,
}: {
  facts?: TitleFactsData | undefined;
  perEpisode?: boolean;
  /** VI032: genres link to this library with the genre as its active filter */
  genreLibrary?: "/movies" | "/series" | undefined;
}) {
  if (!facts) return null;
  const minutes = facts.runtimeMinutes;
  const length =
    minutes === null
      ? null
      : minutes >= 60
        ? t("detail.runtime.hours", { hours: Math.floor(minutes / 60), minutes: minutes % 60 })
        : t("detail.runtime.minutes", { minutes });
  // FS104: a series' runtime is the length of one episode
  const runtime = length && perEpisode ? t("detail.runtime.perEpisode", { runtime: length }) : length;
  const parts = [runtime, facts.genres.join(", ")].filter((part): part is string => Boolean(part));
  const original = typeof facts.originalTitle === "string" && facts.originalTitle.trim() ? facts.originalTitle.trim() : null;
  const lists = Array.isArray(facts.lists) ? facts.lists : [];
  if (parts.length === 0 && !facts.tagline && !original && lists.length === 0) return null;
  return (
    <span className="flex basis-full flex-col gap-0.5">
      {/* VI034: the original title, small and in italics, right under the title */}
      {original && (
        <span className="text-ui italic text-ink-3">
          <span className="sr-only">{t("vi034.originalTitle")} </span>
          {original}
        </span>
      )}
      {parts.length > 0 &&
        (genreLibrary && facts.genres.length > 0 ? (
          <span className="text-ui text-ink-2">
            {runtime ? `${runtime} · ` : ""}
            {facts.genres.map((genre, index) => (
              <span key={genre}>
                {index > 0 ? ", " : ""}
                <Link
                  to={genreLibrary}
                  search={{ genre }}
                  aria-label={t("vi032.genreLink", { genre })}
                  className="underline decoration-ink-3 underline-offset-2 hover:text-ink"
                >
                  {genre}
                </Link>
              </span>
            ))}
          </span>
        ) : (
          <span className="text-ui text-ink-2">{parts.join(" · ")}</span>
        ))}
      {facts.tagline && <span className="text-ui italic text-ink-3">{facts.tagline}</span>}
      {/* ST066: why this title is in the library — the lists that added it */}
      {lists.length > 0 && (
        <span className="flex flex-wrap items-center gap-1.5 text-meta text-ink-2">
          {lists.map((list) => (
            <Link
              key={list.id}
              to="/import-lists"
              hash={`list-${list.id}`}
              aria-label={t("st066.fromListLink", { name: list.name })}
              className="rounded-full border border-rule px-2 py-0.5 hover:border-accent hover:text-ink"
            >
              {t("st066.fromList", { name: list.name })}
            </Link>
          ))}
        </span>
      )}
    </span>
  );
}
