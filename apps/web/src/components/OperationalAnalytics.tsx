import { useState } from "react";
import { queryOptions, useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { Button, SectionLabel } from "./ui/index.js";
import { t } from "../i18n/messages.js";
import { mixedReadScope, useSession } from "../auth.js";
import { chartColorClass, chartLabelKey } from "../lib/chart-palette.js";

interface Bucket {
  key: string;
  label: string;
  grabs: number;
  imported: number;
  failed: number;
  abandoned: number;
  inFlight: number;
  successRate: number | null;
  medianHoursToImport: number | null;
}
interface Analytics {
  days: number;
  truncated: boolean;
  totals: Bucket & { p90HoursToImport: number | null; wasted: number };
  byDomain: Bucket[];
  bySource: Bucket[];
}

const percent = (value: number | null) => (value === null ? "—" : `${Math.round(value * 100)}%`);
const hours = (value: number | null) => (value === null ? "—" : `${value} h`);

/** VI098: a media type reads by its catalog name and its chart colour; other rows keep the server's label. */
function BucketName({ row, domains }: { row: Bucket; domains: boolean }) {
  const key = domains ? chartLabelKey(row.key) : null;
  if (!domains) return <>{row.label}</>;
  return (
    <span className="inline-flex items-center gap-1.5">
      <span aria-hidden="true" className={`h-2 w-2 shrink-0 rounded-full ${chartColorClass(row.key)}`} />
      {key ? t(key) : row.label}
    </span>
  );
}

function BucketTable({ caption, rows, domains = false }: { caption: string; rows: Bucket[]; domains?: boolean }) {
  return (
    <div className="overflow-x-auto focus-visible:outline focus-visible:outline-2 focus-visible:outline-info" tabIndex={0} role="region" aria-label={caption}>
      <table className="w-full min-w-[520px] border-collapse text-ui">
        <caption className="py-1 text-left text-meta font-medium text-ink-2">{caption}</caption>
        <thead>
          <tr className="border-b border-rule text-left text-label uppercase tracking-label text-ink-3">
            <th className="py-1.5 pr-3 font-medium">{t("operationalAnalytics.name")}</th>
            <th className="py-1.5 pr-3 text-right font-medium">{t("operationalAnalytics.grabs")}</th>
            <th className="py-1.5 pr-3 text-right font-medium">{t("operationalAnalytics.imported")}</th>
            <th className="py-1.5 pr-3 text-right font-medium">{t("operationalAnalytics.failedAbandoned")}</th>
            <th className="py-1.5 pr-3 text-right font-medium">{t("operationalAnalytics.success")}</th>
            <th className="py-1.5 text-right font-medium">{t("operationalAnalytics.medianToImport")}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key} className="border-b border-rule last:border-b-0">
              <td className="py-1.5 pr-3"><BucketName row={row} domains={domains} /></td>
              <td className="py-1.5 pr-3 text-right">{row.grabs}</td>
              <td className="py-1.5 pr-3 text-right">{row.imported}</td>
              <td className="py-1.5 pr-3 text-right">
                {row.failed} / {row.abandoned}
              </td>
              <td className="py-1.5 pr-3 text-right">{percent(row.successRate)}</td>
              <td className="py-1.5 text-right">{hours(row.medianHoursToImport)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** Operational analytics (master TODO 361): read-only acquisition performance over a window. */
export function analyticsQueryOptions(days: number, scope: readonly [string, boolean]) {
  return queryOptions({
    queryKey: ["operations-analytics", days, ...scope],
    queryFn: ({ signal }) => api<Analytics>(`/operations/analytics?days=${days}`, { signal }),
    retry: false,
  });
}
export function OperationalAnalytics() {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <AnalyticsContent key={JSON.stringify(scope)} scope={scope} />;
}
function AnalyticsContent({ scope }: { scope: readonly [string, boolean] }) {
  const [days, setDays] = useState(30);
  const report = useQuery(analyticsQueryOptions(days, scope));
  const data = report.isError ? undefined : report.data;
  const totals = data?.totals;
  return (
    <section className="mt-6">
      <SectionLabel
        trailing={
          <label className="flex items-center gap-2 text-meta text-ink-2">{t("operationalAnalytics.window")}<select
              value={days}
              onChange={(event) => setDays(Number(event.target.value))}
              className="min-h-11 rounded-control border border-rule bg-canvas px-2 md:min-h-8"
            >
              {[7, 30, 90, 365].map((value) => (
                <option key={value} value={value}>
                  {t("operationalAnalytics.days", { value })}</option>
              ))}
            </select>
          </label>
        }
      >{t("operationalAnalytics.acquisitionAnalytics")}</SectionLabel>
      {report.isPending && (
        <p role="status" className="py-2 text-ui text-ink-3">{t("operationalAnalytics.loadingAnalytics")}</p>
      )}
      {report.isError && (
        <p role="alert" className="py-2 text-ui text-danger">{t("operationalAnalytics.analyticsCouldNotBeLoaded", { message: report.error.message })}
          <Button onClick={() => void report.refetch()} disabled={report.isFetching}>{t("common.retry")}</Button>
        </p>
      )}
      {data && totals && (
        <div className="space-y-4">
          <dl className="grid grid-cols-2 gap-px border-y border-rule bg-rule sm:grid-cols-4">
            {[
              [t("ux.label.grabs"), String(totals.grabs)],
              [t("ux.label.imported"), `${totals.imported} (${percent(totals.successRate)})`],
              [t("residual.wasted_grabs_3eb767"), String(totals.wasted)],
              [
                t("residual.time_to_import_f353fc"),
                t("residual.value0_median_value1_p90_50fad6", { value0: hours(totals.medianHoursToImport), value1: hours(totals.p90HoursToImport) }),
              ],
            ].map(([label, value]) => (
              <div key={label} className="bg-canvas px-3 py-2">
                <dt className="text-label uppercase tracking-label text-ink-3">
                  {label}
                </dt>
                <dd className="mt-0.5 text-ui">{value}</dd>
              </div>
            ))}
          </dl>
          {data.truncated && (
            <p className="text-meta text-ink-3">{t("operationalAnalytics.onlyTheNewest50000")}</p>
          )}
          <BucketTable caption={t("operationalAnalytics.byDomain")} rows={data.byDomain} domains />
          <BucketTable caption={t("operationalAnalytics.bySource")} rows={data.bySource} />
        </div>
      )}
    </section>
  );
}
