import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { formatBytes, formatDateTime } from "../lib/format.js";
import { describeMover, readCacheResidency } from "../lib/cache-residency.js";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState, SectionLabel } from "./ui/index.js";

/**
 * FE120 on Storage: recently imported files that still sit on the Unraid cache pool, and when the
 * mover runs. Needs the owner's read-only cache mount; without it the panel says so. On request.
 */
export function CacheResidencyPanel() {
  const [requested, setRequested] = useState(false);
  const query = useQuery({
    queryKey: ["insights", "cache-residency"],
    queryFn: async ({ signal }) => readCacheResidency(await api<unknown>("/insights/cache-residency", { signal })),
    enabled: requested,
    staleTime: 60_000,
    retry: false,
  });
  const data = query.data;
  return (
    <section aria-labelledby="cache-residency-title" className="mt-5 rounded-panel border border-rule bg-raised p-3">
      <div id="cache-residency-title">
        <SectionLabel>{t("cacheResidency.title")}</SectionLabel>
      </div>
      <p className="text-ui text-ink-3">{t("cacheResidency.intro")}</p>
      {!requested ? (
        <div className="mt-3">
          <Button variant="secondary" onClick={() => setRequested(true)}>{t("cacheResidency.load")}</Button>
        </div>
      ) : query.isPending ? (
        <p className="py-3 text-ui text-ink-3" role="status">{t("cacheResidency.loading")}</p>
      ) : query.isError ? (
        <QueryErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : data ? (
        <div className="mt-3 grid gap-2">
          <p className="text-meta text-ink-2">
            {describeMover(data.moverSchedule)}
            {data.moverRunning === true ? ` ${t("cacheResidency.moverRunning")}` : ""}
          </p>
          {!data.configured ? (
            <p className="text-ui text-ink-3">{t("cacheResidency.notConfigured")}</p>
          ) : (
            <>
              <p className="text-ui text-ink-2">
                {t("cacheResidency.summary", {
                  files: data.onCacheFiles,
                  checked: data.checked,
                  size: formatBytes(data.onCacheBytes),
                  days: data.windowDays,
                })}
              </p>
              {data.items.length > 0 && (
                <ul className="divide-y divide-rule" aria-label={t("cacheResidency.listLabel")}>
                  {data.items.map((item) => (
                    <li key={item.fileId} className="flex flex-wrap items-baseline gap-2 py-1.5 text-ui">
                      {item.owner?.kind === "movie" ? (
                        <Link to="/movie/$id" params={{ id: item.owner.id }} className="text-ink hover:underline">{item.title ?? "?"}</Link>
                      ) : item.owner?.kind === "series" ? (
                        <Link to="/series/$id" params={{ id: item.owner.id }} className="text-ink hover:underline">{item.title ?? "?"}</Link>
                      ) : (
                        <span className="break-all text-ink">{item.title ?? "?"}</span>
                      )}
                      <span className="text-meta text-ink-3">
                        {t("cacheResidency.item", { size: formatBytes(item.sizeBytes), at: formatDateTime(item.discoveredAt) })}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </>
          )}
        </div>
      ) : null}
    </section>
  );
}
