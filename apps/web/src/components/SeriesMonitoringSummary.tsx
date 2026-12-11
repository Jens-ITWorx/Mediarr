import { type ReactNode } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { isSeriesOptionsSnapshot } from "../lib/edit-series-options.js";
import { seriesMonitoringDescription } from "../lib/video-hero-clarity.js";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState } from "./ui/index.js";

export function SeriesMonitoringSummary({ id, monitored, editor }: { id: string; monitored: boolean; editor: ReactNode }) {
  const session = useSession(), scope = mixedReadScope(session.data), role = session.data?.user.role;
  // The real editor remains mounted even when the summary read fails.
  return <section aria-label={t("videoClarity.monitorTitle")} className="basis-full min-w-0 space-y-2 border-t border-rule pt-3 text-meta text-ink-2">
    <h2 className="font-medium">{t("videoClarity.monitorTitle")}</h2>
    {session.isSuccess && <p>{t(monitored ? "videoClarity.seriesActive" : "videoClarity.seriesPaused")}</p>}
    {scope && role ? <ScopedMonitoring key={JSON.stringify([id, ...scope, role])} id={id} scope={scope} role={role} ready={session.isSuccess} /> : session.isError ? <QueryErrorState error={session.error} onRetry={() => void session.refetch()} code="HERO-MONITOR-SESSION" /> : <p role="status">{t("heroLanguage.loading")}</p>}
    <p className="text-ink-3">{t("videoClarity.monitorIntent")}</p>
    <div className="flex flex-wrap items-center gap-2">{editor}</div>
  </section>;
}
function ScopedMonitoring({ id, scope, role, ready }: { id: string; scope: readonly [string, boolean]; role: string; ready: boolean }) {
  const qc = useQueryClient();
  const query = useQuery({ queryKey: ["library-series-options", id, "hero", ...scope, role], enabled: ready,
    queryFn: async ({ signal }) => {
      const current = () => ready && isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === role;
      if (!current()) throw new Error(t("videoClarity.invalidEvidence"));
      const value = await api<unknown>(`/library/series/${encodeURIComponent(id)}/options`, { signal });
      signal.throwIfAborted();
      if (!current() || !isSeriesOptionsSnapshot(value, id)) throw new Error(t("videoClarity.invalidEvidence"));
      return value;
    }, retry: false, staleTime: Infinity, refetchOnMount: "always", refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  const refresh = () => { void query.refetch(); };
  return <>
    {query.isError ? <QueryErrorState error={query.error} onRetry={refresh} code="HERO-MONITOR" /> : !ready || !query.isSuccess || query.isFetching ? <p role="status">{t("heroLanguage.loading")}</p> : <p role="status">{seriesMonitoringDescription(query.data)}</p>}
    <Button variant="ghost" disabled={!ready || query.isFetching} onClick={refresh}>{t("heroLanguage.refresh")}</Button>
  </>;
}
