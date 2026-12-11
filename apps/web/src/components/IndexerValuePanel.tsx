import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { useObserveMode } from "../lib/observe-mode.js";
import {
  costPerUnique,
  formatDelay,
  parseCost,
  readAcquisitionInsights,
  replaceable,
  type IndexerValueRow,
} from "../lib/acquisition-insights.js";
import { toast } from "./ToastHost.js";
import { Button, QueryErrorState, SectionLabel, StateChip, TextInput } from "./ui/index.js";

export const ACQUISITION_INSIGHTS_KEY = ["insights", "acquisition"] as const;

/**
 * FE053 / FE054 on Indexers: per indexer, imports only it delivered and how fast new episodes arrive
 * after airing. Computed on request from imported grabs and their decision snapshots. The optional
 * monthly price is the operator's own figure, saved through a guarded settings route.
 */
export function IndexerValuePanel() {
  const [requested, setRequested] = useState(false);
  const observe = useObserveMode({ enabled: requested });
  const locked = !observe.isSuccess || observe.data.observe;
  const insights = useQuery({
    queryKey: ACQUISITION_INSIGHTS_KEY,
    queryFn: async ({ signal }) => readAcquisitionInsights(await api<unknown>("/insights/acquisition", { signal })),
    enabled: requested,
    staleTime: 10 * 60_000,
    retry: false,
  });
  return (
    <section aria-labelledby="indexer-value-title" className="mt-5 rounded-panel border border-rule bg-raised p-3">
      <div id="indexer-value-title">
        <SectionLabel>{t("acquisitionInsights.title")}</SectionLabel>
      </div>
      <p className="text-ui text-ink-3">{t("acquisitionInsights.intro")}</p>
      {!requested ? (
        <div className="mt-3">
          <Button variant="secondary" onClick={() => setRequested(true)}>
            {t("acquisitionInsights.load")}
          </Button>
        </div>
      ) : insights.isPending ? (
        <p className="py-3 text-ui text-ink-3" role="status">
          {t("acquisitionInsights.loading")}
        </p>
      ) : insights.isError ? (
        <QueryErrorState error={insights.error} onRetry={() => void insights.refetch()} />
      ) : (
        <div className="mt-3 grid gap-3">
          <p className="text-meta text-ink-2">
            {t("acquisitionInsights.summary", {
              grabs: insights.data.grabsExamined,
              days: insights.data.windowDays,
              median: formatDelay(insights.data.overallMedianAirToImportHours),
            })}
            {insights.data.truncated ? ` ${t("acquisitionInsights.truncated")}` : ""}
          </p>
          {insights.data.indexers.length === 0 ? (
            <p className="text-ui text-ink-3">{t("acquisitionInsights.empty")}</p>
          ) : (
            <ul className="divide-y divide-rule">
              {insights.data.indexers.map((row) => (
                <IndexerValue key={row.indexerId} row={row} windowDays={insights.data.windowDays} locked={locked} />
              ))}
            </ul>
          )}
          <p className="text-meta text-ink-3">
            {t("acquisitionInsights.caveat", { days: insights.data.freshWindowDays })}
          </p>
          {insights.data.slowestSeries.length > 0 && (
            <section aria-labelledby="slowest-series-title">
              <h4 id="slowest-series-title" className="text-ui font-medium">
                {t("acquisitionInsights.slowest")}
              </h4>
              <ol className="mt-1 divide-y divide-rule">
                {insights.data.slowestSeries.map((row) => (
                  <li key={row.seriesId} className="flex flex-wrap justify-between gap-2 py-1">
                    <Link to="/series/$id" params={{ id: row.seriesId }} className="text-ink hover:underline">
                      {row.title}
                    </Link>
                    <span className="text-meta tabular-nums text-ink-2">
                      {t("acquisitionInsights.seriesMedian", { median: formatDelay(row.medianHours), samples: row.samples })}
                    </span>
                  </li>
                ))}
              </ol>
            </section>
          )}
        </div>
      )}
    </section>
  );
}

function IndexerValue({ row, windowDays, locked }: { row: IndexerValueRow; windowDays: number; locked: boolean }) {
  const qc = useQueryClient();
  const [cost, setCost] = useState(row.monthlyCost === null ? "" : String(row.monthlyCost));
  const [invalid, setInvalid] = useState(false);
  const save = useMutation({
    mutationFn: (monthlyCost: number | null) =>
      api(`/indexers/${encodeURIComponent(row.indexerId)}/monthly-cost`, {
        method: "PUT",
        body: JSON.stringify({ monthlyCost }),
      }),
    onSuccess: () => {
      toast({ title: t("acquisitionInsights.costSaved", { name: row.name }) });
      void qc.invalidateQueries({ queryKey: ACQUISITION_INSIGHTS_KEY });
    },
    onError: (error) =>
      toast({ title: t("acquisitionInsights.costFailed"), detail: error instanceof Error ? error.message : undefined, tone: "danger" }),
  });
  const perUnique = costPerUnique(row, windowDays);
  const inputId = `indexer-cost-${row.indexerId}`;
  return (
    <li className="grid gap-1 py-2">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span className="text-ui font-medium">{row.name}</span>
        {replaceable(row) ? <StateChip tone="warning">{t("acquisitionInsights.replaceable")}</StateChip> : null}
      </div>
      <p className="text-meta text-ink-2">
        {t("acquisitionInsights.row", {
          imported: row.imported,
          unique: row.unique,
          unknown: row.unknown,
        })}
      </p>
      <p className="text-meta text-ink-3">
        {t("acquisitionInsights.rowDelay", { median: formatDelay(row.medianAirToImportHours), samples: row.freshSamples })}
        {perUnique !== null ? ` · ${t("acquisitionInsights.perUnique", { amount: perUnique.toFixed(2) })}` : ""}
      </p>
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const parsed = parseCost(cost);
          setInvalid(!parsed.ok);
          if (parsed.ok) save.mutate(parsed.value);
        }}
      >
        <label htmlFor={inputId} className="text-meta text-ink-2">
          {t("acquisitionInsights.cost")}
        </label>
        <TextInput
          id={inputId}
          inputMode="decimal"
          className="w-28"
          value={cost}
          disabled={locked}
          aria-invalid={invalid || undefined}
          aria-describedby={invalid ? `${inputId}-error` : undefined}
          onChange={(event) => setCost(event.target.value)}
        />
        <Button type="submit" disabled={locked || save.isPending}>
          {t("acquisitionInsights.saveCost")}
        </Button>
        {invalid ? (
          <span id={`${inputId}-error`} className="text-meta text-danger">
            {t("acquisitionInsights.costInvalid")}
          </span>
        ) : null}
      </form>
    </li>
  );
}
