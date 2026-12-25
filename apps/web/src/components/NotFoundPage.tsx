import { Link } from "@tanstack/react-router";
import { openPaletteWith } from "./CommandPalette.js";
import { notFoundSearchTerm } from "../lib/palette-query.js";
import { t } from "../i18n/messages.js";
import { BrandMark } from "./BrandMark.js";
import { UiIcon } from "./UiIcon.js";
import { Button } from "./ui/index.js";

/** The pages most people go to; a lost visitor usually wants one of these. */
const DESTINATIONS = [
  { to: "/", icon: "home", key: "nav.home" },
  { to: "/movies", icon: "movie", key: "nav.movies" },
  { to: "/series", icon: "tv", key: "nav.series" },
  { to: "/downloads", icon: "download", key: "nav.downloads" },
  { to: "/calendar", icon: "calendar_month", key: "nav.calendar" },
] as const;

/**
 * VI090: an unknown address gets a designed page instead of an empty frame — what happened, the
 * search that can find the title, and the five places people go most.
 */
export function NotFoundPage() {
  return (
    <div className="mx-auto grid max-w-2xl justify-items-center gap-4 px-4 py-16 text-center">
      <BrandMark className="h-14 w-14 opacity-60" />
      <h1 className="text-heading font-light">{t("notFound.title")}</h1>
      <p className="max-w-lg text-ui text-ink-2">{t("notFound.body")}</p>
      <Button
        variant="primary"
        // SN063: the search opens with the words the lost address still carries
        onClick={() => openPaletteWith(notFoundSearchTerm(window.location.pathname))}
      >
        <UiIcon name="search" />
        {t("notFound.search")}
      </Button>
      <nav aria-label={t("notFound.places")} className="mt-2 w-full">
        <ul className="grid gap-2 sm:grid-cols-5">
          {DESTINATIONS.map((place) => (
            <li key={place.to}>
              <Link
                to={place.to}
                className="flex min-h-11 flex-col items-center justify-center gap-1 rounded-panel border border-rule bg-raised px-2 py-3 text-ui text-ink-2 hover:border-accent hover:text-ink focus-visible:outline-2 focus-visible:outline-accent"
              >
                <UiIcon name={place.icon} className="text-title text-ink-3" />
                {t(place.key)}
              </Link>
            </li>
          ))}
        </ul>
      </nav>
    </div>
  );
}
