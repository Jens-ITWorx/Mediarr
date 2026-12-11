import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import {
  formatDuration,
  formatSpeed,
  formatSuccessRate,
  needsAttention,
  readDownloadScorecard,
  type ScorecardRow,
} from "../lib/download-scorecard.js";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState, SectionLabel, StateChip } from "./ui/index.js";

function Rows({ rows, label }: { rows: readonly ScorecardRow[]; label: string }) {
  if (rows.length === 0) return <p className="text-ui text-ink-3">{t("downloadScorecard.emptyGroup")}</p>;
  return (
    <ul className="divide-y divide-rule" aria-label={label}>
      {rows.map((row) => (
        <li key={row.id} className="grid gap-1 py-2">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-ink">{row.name || t("downloadScorecard.removed")}</span>
            <StateChip tone={needsAttention(row) ? "warning" : "neutral"}>{formatSuccessRate(row.successRate)}</StateChip>
            {needsAttention(row) && <span className="text-meta text-warning">{t("downloadScorecard.attention")}</span>}
          </div>
          <p className="text-meta text-ink-2">
            {t("downloadScorecard.counts", { grabs: row.grabs, imported: row.imported, failed: row.failed, open: row.open })}
            {row.importFailures > 0 ? ` · ${t("downloadScorecard.importFailures", { count: row.importFailures })}` : ""}
          </p>
          <p className="text-meta text-ink-3">
            {t("downloadScorecard.timing", { duration: formatDuration(row.medianMinutes), speed: formatSpeed(row.averageBytesPerSecond) })}
            {row.averageBytesPerSecond !== null ? ` ${t("downloadScorecard.sized", { count: row.sizedSamples })}` : ""}
          </p>
        </li>
      ))}
    </ul>
  );
}

/**
 * FE055 on Indexers: per download client and per tracker, how the grabs of the last 30 days went.
 * Computed on request from Mediarr's own grab records; nothing is asked of a client or tracker.
 */
export function DownloadScorecardPanel() {
  const [requested, setRequested] = useState(false);
  const query = useQuery({
    queryKey: ["insights", "download-scorecard"],
    queryFn: async ({ signal }) => readDownloadScorecard(await api<unknown>("/insights/download-scorecard", { signal })),
    enabled: requested,
    staleTime: 5 * 60_000,
    retry: false,
  });
  return (
    <section aria-labelledby="download-scorecard-title" className="mt-5 rounded-panel border border-rule bg-raised p-3">
      <div id="download-scorecard-title">
        <SectionLabel>{t("downloadScorecard.title")}</SectionLabel>
      </div>
      <p className="text-ui text-ink-3">{t("downloadScorecard.intro")}</p>
      {!requested ? (
        <div className="mt-3">
          <Button variant="secondary" onClick={() => setRequested(true)}>
            {t("downloadScorecard.load")}
          </Button>
        </div>
      ) : query.isPending ? (
        <p className="py-3 text-ui text-ink-3" role="status">{t("downloadScorecard.loading")}</p>
      ) : query.isError ? (
        <QueryErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : (
        <div className="mt-3 grid gap-3">
          <p className="text-meta text-ink-2">
            {t("downloadScorecard.summary", { grabs: query.data.grabsExamined, days: query.data.windowDays })}
            {query.data.truncated ? ` ${t("downloadScorecard.truncated")}` : ""}
          </p>
          <section aria-labelledby="download-scorecard-clients">
            <h4 id="download-scorecard-clients" className="text-ui font-medium">{t("downloadScorecard.clients")}</h4>
            <Rows rows={query.data.clients} label={t("downloadScorecard.clients")} />
          </section>
          <section aria-labelledby="download-scorecard-trackers">
            <h4 id="download-scorecard-trackers" className="text-ui font-medium">{t("downloadScorecard.trackers")}</h4>
            <Rows rows={query.data.trackers} label={t("downloadScorecard.trackers")} />
          </section>
          <p className="text-meta text-ink-3">{t("downloadScorecard.caveat")}</p>
        </div>
      )}
    </section>
  );
}
