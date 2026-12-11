import { QueryErrorState } from "./ui/index.js";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { readComponentVersions } from "../lib/component-versions.js";
import { t } from "../i18n/messages.js";

/** ST113: yt-dlp, indexer definitions and Tdarr side by side with version and date; loads on open. */
export function ComponentVersions() {
  const [open, setOpen] = useState(false);
  const query = useQuery({
    queryKey: ["system-components"],
    enabled: open,
    queryFn: async () => readComponentVersions(await api<unknown>("/system/components")),
  });
  return (
    <details
      id="components"
      className="rounded-panel border border-rule bg-raised px-4 py-3"
      onToggle={(event) => setOpen((event.currentTarget as HTMLDetailsElement).open)}
    >
      <summary className="cursor-pointer text-ui font-semibold">{t("components.title")}</summary>
      <p className="mt-1 text-meta text-ink-3">{t("components.intro")}</p>
      {open && query.isPending ? <p role="status" className="mt-2 text-meta text-ink-3">{t("common.loading")}</p> : null}
      {query.isError ? <QueryErrorState error={query.error} onRetry={() => void query.refetch()} /> : null}
      {query.data ? (
        <table className="mt-2 w-full text-left text-meta">
          <caption className="sr-only">{t("components.title")}</caption>
          <thead className="text-ink-3">
            <tr>
              <th scope="col" className="py-1 pr-3 font-medium">{t("components.component")}</th>
              <th scope="col" className="py-1 pr-3 font-medium">{t("components.version")}</th>
              <th scope="col" className="py-1 font-medium">{t("components.date")}</th>
            </tr>
          </thead>
          <tbody>
            {query.data.map((row, index) => (
              <tr key={`${row.key}-${index}`} className="border-t border-rule">
                <th scope="row" className="py-1 pr-3 font-normal text-ink">
                  {row.key === "yt-dlp" ? "yt-dlp" : row.key === "indexer-definitions" ? t("components.definitions") : t("components.tdarr", { name: row.name ?? "" })}
                </th>
                <td className="py-1 pr-3 text-ink-2">
                  {row.key === "indexer-definitions"
                    ? t("components.definitionCount", { count: row.count ?? 0 })
                    : row.version ?? t("components.unknown")}
                  {row.key === "yt-dlp" && row.source ? ` (${t(`components.source.${row.source}`)})` : ""}
                </td>
                <td className="py-1 text-ink-2">
                  {row.date ? formatDateTime(row.date) : t("components.noDate")}
                  {row.date ? ` · ${t(row.key === "yt-dlp" ? "components.dateChecked" : row.key === "tdarr" ? "components.dateHealth" : "components.dateImported")}` : ""}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
    </details>
  );
}
