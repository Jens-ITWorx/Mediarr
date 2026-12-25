import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { IndexerBudgetUsagePage } from "@mediarr/contracts";
import { mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { t } from "../i18n/messages.js";
import { indexerBudgetLevel, indexerBudgetMeter, readIndexerBudgetUsage } from "../lib/indexer-budget-usage.js";
import { Button, QueryErrorState, StateChip } from "./ui/index.js";

/** Admin telemetry reads remain available in Observe; opening this panel never queries a provider. */
export function IndexerBudgetUsage() {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedIndexerBudgets key={JSON.stringify([...scope, session.data.user.role])} scope={scope} />;
}

function ScopedIndexerBudgets({ scope }: { scope: readonly [string, boolean] }) {
  const [open, setOpen] = useState(false);
  const id = useId();
  return <section aria-label={t("indexerBudget.title")} className="mt-5 min-w-0 border-t border-rule py-4">
    <Button variant="secondary" aria-expanded={open} aria-controls={id} onClick={() => setOpen(value => !value)}>
      {open ? t("indexerBudget.close") : t("indexerBudget.open")}
    </Button>
    {open && <div id={id} className="mt-3"><IndexerBudgetResults scope={scope} /></div>}
  </section>;
}

type Usage = IndexerBudgetUsagePage["indexers"][number]["queries"];
function BudgetMeter({ label, usage }: { label: string; usage: Usage }) {
  const { used, limit, remaining, nextExpiryAt, unknownReason, trackingSince, pacing } = usage;
  const id = useId();
  const level = indexerBudgetLevel(used, limit);
  return <div className="min-w-0 space-y-1">
    <p id={id} className="text-ui font-medium">{label}</p>
    {used === null ? <p className="text-meta text-ink-3">{t("indexerBudget.unknownUsed")}</p>
      : <p className="text-meta text-ink-2">{limit === null ? t("indexerBudget.recorded", { used }) : t("indexerBudget.used", { used, limit })}</p>}
    {used === null && limit !== null && <p className="text-meta text-ink-3">{t("indexerBudget.configuredLimit", { limit })}</p>}
    {level !== "unknown" && limit !== null && used !== null && <meter aria-labelledby={id} min={0} max={limit} value={indexerBudgetMeter(used, limit)} className="block h-3 w-full max-w-md" />}
    {usage.state === "unlimited" && <p className="text-meta text-ink-3">{t("indexerBudget.noLimit")}</p>}
    {remaining !== null && <p className="text-meta text-ink-3">{t("indexerBudget.remaining", { count: remaining })}</p>}
    {unknownReason && <p className="text-meta text-ink-3">{t(`indexerBudget.reason.${unknownReason}`)}</p>}
    {trackingSince && <p className="break-words text-meta text-ink-3">{t("indexerBudget.trackingSince", { at: formatDateTime(trackingSince) })}</p>}
    {level === "warning" && <StateChip tone="warning">{t("indexerBudget.warning")}</StateChip>}
    {level === "exhausted" && <StateChip tone="danger">{t("indexerBudget.exhausted")}</StateChip>}
    {pacing.active && <p role="status" className="break-words text-meta text-warning">{t("indexerBudget.pacingActive")}</p>}
    {pacing.nextEligibleAt && <p className="break-words text-meta text-ink-3">{t("indexerBudget.nextEligible", { at: formatDateTime(pacing.nextEligibleAt) })}</p>}
    {nextExpiryAt && <p className="break-words text-meta text-ink-3">{t("indexerBudget.nextExpiry", { at: formatDateTime(nextExpiryAt) })}</p>}
  </div>;
}

function IndexerBudgetResults({ scope }: { scope: readonly [string, boolean] }) {
  const [offset, setOffset] = useState(0);
  const usage = useQuery({
    queryKey: ["indexer-budget-usage", offset, ...scope, "admin"],
    queryFn: async ({ signal }) => readIndexerBudgetUsage(await api<unknown>(`/indexers/budget-usage?offset=${offset}&limit=25`, { signal }), offset),
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  return <>
    <h2 className="text-title font-semibold">{t("indexerBudget.title")}</h2>
    <p className="mt-1 text-meta text-ink-3">{t("indexerBudget.scope")}</p>
    <p className="mt-1 text-meta text-ink-3">{t("indexerBudget.rolling")}</p>
    {usage.isError ? <QueryErrorState error={usage.error} onRetry={() => void usage.refetch()} code="INDEXER-BUDGET" />
      : usage.isPending || usage.isFetching ? <p role="status" className="mt-3 text-ui text-ink-3">{t("indexerBudget.loading")}</p>
        : <>
          <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <p className="break-words text-meta text-ink-3">{t("indexerBudget.window", { start: formatDateTime(usage.data.window.startsAt), end: formatDateTime(usage.data.window.asOf) })}</p>
            <Button variant="ghost" onClick={() => void usage.refetch()}>{t("indexerBudget.refresh")}</Button>
          </div>
          {usage.data.indexers.length === 0 ? <p className="mt-3 text-ui text-ink-3">{t(offset > 0 ? "indexerBudget.emptyPage" : "indexerBudget.empty")}</p>
            : <ul className="mt-3 divide-y divide-rule border-y border-rule">{usage.data.indexers.map(indexer => <li key={indexer.indexerId} className="min-w-0 py-3">
              <h3 className="break-words text-ui font-semibold">{indexer.name}</h3>
              {!indexer.enabled && <p className="text-meta text-ink-3">{t("indexerBudget.disabled")}</p>}
              <div className="mt-2 grid min-w-0 gap-4 md:grid-cols-2">
                <BudgetMeter label={t("indexerBudget.queries")} usage={indexer.queries} />
                <BudgetMeter label={t("indexerBudget.grabs")} usage={indexer.grabs} />
              </div>
            </li>)}</ul>}
          <nav aria-label={t("indexerBudget.pagination")} className="mt-3 flex flex-wrap items-center justify-between gap-2">
            <Button variant="secondary" disabled={offset === 0} onClick={() => setOffset(value => Math.max(0, value - 25))}>{t("indexerBudget.previous")}</Button>
            {(usage.data.indexers.length > 0 || offset === 0) && <p className="text-meta text-ink-3">{t("indexerBudget.page", { start: usage.data.indexers.length ? offset + 1 : 0, end: offset + usage.data.indexers.length, total: usage.data.total })}</p>}
            <Button variant="secondary" disabled={offset + 25 >= usage.data.total || offset + 25 > 1_000_000} onClick={() => setOffset(value => value + 25)}>{t("indexerBudget.next")}</Button>
          </nav>
        </>}
  </>;
}
