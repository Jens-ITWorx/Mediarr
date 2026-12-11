import { Link } from "@tanstack/react-router";
import { useState } from "react";
import { t } from "../i18n/messages.js";
import {
  featuredNewcomer,
  type NewcomerMovie,
  type NewcomerSeries,
} from "../lib/featured-newcomer.js";
import { formatRelative } from "../lib/format.js";

/**
 * VI018: the newest arrival of the last 48 hours as one wide card with its backdrop, title and
 * Open. Uses the Recently added lists Start already loads; no extra request beyond the image.
 */
export function FeaturedNewcomer({
  movies,
  series,
}: {
  movies: readonly NewcomerMovie[] | undefined;
  series: readonly NewcomerSeries[] | undefined;
}) {
  const item = featuredNewcomer(movies, series);
  const [failed, setFailed] = useState<string | null>(null);
  if (!item) return null;
  const backdrop = failed === item.id ? null : `/api/v1/artwork/backdrop/${encodeURIComponent(item.id)}`;
  const image = backdrop ?? item.posterUrl;
  return (
    <section aria-labelledby="featured-newcomer-title" className="relative mt-4 overflow-hidden rounded-panel border border-rule bg-raised">
      {image && (
        <img
          src={image}
          alt=""
          aria-hidden="true"
          decoding="async"
          onError={() => setFailed(item.id)}
          className={`absolute inset-0 h-full w-full object-cover ${backdrop ? "" : "scale-110 blur-md"}`}
        />
      )}
      <div className="relative flex min-h-40 flex-col justify-end gap-1 bg-gradient-to-t from-canvas via-canvas/80 to-canvas/10 p-4 sm:min-h-48">
        <span className="text-label uppercase tracking-label text-ink-2">
          {t("featuredNewcomer.eyebrow", { when: formatRelative(item.addedAt) })}
        </span>
        <h2 id="featured-newcomer-title" className="text-heading font-semibold text-ink">
          {item.title}
          {item.year ? <span className="font-normal text-ink-2"> ({item.year})</span> : null}
        </h2>
        <span>
          {item.kind === "movie" ? (
            <Link
              to="/movie/$id"
              params={{ id: item.id }}
              className="mt-1 inline-flex min-h-11 items-center rounded-control bg-accent px-4 text-ui font-semibold text-on-accent hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-info md:min-h-9"
            >
              {t("featuredNewcomer.open")}
            </Link>
          ) : (
            <Link
              to="/series/$id"
              params={{ id: item.id }}
              className="mt-1 inline-flex min-h-11 items-center rounded-control bg-accent px-4 text-ui font-semibold text-on-accent hover:bg-accent-hover focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-info md:min-h-9"
            >
              {t("featuredNewcomer.open")}
            </Link>
          )}
        </span>
      </div>
    </section>
  );
}
