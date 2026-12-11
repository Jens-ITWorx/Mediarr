import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { t, type MessageKey } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import {
  checkSentence,
  checkTitle,
  historySummary,
  readHealthHistory,
  readSelfTest,
  sortConnections,
  type DayState,
  type SelfTestStatus,
} from "../lib/system-diagnostics.js";
import { useSession } from "../auth.js";
import { Button, QueryErrorState, StateChip } from "./ui/index.js";

/** System mount: both diagnostics are administrator reads. */
export function AdminSystemDiagnostics() {
  const session = useSession();
  if (session.data?.user.role !== "admin") return null;
  return (
    <>
      <SelfTestReportPanel />
      <HealthHistoryPanel />
    </>
  );
}

const TONE: Record<SelfTestStatus, "success" | "warning" | "danger" | "neutral"> = {
  ok: "success",
  warning: "warning",
  failed: "danger",
  unknown: "neutral",
};
const STATUS_LABEL: Record<SelfTestStatus, MessageKey> = {
  ok: "selfTest.status.ok",
  warning: "selfTest.status.warning",
  failed: "selfTest.status.failed",
  unknown: "selfTest.status.unknown",
};

export const SELF_TEST_KEY = ["system", "self-test"] as const;

/** FE077: the report of the read-only self-test that ran after the last start (admins). */
export function SelfTestReportPanel() {
  const qc = useQueryClient();
  const [rerunning, setRerunning] = useState(false);
  const report = useQuery({
    queryKey: SELF_TEST_KEY,
    queryFn: async ({ signal }) => readSelfTest(await api<unknown>("/system/self-test", { signal })),
    staleTime: 5 * 60_000,
    retry: false,
  });
  const rerun = async () => {
    setRerunning(true);
    try {
      const fresh = readSelfTest(await api<unknown>("/system/self-test?rerun=1"));
      qc.setQueryData(SELF_TEST_KEY, fresh);
    } catch {
      void report.refetch();
    } finally {
      setRerunning(false);
    }
  };
  return (
    <section aria-labelledby="self-test-heading" className="mt-4 rounded-panel border border-rule bg-raised p-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 id="self-test-heading" className="text-ui font-medium">
          {t("selfTest.title")}
        </h3>
        <Button variant="ghost" onClick={() => void rerun()} disabled={rerunning || report.isPending}>
          {rerunning ? t("selfTest.running") : t("selfTest.rerun")}
        </Button>
      </div>
      {report.isPending ? (
        <p className="py-2 text-ui text-ink-3" role="status">
          {t("selfTest.loading")}
        </p>
      ) : report.isError ? (
        <QueryErrorState error={report.error} onRetry={() => void report.refetch()} />
      ) : (
        <>
          <p className="mt-1 flex flex-wrap items-center gap-2 text-meta text-ink-2">
            <StateChip tone={TONE[report.data.status]}>{t(STATUS_LABEL[report.data.status])}</StateChip>
            {t(report.data.trigger === "startup" ? "selfTest.afterStart" : "selfTest.manual", {
              when: formatDateTime(report.data.finishedAt),
            })}
          </p>
          <ul className="mt-2 divide-y divide-rule">
            {report.data.checks.map((check) => (
              <li key={check.id} className="grid gap-0.5 py-1.5">
                <span className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-ui">{checkTitle(check.id)}</span>
                  <StateChip tone={TONE[check.status]}>{t(STATUS_LABEL[check.status])}</StateChip>
                </span>
                <span className="text-meta text-ink-3">{checkSentence(check)}</span>
                {check.items.length > 0 && (
                  <ul className="grid gap-0.5">
                    {check.items.slice(0, 8).map((item) => (
                      <li key={`${item.rootId ?? ""}${item.label}`} className="break-all text-meta text-ink-2">
                        {item.label} · {t(STATUS_LABEL[item.status])}
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

const DAY_CLASS: Record<DayState, string> = {
  ok: "bg-success",
  mixed: "bg-warning",
  failed: "bg-danger",
  none: "bg-interactive",
};
const LEGEND: Record<DayState, MessageKey> = {
  ok: "healthHistory.legend.ok",
  mixed: "healthHistory.legend.mixed",
  failed: "healthHistory.legend.failed",
  none: "healthHistory.legend.none",
};
const KIND_LABEL: Record<string, MessageKey> = {
  "download-client": "healthHistory.kind.downloadClient",
  integration: "healthHistory.kind.integration",
  metadata: "healthHistory.kind.metadata",
};

/** FE075: per connection a 30-day strip of working and failing hours. */
export function HealthHistoryPanel() {
  const history = useQuery({
    queryKey: ["system", "health-history"],
    queryFn: async ({ signal }) => readHealthHistory(await api<unknown>("/system/health-history", { signal })),
    staleTime: 5 * 60_000,
    retry: false,
  });
  return (
    <section aria-labelledby="health-history-heading" className="mt-4 rounded-panel border border-rule bg-raised p-3">
      <h3 id="health-history-heading" className="text-ui font-medium">
        {t("healthHistory.title")}
      </h3>
      <p className="mt-0.5 text-meta text-ink-3">{t("healthHistory.hint")}</p>
      {history.isPending ? (
        <p className="py-2 text-ui text-ink-3" role="status">
          {t("healthHistory.loading")}
        </p>
      ) : history.isError ? (
        <QueryErrorState error={history.error} onRetry={() => void history.refetch()} />
      ) : history.data.connections.length === 0 ? (
        <p className="py-2 text-ui text-ink-3">{t("healthHistory.empty")}</p>
      ) : (
        <>
          <ul className="mt-2 divide-y divide-rule">
            {sortConnections(history.data.connections).map((connection) => {
              const summary = historySummary(connection.days);
              return (
                <li key={`${connection.kind}:${connection.id}`} className="grid gap-1 py-2">
                  <span className="flex flex-wrap items-baseline justify-between gap-2">
                    <span className="text-ui">
                      {connection.name}{" "}
                      <span className="text-meta text-ink-3">· {KIND_LABEL[connection.kind] ? t(KIND_LABEL[connection.kind]!) : connection.kind}</span>
                    </span>
                    <span className="text-meta text-ink-2">
                      {summary.silentDays === connection.days.length
                        ? t("healthHistory.noChecks")
                        : t("healthHistory.summary", {
                            failed: summary.failedDays,
                            mixed: summary.mixedDays,
                            ok: summary.okDays,
                          })}
                    </span>
                  </span>
                  <ol aria-hidden="true" className="flex h-3 gap-px">
                    {connection.days.map((day) => (
                      <li key={day.day} className={`h-full min-w-0 flex-1 rounded-sm ${DAY_CLASS[day.state]}`} />
                    ))}
                  </ol>
                  <table className="sr-only">
                    <caption>{t("healthHistory.tableCaption", { name: connection.name })}</caption>
                    <thead>
                      <tr>
                        <th scope="col">{t("healthHistory.day")}</th>
                        <th scope="col">{t("healthHistory.okHours")}</th>
                        <th scope="col">{t("healthHistory.failedHours")}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {connection.days
                        .filter((day) => day.state !== "none")
                        .map((day) => (
                          <tr key={day.day}>
                            <th scope="row">{day.day}</th>
                            <td>{day.okHours}</td>
                            <td>{day.failedHours}</td>
                          </tr>
                        ))}
                    </tbody>
                  </table>
                </li>
              );
            })}
          </ul>
          <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-meta text-ink-2">
            {(["ok", "mixed", "failed", "none"] as const).map((state) => (
              <li key={state} className="flex items-center gap-1.5">
                <span aria-hidden="true" className={`inline-block size-2.5 rounded-sm ${DAY_CLASS[state]}`} />
                {t(LEGEND[state])}
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}
