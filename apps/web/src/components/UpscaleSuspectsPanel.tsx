import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { formatBytes } from "../lib/format.js";
import { formatBitrate, readUpscaleSuspects, upscaleSignalLabel } from "../lib/upscale-suspects.js";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState, SectionLabel, StateChip } from "./ui/index.js";

/**
 * FE064 on Storage: 4K files with signs of being upscaled (very low bitrate, 8-bit SDR), from the
 * stored media analysis. Signs, not proof; nothing is changed. On request.
 */
export function UpscaleSuspectsPanel() {
  const [requested, setRequested] = useState(false);
  const query = useQuery({
    queryKey: ["insights", "upscale-suspects"],
    queryFn: async ({ signal }) => readUpscaleSuspects(await api<unknown>("/insights/upscale-suspects", { signal })),
    enabled: requested,
    staleTime: 10 * 60_000,
    retry: false,
  });
  const data = query.data;
  return (
    <section aria-labelledby="upscale-suspects-title" className="mt-5 rounded-panel border border-rule bg-raised p-3">
      <div id="upscale-suspects-title">
        <SectionLabel>{t("upscaleSuspects.title")}</SectionLabel>
      </div>
      <p className="text-ui text-ink-3">{t("upscaleSuspects.intro")}</p>
      {!requested ? (
        <div className="mt-3">
          <Button variant="secondary" onClick={() => setRequested(true)}>{t("upscaleSuspects.load")}</Button>
        </div>
      ) : query.isPending ? (
        <p className="py-3 text-ui text-ink-3" role="status">{t("upscaleSuspects.loading")}</p>
      ) : query.isError ? (
        <QueryErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : data ? (
        <div className="mt-3 grid gap-3">
          <p className="text-meta text-ink-2">
            {t("upscaleSuspects.summary", { uhd: data.uhdFiles, suspects: data.suspects.length })}
            {data.unknown > 0 ? ` ${t("upscaleSuspects.unknown", { count: data.unknown })}` : ""}
          </p>
          {data.suspects.length > 0 && (
            <ul className="divide-y divide-rule" aria-label={t("upscaleSuspects.listLabel")}>
              {data.suspects.map((suspect) => (
                <li key={suspect.fileId} className="grid gap-1 py-2">
                  <div className="flex flex-wrap items-center gap-2">
                    {suspect.owner?.kind === "movie" ? (
                      <Link to="/movie/$id" params={{ id: suspect.owner.id }} className="font-medium text-ink hover:underline">
                        {suspect.title ?? t("upscaleSuspects.untitled")}
                      </Link>
                    ) : suspect.owner?.kind === "series" ? (
                      <Link to="/series/$id" params={{ id: suspect.owner.id }} className="font-medium text-ink hover:underline">
                        {suspect.title ?? t("upscaleSuspects.untitled")}
                      </Link>
                    ) : (
                      <span className="font-medium text-ink">{suspect.title ?? t("upscaleSuspects.untitled")}</span>
                    )}
                    <StateChip tone={suspect.verdict === "likely" ? "warning" : "neutral"}>
                      {suspect.verdict === "likely" ? t("upscaleSuspects.likely") : t("upscaleSuspects.possible")}
                    </StateChip>
                  </div>
                  <p className="text-meta text-ink-2">
                    {suspect.signals.map((signal) => t(upscaleSignalLabel(signal))).join(" · ")}
                  </p>
                  <p className="text-meta text-ink-3">
                    {t("upscaleSuspects.facts", { size: formatBytes(suspect.sizeBytes), bitrate: formatBitrate(suspect.bitrate), codec: suspect.codec ?? "?" })}
                  </p>
                </li>
              ))}
            </ul>
          )}
          <p className="text-meta text-ink-3">{t("upscaleSuspects.caveat")}</p>
        </div>
      ) : null}
    </section>
  );
}
