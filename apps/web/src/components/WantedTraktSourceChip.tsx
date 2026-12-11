import { Link } from "@tanstack/react-router";
import { wantedTraktSource } from "../lib/trakt-watchlist.js";
import { t } from "../i18n/messages.js";
import { StateChip } from "./ui/index.js";
export function WantedTraktSourceChip({ sources, admin }: { sources: unknown; admin: boolean }) {
  const source = wantedTraktSource(sources);
  if (!source) return null;
  return (
    <span className="mt-1 block">
      <StateChip tone="neutral">
        {admin ? (
          <Link
            to="/import-lists"
            hash={`list-${source.sourceId}`}
            aria-label={t("traktWatchlist.manageSource")}
            className="inline-flex min-h-11 items-center text-accent hover:underline focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent md:min-h-0"
          >
            {t("traktWatchlist.source")}
          </Link>
        ) : (
          t("traktWatchlist.source")
        )}
      </StateChip>
    </span>
  );
}
