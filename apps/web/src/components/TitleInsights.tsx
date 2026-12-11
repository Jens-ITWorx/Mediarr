import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { formatDate, formatRecent } from "../lib/format.js";
import { readTitleInsights, trialNeeded, type TitleInsights as TitleInsightsData, type TrialState } from "../lib/library-insights.js";
import { formatDelay, readSeriesAirToImport } from "../lib/acquisition-insights.js";
import { toast } from "./ToastHost.js";
import { useSession } from "../auth.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { Button, QueryErrorState, SectionLabel, StateChip, TextInput, Toggle } from "./ui/index.js";

/** Administrators only: the reads are admin routes, and watch history is for the owner's eyes. */
export function AdminTitleInsights({ kind, id }: { kind: "movie" | "series"; id: string }) {
  const session = useSession();
  const admin = session.data?.user.role === "admin";
  const mode = useObserveMode({ enabled: admin });
  if (!admin) return null;
  return (
    <div className="mt-8">
      <TitleInsights kind={kind} id={id} mutationsDisabled={!mode.isSuccess || mode.data.observe} />
    </div>
  );
}

/**
 * FE007 / FE050 on a title's detail page: the "try season 1" trial (series) and what the media
 * servers reported watched. Shown to administrators; every change uses the guarded trial route.
 * "More like this" discovery belongs to the media server or Seerr (confirmed owner boundary).
 */
export function TitleInsights({
  kind,
  id,
  mutationsDisabled,
}: {
  kind: "movie" | "series";
  id: string;
  mutationsDisabled: boolean;
}) {
  const insights = useQuery({
    queryKey: ["title-insights", kind, id],
    queryFn: async ({ signal }) => readTitleInsights(await api<unknown>(`/insights/title/${kind}/${id}`, { signal })),
    staleTime: 60_000,
    retry: false,
  });
  return (
    <section aria-label={t("insights.title.region")} className="space-y-4">
      {insights.isPending ? (
        <p className="text-ui text-ink-3" role="status">{t("insights.loading")}</p>
      ) : insights.isError ? (
        <QueryErrorState error={insights.error} onRetry={() => void insights.refetch()} />
      ) : (
        <>
          {kind === "series" && insights.data.trial ? (
            <TrialFollow seriesId={id} trial={insights.data.trial} disabled={mutationsDisabled} />
          ) : null}
          <WatchHistory history={insights.data.watchHistory} />
          {kind === "series" ? <AirToImport raw={(insights.data as { airToImport?: unknown }).airToImport} /> : null}
        </>
      )}
    </section>
  );
}

function TrialFollow({ seriesId, trial, disabled }: { seriesId: string; trial: TrialState; disabled: boolean }) {
  const qc = useQueryClient();
  const [threshold, setThreshold] = useState(String(trial.threshold));
  const [narrow, setNarrow] = useState(true);
  const save = useMutation({
    mutationFn: (enabled: boolean) =>
      api<TrialState>(`/series/${seriesId}/trial-follow`, {
        method: "PUT",
        body: JSON.stringify(
          enabled
            ? { enabled, threshold: Math.min(50, Math.max(1, Number(threshold) || trial.threshold)), narrowToFirstSeason: narrow }
            : { enabled }
        ),
      }),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["title-insights", "series", seriesId] });
      void qc.invalidateQueries({ queryKey: ["series", seriesId] });
    },
    onError: (error) =>
      toast({ title: t("insights.actionFailed"), detail: error instanceof Error ? error.message : undefined, tone: "danger" }),
  });
  const progress = trial.progress;
  return (
    <section aria-labelledby="trial-follow-heading" className="rounded-panel border border-rule bg-raised p-3">
      <h3 id="trial-follow-heading" className="text-ui font-medium">
        {t("insights.trial.title")}
      </h3>
      <p className="mt-1 text-meta text-ink-3">{t("insights.trial.help", { threshold: trial.threshold })}</p>
      {trial.state === "followed" && trial.followedAt ? (
        <p className="mt-2 text-meta">
          <StateChip tone="success">{t("insights.trial.followed", { when: formatDate(trial.followedAt) })}</StateChip>
        </p>
      ) : null}
      {trial.enabled ? (
        <div className="mt-2 space-y-1 text-meta text-ink-2">
          <p>
            {progress.season === null
              ? t("insights.trial.noSeason")
              : t("insights.trial.progress", { watched: progress.watched, needed: trialNeeded(trial), season: progress.season })}
          </p>
          {progress.watched === 0 ? <p className="text-ink-3">{t("insights.trial.noEvidence")}</p> : null}
          {trial.lastError ? <p className="text-danger">{t("insights.trial.error", { message: trial.lastError })}</p> : null}
          <Button disabled={disabled || save.isPending} onClick={() => save.mutate(false)}>
            {t("insights.trial.stop")}
          </Button>
        </div>
      ) : (
        <div className="mt-2 flex flex-wrap items-end gap-3">
          <label className="text-meta text-ink-2">
            {t("insights.trial.threshold")}
            <TextInput
              type="number"
              min={1}
              max={50}
              className="mt-1 w-20"
              value={threshold}
              disabled={disabled}
              onChange={(event) => setThreshold(event.target.value)}
            />
          </label>
          <Toggle id={`trial-narrow-${seriesId}`} label={t("insights.trial.narrow")} checked={narrow} disabled={disabled} onChange={setNarrow} />
          <Button variant="primary" disabled={disabled || save.isPending} onClick={() => save.mutate(true)}>
            {t("insights.trial.save")}
          </Button>
        </div>
      )}
    </section>
  );
}

/** FE054: how long new episodes of this series took from airing to import, overall and per indexer. */
function AirToImport({ raw }: { raw: unknown }) {
  const data = readSeriesAirToImport(raw);
  if (!data) return null;
  return (
    <section aria-labelledby="air-to-import-heading">
      <div id="air-to-import-heading">
        <SectionLabel>{t("acquisitionInsights.seriesTitle")}</SectionLabel>
      </div>
      {data.samples === 0 ? (
        <p className="text-meta text-ink-3">{t("acquisitionInsights.seriesEmpty", { days: data.freshWindowDays })}</p>
      ) : (
        <>
          <p className="text-ui">
            {t("acquisitionInsights.seriesMedian", { median: formatDelay(data.medianHours), samples: data.samples })}
          </p>
          {data.perIndexer.length > 0 ? (
            <ul className="mt-1 divide-y divide-rule">
              {data.perIndexer.map((row) => (
                <li key={row.indexerId} className="flex flex-wrap justify-between gap-2 py-1 text-meta">
                  <span>{row.name}</span>
                  <span className="tabular-nums text-ink-2">
                    {t("acquisitionInsights.seriesMedian", { median: formatDelay(row.medianHours), samples: row.samples })}
                  </span>
                </li>
              ))}
            </ul>
          ) : null}
          <p className="mt-1 text-meta text-ink-3">{t("acquisitionInsights.caveat", { days: data.freshWindowDays })}</p>
        </>
      )}
    </section>
  );
}

function WatchHistory({ history }: { history: TitleInsightsData["watchHistory"] }) {
  return (
    <section aria-label={t("insights.history.title")}>
      <div id="watch-history-heading">
        <SectionLabel
          trailing={
            history.total
              ? history.lastPlayedAt
                ? t("insights.history.summary", { count: history.playedCount, when: formatRecent(history.lastPlayedAt) })
                : t("insights.history.never", { count: history.playedCount })
              : undefined
          }
        >
          {t("insights.history.title")}
        </SectionLabel>
      </div>
      {history.total === 0 ? (
        <p className="text-meta text-ink-3">{t("insights.history.empty")}</p>
      ) : (
        <ul className="divide-y divide-rule">
          {history.entries.map((entry, index) => (
            <li key={`${entry.server}-${entry.label}-${index}`} className="flex flex-wrap items-baseline justify-between gap-2 py-1.5 text-meta">
              <span className="min-w-0">
                <span className="text-ink">{entry.label || t("insights.history.movie")}</span>{" "}
                <span className="text-ink-3">· {entry.server}</span>
              </span>
              <span className="flex flex-wrap items-center gap-2 text-ink-3">
                {entry.played ? (
                  <StateChip tone={entry.current ? "success" : "neutral"}>{t("insights.history.played")}</StateChip>
                ) : (
                  <span>{t("insights.history.notPlayed")}</span>
                )}
                {entry.lastPlayedAt ? <span>{formatRecent(entry.lastPlayedAt)}</span> : null}
                {!entry.current ? <span>{t("insights.history.stale")}</span> : null}
                <span>{t("insights.history.reported", { when: formatRecent(entry.observedAt) })}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
      {history.total > history.entries.length ? (
        <p className="mt-1 text-meta text-ink-3">{t("insights.history.more", { shown: history.entries.length, total: history.total })}</p>
      ) : null}
      <p className="mt-1 text-meta text-ink-3">{t("insights.history.who")}</p>
    </section>
  );
}
