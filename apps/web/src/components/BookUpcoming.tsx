import type { ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { LIST_STALE_TIME_MS } from "../lib/library-list.js";
import { t } from "../i18n/messages.js";
import { MediaLibraryStack } from "./MediaLibraryStack.js";
import { StateChip } from "./ui/index.js";

interface UpcomingWork {
  workId: string;
  title: string;
  authorId: string;
  authorName: string;
  year: number;
  seriesName: string | null;
  seriesPosition: number | null;
  monitored: boolean;
  wantedFormats: string[];
  autoSearch: boolean;
}
interface UpcomingData {
  fromYear: number;
  works: UpcomingWork[];
}

/** OM031: the "Upcoming" tab of Books — announced works of followed authors (year only). */
export function BookUpcoming({ actions, tabs }: { actions: ReactNode; tabs: ReactNode }) {
  const upcoming = useQuery({
    queryKey: ["books", "upcoming"],
    queryFn: ({ signal }) => api<UpcomingData>("/books/upcoming", { signal }),
    staleTime: LIST_STALE_TIME_MS,
  });
  return (
    <MediaLibraryStack
      {...{ title: t("booksLibraryPage.books") }}
      subtitle={t("bookUpcoming.subtitle")}
      storageKey="mediarr.books.upcoming.density"
      query={upcoming}
      count={upcoming.data?.works.length}
      isEmpty={(data) => data.works.length === 0}
      emptyText={t("bookUpcoming.empty")}
      actions={actions}
      toolbar={tabs}
      renderGrid={(data) => (
        <div className="grid gap-2 border-t border-rule pt-3">
          <p className="text-meta text-ink-3">{t("bookUpcoming.basis", { year: data.fromYear })}</p>
          <ul className="divide-y divide-rule border-y border-rule">
            {data.works.map((work) => (
              <li key={work.workId} className="flex flex-wrap items-center justify-between gap-2 py-2">
                <div className="min-w-0">
                  <Link to="/books/$id" params={{ id: work.workId }} className="font-medium text-ink hover:text-accent">
                    {work.title}
                  </Link>
                  <p className="text-meta text-ink-3">
                    {work.authorName} · {work.year}
                    {work.seriesName
                      ? ` · ${work.seriesName}${work.seriesPosition != null ? ` #${work.seriesPosition}` : ""}`
                      : ""}
                  </p>
                </div>
                {work.autoSearch ? (
                  <StateChip tone="wanted">
                    {t("bookUpcoming.autoSearch", { formats: work.wantedFormats.map((format) => format.toUpperCase()).join(", ") })}
                  </StateChip>
                ) : (
                  <StateChip tone="neutral">
                    {work.monitored ? t("bookUpcoming.noWantedFormat") : t("bookUpcoming.notFollowed")}
                  </StateChip>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}
    />
  );
}
