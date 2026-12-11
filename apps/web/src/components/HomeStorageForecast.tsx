import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { formatBytes, formatDate, formatNumber } from "../lib/format.js";
import { parseStorageForecast, storageReserveForecast } from "../lib/storage-forecast.js";
import { Button, Panel } from "./ui/index.js";
import { MeasuredFreeSpaceForecast } from "./MeasuredFreeSpaceForecast.js";

/** The endpoint is admin-only. Keep private paths out of other actors/roles/privacy scopes. */
export function HomeStorageForecast() {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedHomeStorageForecast key={JSON.stringify([...scope, session.data.user.role])} scope={scope} />;
}

function ScopedHomeStorageForecast({ scope }: { scope: readonly [string, boolean] }) {
  const qc = useQueryClient();
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const budget = useQuery({
    queryKey: ["storage", "budget", "home", ...scope, "admin"],
    retry: false,
    staleTime: 60_000,
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error(t("homeStorage.scopeChanged"));
      const pools = parseStorageForecast(await api<unknown>("/storage/budget", { signal }));
      if (!current()) throw new Error(t("homeStorage.scopeChanged"));
      if (!pools) throw new Error(t("homeStorage.invalid"));
      return { pools, observedAt: Date.now() };
    },
  });
  const evidence = budget.data;
  return <Panel>
    <h2 className="text-ui font-semibold">{t("homeStorage.title")}</h2>
    <p className="mb-3 mt-1 text-meta text-ink-3">{t("homeStorage.description")}</p>
    {(budget.isPending || (budget.isFetching && !evidence)) ? <p role="status" className="text-ui text-ink-3">{t("homeStorage.loading")}</p>
      : budget.isError ? <div role="alert" className="space-y-2 text-ui"><p className="text-danger">{t("homeStorage.error", { message: budget.error.message })}</p><Button onClick={() => { if (current()) void budget.refetch(); }}>{t("homeStorage.retry")}</Button></div>
      : evidence && <>
        {evidence.pools.length === 0 && <p className="text-ui text-ink-3">{t("homeStorage.empty")}</p>}
        <ul className="space-y-3">{evidence.pools.map(pool => {
          const forecast = storageReserveForecast(pool, evidence.observedAt);
          return <li key={pool.device} className="min-w-0 border-b border-rule pb-3 last:border-0 last:pb-0">
            <ul className="text-meta text-ink-2">{pool.roots.map(root => <li key={root.id} className="break-all">{root.path}</li>)}</ul>
            {pool.roots.length > 1 && <p className="text-meta text-ink-3">{t("homeStorage.shared")}</p>}
            <p className="mt-1 text-ui font-medium">{forecast.usedPercent === null ? t("homeStorage.capacityUnknown") : t("homeStorage.used", { percent: formatNumber(forecast.usedPercent) })}</p>
            <p className={`text-ui ${forecast.kind === "reached" ? "text-danger" : "text-ink-2"}`}>
              {forecast.kind === "reached" ? t("homeStorage.reached") : forecast.kind === "estimated"
                ? forecast.days < 7 ? t("homeStorage.lessThanWeek") : t("homeStorage.weeks", { weeks: formatNumber(forecast.weeks) })
                : t(({ capacity: "homeStorage.unknownCapacity", pooled: "homeStorage.unknownPooled", growth: "homeStorage.unknownGrowth" } as const)[forecast.reason])}
            </p>
            {forecast.kind === "estimated" && forecast.date && <p className="text-meta text-ink-3">{t("homeStorage.date", { date: formatDate(forecast.date) })}</p>}
            {pool.growthBytesPerDay !== null && pool.growthBytesPerDay > 0 && <p className="text-meta text-ink-3">{t("homeStorage.growth", { bytes: formatBytes(pool.growthBytesPerDay) })}</p>}
            <MeasuredFreeSpaceForecast forecast={pool.freeSpaceForecast} />
          </li>;
        })}</ul>
        <p className="mt-3 text-meta text-ink-3">{t("homeStorage.caveat")}</p>
      </>}
    <Link to="/storage" className="mt-3 inline-block text-meta text-accent hover:underline">{t("homeStorage.openStorage")}</Link>
  </Panel>;
}
