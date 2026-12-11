import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { formatBytes } from "../lib/format.js";
import { readTdarrSavings, savedPercent } from "../lib/tdarr-savings.js";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState, SectionLabel } from "./ui/index.js";

/**
 * FE104 on Storage: how much smaller the versions Tdarr made are than their source (from Mediarr's
 * records of imported Tdarr versions) and the space-saved figure Tdarr itself reports. On request.
 */
export function TdarrSavingsPanel() {
  const [requested, setRequested] = useState(false);
  const query = useQuery({
    queryKey: ["integrations", "tdarr-savings"],
    queryFn: async ({ signal }) => readTdarrSavings(await api<unknown>("/integrations/tdarr/savings", { signal })),
    enabled: requested,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const data = query.data;
  return (
    <section aria-labelledby="tdarr-savings-title" className="mt-5 rounded-panel border border-rule bg-raised p-3">
      <div id="tdarr-savings-title">
        <SectionLabel>{t("tdarrSavings.title")}</SectionLabel>
      </div>
      <p className="text-ui text-ink-3">{t("tdarrSavings.intro")}</p>
      {!requested ? (
        <div className="mt-3">
          <Button variant="secondary" onClick={() => setRequested(true)}>{t("tdarrSavings.load")}</Button>
        </div>
      ) : query.isPending ? (
        <p className="py-3 text-ui text-ink-3" role="status">{t("tdarrSavings.loading")}</p>
      ) : query.isError ? (
        <QueryErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : data ? (
        <div className="mt-3 grid gap-3">
          {data.imported === 0 ? (
            <p className="text-ui text-ink-3">{t("tdarrSavings.noneImported")}</p>
          ) : (
            <p className="text-ui text-ink-2">
              {t("tdarrSavings.total", {
                count: data.imported - data.unknownSize,
                saved: formatBytes(Math.max(0, data.totalSavedBytes)),
                source: formatBytes(data.totalSourceBytes),
                output: formatBytes(data.totalOutputBytes),
              })}
              {data.totalSavedBytes < 0 ? ` ${t("tdarrSavings.grew")}` : ""}
              {data.unknownSize > 0 ? ` ${t("tdarrSavings.unknownSize", { count: data.unknownSize })}` : ""}
            </p>
          )}
          {data.items.length > 0 && (
            <ul className="divide-y divide-rule" aria-label={t("tdarrSavings.itemsLabel")}>
              {data.items.map((item) => {
                const percent = savedPercent(item.sourceBytes, item.outputBytes);
                return (
                  <li key={item.derivationId} className="flex flex-wrap items-baseline gap-2 py-1.5 text-ui">
                    <Link to="/movie/$id" params={{ id: item.movieId }} className="text-ink hover:underline">
                      {item.title ?? t("tdarrSavings.untitled")}
                    </Link>
                    <span className="text-meta text-ink-3">{item.slot}</span>
                    <span className="text-meta text-ink-2">
                      {t("tdarrSavings.item", {
                        source: formatBytes(item.sourceBytes),
                        output: formatBytes(item.outputBytes),
                        percent: percent === null ? "?" : String(percent),
                      })}
                    </span>
                  </li>
                );
              })}
            </ul>
          )}
          {data.tdarr.length === 0 ? (
            <p className="text-meta text-ink-3">{t("tdarrSavings.noConnection")}</p>
          ) : (
            data.tdarr.map((entry) => (
              <p key={entry.connection} className="text-meta text-ink-2">
                {entry.error
                  ? t("tdarrSavings.tdarrError", { name: entry.connection, error: entry.error })
                  : entry.savedGb === null
                    ? t("tdarrSavings.tdarrUnknown", { name: entry.connection })
                    : t("tdarrSavings.tdarrReports", {
                        name: entry.connection,
                        saved: entry.savedGb.toFixed(1),
                        transcodes: entry.transcodes ?? "?",
                      })}
              </p>
            ))
          )}
        </div>
      ) : null}
    </section>
  );
}
