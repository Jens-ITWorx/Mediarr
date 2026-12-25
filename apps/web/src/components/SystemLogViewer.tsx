import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { mixedReadScope, useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { failureText } from "../lib/connection.js";
import { formatDateTime } from "../lib/format.js";
import {
  LOG_VIEW_LEVELS,
  logContextText,
  logLevelTone,
  systemLogsPath,
  visibleLogEntries,
  type LogEntryView,
  type LogViewLevel,
} from "../lib/system-logs.js";
import { Button, SectionLabel, SelectInput, StateChip, TextInput } from "./ui/index.js";

/** The server's recent log lines (admin): redacted, filterable, downloadable. */
export function SystemLogViewer() {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  const admin = session.data?.user.role === "admin";
  const [level, setLevel] = useState<LogViewLevel>("info");
  const [filter, setFilter] = useState("");
  const logs = useQuery({
    queryKey: ["system-logs", level, ...(scope ?? [])],
    enabled: admin && scope !== null,
    queryFn: ({ signal }) => api<{ entries: LogEntryView[] }>(systemLogsPath(level), { signal }),
    staleTime: 5_000,
  });
  if (!admin || !scope) return null;
  const entries = logs.data ? visibleLogEntries(logs.data.entries, filter) : [];
  return (
    <section id="logs" className="mt-8 scroll-mt-6">
      <SectionLabel>{t("systemLogs.title")}</SectionLabel>
      <p className="text-meta text-ink-3">{t("systemLogs.hint")}</p>
      <div className="mt-2 flex flex-wrap items-end gap-2">
        <label className="text-meta">
          <span className="block text-ink-3">{t("systemLogs.level")}</span>
          <SelectInput value={level} onChange={(event) => setLevel(event.target.value as LogViewLevel)}>
            {LOG_VIEW_LEVELS.map((value) => (
              <option key={value} value={value}>{t(`systemLogs.level.${value}`)}</option>
            ))}
          </SelectInput>
        </label>
        <label className="min-w-0 flex-1 text-meta">
          <span className="block text-ink-3">{t("systemLogs.filter")}</span>
          <TextInput type="search" value={filter} onChange={(event) => setFilter(event.target.value)} />
        </label>
        <Button onClick={() => void logs.refetch()} disabled={logs.isFetching}>
          {logs.isFetching ? t("systemLogs.loading") : t("systemLogs.refresh")}
        </Button>
        <a className="text-ui underline" href={`/api/v1${systemLogsPath(level, true)}`} download>
          {t("systemLogs.download")}
        </a>
      </div>
      {logs.isError ? (
        <p role="alert" className="mt-2 text-meta text-danger">{failureText(logs.error)}</p>
      ) : logs.isPending ? (
        <p className="mt-2 text-meta text-ink-3">{t("systemLogs.loading")}</p>
      ) : entries.length === 0 ? (
        <p className="mt-2 text-meta text-ink-3">{t("systemLogs.empty")}</p>
      ) : (
        <ol className="mt-2 max-h-[32rem] overflow-y-auto tabular-nums text-meta" aria-label={t("systemLogs.title")}>
          {entries.map((entry) => {
            const context = logContextText(entry.context);
            return (
              <li key={entry.seq} className="border-b border-rule py-1.5 last:border-b-0">
                <div className="flex flex-wrap items-baseline gap-x-2">
                  <time dateTime={entry.time} className="text-ink-3">{formatDateTime(entry.time)}</time>
                  <StateChip tone={logLevelTone(entry.level)}>{entry.level}</StateChip>
                  <span className="min-w-0 break-words">{entry.msg || t("systemLogs.noMessage")}</span>
                </div>
                {context && (
                  <details className="mt-0.5">
                    <summary className="cursor-pointer text-ink-3">{t("systemLogs.details")}</summary>
                    <pre className="whitespace-pre-wrap break-words text-ink-2">{context}</pre>
                  </details>
                )}
              </li>
            );
          })}
        </ol>
      )}
    </section>
  );
}
