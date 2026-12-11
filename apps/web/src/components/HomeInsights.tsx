import type { ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { formatDate, formatRecent } from "../lib/format.js";
import {
  comebackRequests,
  hasSuggestions,
  readHomeInsights,
  type HomeInsights,
} from "../lib/library-insights.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { toast } from "./ToastHost.js";
import { Button, QueryErrorState, SectionLabel } from "./ui/index.js";

export const HOME_INSIGHTS_KEY = ["home", "insights"] as const;

/** One read feeds both Start blocks; administrators only (the actions are admin routes). */
export function useHomeInsights(enabled: boolean) {
  return useQuery({
    queryKey: HOME_INSIGHTS_KEY,
    queryFn: async ({ signal }) => readHomeInsights(await api<unknown>("/insights/home", { signal })),
    enabled,
    staleTime: 5 * 60_000,
    retry: false,
  });
}

function Group({ id, heading, children }: { id: string; heading: string; children: ReactNode }) {
  return (
    <section aria-labelledby={id} className="mt-3">
      <h4 id={id} className="text-meta font-medium text-ink-2">
        {heading}
      </h4>
      <ul className="mt-1 divide-y divide-rule">{children}</ul>
    </section>
  );
}

/**
 * FE008 / FE018 / FE044 / FE045 / FE058: suggestions from the library. Every action uses the
 * existing guarded monitor routes, so Observe refuses them centrally (and the buttons say so).
 */
export function HomeSuggestions() {
  const insights = useHomeInsights(true);
  const qc = useQueryClient();
  const observe = useObserveMode();
  const locked = !observe.isSuccess || observe.data.observe;
  const refresh = () => void qc.invalidateQueries({ queryKey: HOME_INSIGHTS_KEY });
  const failed = (error: unknown) =>
    toast({ title: t("insights.actionFailed"), detail: error instanceof Error ? error.message : undefined, tone: "danger" });
  const stop = useMutation({
    mutationFn: (row: { seriesId: string; title: string }) =>
      api(`/series/${row.seriesId}`, { method: "PATCH", body: JSON.stringify({ monitored: false }) }),
    onSuccess: (_data, row) => {
      toast({ title: t("insights.abandoned.stopped", { title: row.title }) });
      refresh();
    },
    onError: failed,
  });
  const follow = useMutation({
    mutationFn: async (row: HomeInsights["comebacks"][number]) => {
      for (const request of comebackRequests(row.seriesId, row))
        await api(request.path, { method: "PATCH", body: JSON.stringify(request.body) });
    },
    onSuccess: (_data, row) => {
      toast({ title: t("insights.comeback.followed", { season: row.season, title: row.title }) });
      refresh();
    },
    onError: failed,
  });
  return (
    <section className="mt-4 rounded-panel border border-rule bg-raised p-3" aria-label={t("insights.suggestions.title")}>
      <div id="home-suggestions">
        <SectionLabel>{t("insights.suggestions.title")}</SectionLabel>
      </div>
      {insights.isPending ? (
        <p className="py-3 text-ui text-ink-3" role="status">{t("insights.loading")}</p>
      ) : insights.isError ? (
        <QueryErrorState error={insights.error} onRetry={() => void insights.refetch()} />
      ) : !hasSuggestions(insights.data) ? (
        <p className="py-3 text-ui text-ink-3">{t("insights.empty")}</p>
      ) : (
        <>
          {insights.data.backlog.movies + insights.data.backlog.episodes > 0 ? (
            <Group id="insights-backlog" heading={t("insights.backlog.title")}>
              <li className="py-2 text-meta text-ink-2">
                {t("insights.backlog.summary", {
                  movies: insights.data.backlog.movies,
                  episodes: insights.data.backlog.episodes,
                })}{" "}
                <Link to="/wanted" className="text-accent hover:underline">
                  {t("insights.backlog.open")}
                </Link>
              </li>
              {insights.data.backlog.items.map((item) => (
                <li key={`${item.href}-${item.title}`} className="flex flex-wrap items-baseline justify-between gap-2 py-1.5 text-meta">
                  <Link to={item.href} className="min-w-0 truncate text-ink hover:underline">
                    {item.title}
                  </Link>
                  <span className="text-ink-3">{t("insights.backlog.since", { date: formatDate(item.missingSince) })}</span>
                </li>
              ))}
              <li className="py-1.5 text-meta text-ink-3">
                {t("insights.backlog.note")}
                {insights.data.backlog.moviesTruncated ? ` ${t("insights.backlog.truncated")}` : ""}
              </li>
            </Group>
          ) : null}
          {insights.data.abandoned.length ? (
            <Group id="insights-abandoned" heading={t("insights.abandoned.title")}>
              {insights.data.abandoned.map((row) => (
                <li key={row.seriesId} className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-meta">
                  <span className="min-w-0">
                    <Link to="/series/$id" params={{ id: row.seriesId }} className="text-ink hover:underline">
                      {row.title}
                    </Link>
                    <span className="block text-ink-3">
                      {t("insights.abandoned.detail", { when: formatRecent(row.lastPlayedAt), count: row.unwatchedSince })}
                    </span>
                  </span>
                  <Button disabled={locked || stop.isPending} onClick={() => stop.mutate(row)}>
                    {t("insights.abandoned.stop")}
                  </Button>
                </li>
              ))}
            </Group>
          ) : null}
          {insights.data.comebacks.length ? (
            <Group id="insights-comebacks" heading={t("insights.comeback.title")}>
              {insights.data.comebacks.map((row) => (
                <li key={row.seriesId} className="flex flex-wrap items-center justify-between gap-2 py-1.5 text-meta">
                  <span className="min-w-0">
                    <Link to="/series/$id" params={{ id: row.seriesId }} className="text-ink hover:underline">
                      {row.title}
                    </Link>
                    <span className="block text-ink-3">
                      {t("insights.comeback.detail", {
                        season: row.season,
                        date: row.firstAir ? formatDate(row.firstAir) : t("insights.comeback.announced"),
                        days: row.gapDays,
                      })}
                    </span>
                  </span>
                  <Button disabled={locked || follow.isPending} onClick={() => follow.mutate(row)}>
                    {t("insights.comeback.follow", { season: row.season })}
                  </Button>
                </li>
              ))}
            </Group>
          ) : null}
          {insights.data.nearlyComplete.length ? (
            <Group id="insights-nearly" heading={t("insights.nearly.title")}>
              {insights.data.nearlyComplete.map((row) => (
                <li key={`${row.kind}-${row.id}`} className="py-1.5 text-meta">
                  <Link to={row.href} className="text-ink hover:underline">
                    {row.title}
                  </Link>{" "}
                  <span className="text-ink-3">
                    {row.kind === "movie-collection" ? t("insights.nearly.collection") : t("insights.nearly.bookSeries")}
                  </span>
                  <span className="block text-ink-3">
                    {t("insights.nearly.detail", {
                      owned: row.owned,
                      total: row.total,
                      missing: row.missing.map((part) => (part.year ? `${part.title} (${part.year})` : part.title)).join(", "),
                    })}
                  </span>
                </li>
              ))}
            </Group>
          ) : null}
          {insights.data.newFromCreators.length ? (
            <Group id="insights-creators" heading={t("insights.creators.title")}>
              {insights.data.newFromCreators.map((row) => (
                <li key={`${row.kind}-${row.href}-${row.title}`} className="flex flex-wrap items-baseline justify-between gap-2 py-1.5 text-meta">
                  <span className="min-w-0">
                    <Link to={row.href} className="text-ink hover:underline">
                      {row.title}
                    </Link>
                    <span className="block text-ink-3">
                      {row.kind === "album"
                        ? t("insights.creators.album", { creator: row.creator })
                        : t("insights.creators.book", { creator: row.creator })}
                    </span>
                  </span>
                  {row.date ? <span className="text-ink-3">{/^\d{4}-\d{2}-\d{2}$/.test(row.date) ? formatDate(row.date) : row.date}</span> : null}
                </li>
              ))}
              <li className="py-1.5 text-meta text-ink-3">{t("insights.creators.note")}</li>
            </Group>
          ) : null}
        </>
      )}
    </section>
  );
}


