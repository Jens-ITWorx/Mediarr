import { useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  countByStatus,
  splitMusicUpcoming,
  type MusicUpcomingFilter,
  type MusicUpcomingRelease,
} from "../lib/music-upcoming.js";
import { formatDate, formatNumber } from "../lib/format.js";
import { t } from "../i18n/messages.js";
import { Button, StateChip } from "./ui/index.js";

export interface MusicUpcomingData {
  window: { start: string; end: string };
  releases: MusicUpcomingRelease[];
  yearOnly: number;
}

const STATUS_TONE = { present: "success", wanted: "wanted", ignored: "neutral" } as const;

function ReleaseList({ releases, label }: { releases: MusicUpcomingRelease[]; label: string }) {
  return (
    <section aria-label={label} className="grid gap-1">
      <h2 className="text-ui font-semibold">{label}</h2>
      {releases.length === 0 ? (
        <p className="text-meta text-ink-3">{t("musicUpcoming.none")}</p>
      ) : (
        <ul className="divide-y divide-rule border-y border-rule">
          {releases.map((release) => (
            <li key={release.albumId} className="flex flex-wrap items-center justify-between gap-2 py-2">
              <div className="min-w-0">
                <Link
                  to="/music/artists/$id"
                  params={{ id: release.artistId }}
                  className="font-medium text-ink hover:text-accent"
                >
                  {release.title}
                </Link>
                <p className="text-meta text-ink-3">
                  {release.artistName} · {release.albumType} ·{" "}
                  <time dateTime={release.releaseDate}>
                    {release.releaseDate.length === 10 ? formatDate(release.releaseDate) : release.releaseDate}
                  </time>
                </p>
              </div>
              <StateChip tone={STATUS_TONE[release.status]}>{t(`musicUpcoming.status.${release.status}`)}</StateChip>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/** OM008: releases of followed artists from the last 30 and next 60 days, with Mediarr's status. */
export function MusicUpcoming({ data }: { data: MusicUpcomingData }) {
  const [filter, setFilter] = useState<MusicUpcomingFilter>("all");
  const counts = countByStatus(data.releases);
  const { recent, upcoming } = splitMusicUpcoming(data.releases, filter);
  return (
    <div className="grid gap-4 border-t border-rule pt-3">
      <p className="text-meta text-ink-3">
        {t("musicUpcoming.window", { start: formatDate(data.window.start), end: formatDate(data.window.end) })}
        {data.yearOnly > 0 ? ` ${t("musicUpcoming.yearOnly", { count: data.yearOnly })}` : ""}
      </p>
      <div role="group" aria-label={t("musicUpcoming.filter")} className="flex flex-wrap gap-1">
        {(["all", "present", "wanted", "ignored"] as const).map((value) => (
          <Button
            key={value}
            variant={filter === value ? "primary" : "ghost"}
            aria-pressed={filter === value}
            onClick={() => setFilter(value)}
          >
            {value === "all" ? t("musicUpcoming.all") : t(`musicUpcoming.status.${value}`)}
            <span className={filter === value ? "" : "text-ink-3"}>
              {formatNumber(value === "all" ? data.releases.length : counts[value])}
            </span>
          </Button>
        ))}
      </div>
      <ReleaseList releases={upcoming} label={t("musicUpcoming.upcoming")} />
      <ReleaseList releases={recent} label={t("musicUpcoming.recent")} />
    </div>
  );
}
