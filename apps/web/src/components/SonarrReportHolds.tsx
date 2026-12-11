import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import type { SonarrHold } from "../lib/migration-report-csv.js";
import { Button } from "./ui/index.js";

export function readSonarrHolds(
  reportId: string,
  after: number,
  reason = "",
  signal?: AbortSignal
) {
  const query = new URLSearchParams({ after: String(after) });
  if (reason) query.set("reason", reason);
  return api<{ findings: SonarrHold[]; nextAfter: number | null }>(
    `/migration/reports/${encodeURIComponent(reportId)}/sonarr-holds?${query}`,
    { signal: signal ?? null }
  );
}

export function SonarrReportHolds({
  reportId,
  reasons,
  total,
  label,
  selection,
}: {
  reportId: string;
  reasons: [string, number][];
  total: number;
  label: (reason: string) => string;
  selection?: (row: SonarrHold) => ReactNode;
}) {
  const [reason, setReason] = useState("");
  const [pages, setPages] = useState([0]);
  const after = pages[pages.length - 1]!;
  const { data, isError, refetch } = useQuery({
    queryKey: ["sonarr-report-holds", reportId, reason, after],
    queryFn: ({ signal }) => readSonarrHolds(reportId, after, reason, signal),
  });
  const count = reason ? (reasons.find(([key]) => key === reason)?.[1] ?? 0) : total;
  return (
    <section className="mt-4 space-y-2" aria-label={t("migration.files.holdList")}>
      <label className="flex flex-wrap items-center gap-2 text-ui">
        {t("migration.files.holdFilter")}
        <select
          className="max-w-full rounded-control border border-rule bg-surface px-2 py-1"
          value={reason}
          onChange={(event) => {
            setReason(event.target.value);
            setPages([0]);
          }}
        >
          <option value="">{t("migration.files.allHolds", { count: total })}</option>
          {reasons.map(([key, n]) => (
            <option key={key} value={key}>
              {label(key)} ({n})
            </option>
          ))}
        </select>
      </label>
      {isError ? (
        <div role="alert">
          {t("migration.reports.loadError")}{" "}
          <Button variant="secondary" onClick={() => void refetch()}>
            {t("common.retry")}
          </Button>
        </div>
      ) : !data ? (
        <p role="status">{t("common.loading")}</p>
      ) : (
        <>
          <p role="status" className="text-meta text-ink-2">
            {t("migration.files.holdRange", {
              first: data.findings.length ? (pages.length - 1) * 100 + 1 : 0,
              last: (pages.length - 1) * 100 + data.findings.length,
              count,
            })}
          </p>
          <ul
            tabIndex={0}
            aria-label={t("migration.files.holdList")}
            className="max-h-80 overflow-auto divide-y divide-rule text-ui focus-visible:outline-2 focus-visible:outline-info"
          >
            {data.findings.map((row, i) => (
              <li key={i} className="py-2">
                <span className="text-ink-2">{label(row.reason)}</span>
                <span className="block break-all font-mono text-meta">{row.donorPath}</span>
                {selection?.(row)}
              </li>
            ))}
          </ul>
        </>
      )}
      {count > 100 && (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="secondary"
                aria-disabled={pages.length === 1}
                onClick={() => {
                  if (pages.length > 1) setPages((p) => p.slice(0, -1));
                }}
              >
                {t("common.previous")}
              </Button>
              <Button
                variant="secondary"
                aria-disabled={data?.nextAfter == null}
                onClick={() => {
                  const next = data?.nextAfter;
                  if (next != null) setPages((p) => [...p, next]);
                }}
              >
                {t("common.next")}
              </Button>
            </div>
      )}
    </section>
  );
}
