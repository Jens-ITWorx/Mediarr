import { Link } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { t } from "../i18n/messages.js";
import { formatDate, formatNumber } from "../lib/format.js";
import { libraryMilestone, markMilestoneSeen, milestoneKey, milestoneSeen, type MilestoneRow } from "../lib/library-milestone.js";
import { UiIcon } from "./UiIcon.js";
import { Button } from "./ui/index.js";

/** VI112: a small, once-only card when the library passes a round number of films or series. */
export function LibraryMilestone({
  movies,
  series,
}: {
  movies: { total?: unknown; movies: MilestoneRow[] } | undefined;
  series: { total?: unknown; series: MilestoneRow[] } | undefined;
}) {
  const [dismissed, setDismissed] = useState<string[]>([]);
  // shown once: the first view marks it seen, it stays for the rest of this visit
  const [shownThisVisit, setShownThisVisit] = useState<string | null>(null);
  const candidates = [
    { domain: "movie" as const, milestone: libraryMilestone(movies?.total, movies?.movies) },
    { domain: "series" as const, milestone: libraryMilestone(series?.total, series?.series) },
  ].filter((entry) => {
    if (!entry.milestone) return false;
    const key = milestoneKey(entry.domain, entry.milestone.count);
    return !dismissed.includes(key) && (key === shownThisVisit || !milestoneSeen(key));
  });
  const first = candidates[0];
  const firstKey = first?.milestone ? milestoneKey(first.domain, first.milestone.count) : null;
  useEffect(() => {
    if (!firstKey || firstKey === shownThisVisit) return;
    markMilestoneSeen(firstKey);
    setShownThisVisit(firstKey);
  }, [firstKey, shownThisVisit]);
  if (!first?.milestone) return null;
  const { domain, milestone } = first;
  const key = milestoneKey(domain, milestone.count);
  const text = t(domain === "movie" ? "milestone.movie" : "milestone.series", { count: formatNumber(milestone.count) });
  return (
    <section aria-label={text} className="mt-3 flex flex-wrap items-center gap-3 rounded-panel border border-rule bg-raised px-3 py-2.5">
      <UiIcon name="celebration" className="text-title text-accent" />
      <p className="min-w-0 flex-1 text-ui text-ink-2">
        <span className="font-medium text-ink">{text}</span>{" "}
        {domain === "movie" ? (
          <Link to="/movie/$id" params={{ id: milestone.id }} className="text-accent hover:underline">
            {milestone.title}
          </Link>
        ) : (
          <Link to="/series/$id" params={{ id: milestone.id }} className="text-accent hover:underline">
            {milestone.title}
          </Link>
        )}
        {" · "}
        {t("milestone.added", { date: formatDate(milestone.addedAt) })}
      </p>
      <Button
        variant="ghost"
        onClick={() => setDismissed((current) => [...current, key])}
      >
        {t("milestone.dismiss")}
      </Button>
    </section>
  );
}
