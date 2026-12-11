import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatNumber, formatRecent } from "../lib/format.js";
import { qualityMeasures, type QualityKindSummary } from "../lib/library-quality.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";

interface QualitySummaryResponse {
  computedAt: string;
  kinds: QualityKindSummary[];
}

const MEASURE_LABEL = {
  cutoff: "qualityCard.cutoff",
  dutch: "qualityCard.dutch",
  artwork: "qualityCard.artwork",
} as const;

/**
 * SN009: where the library lags behind, per video kind, each figure a link to its list. Read only
 * when asked for (no request on Start load); the server bounds and caches the aggregate.
 */
export function LibraryQualityCard({ className = "" }: { className?: string }) {
  const [asked, setAsked] = useState(false);
  const summary = useQuery({
    queryKey: ["library-quality-summary"],
    queryFn: () => api<QualitySummaryResponse>("/library/quality-summary"),
    enabled: asked,
    staleTime: 5 * 60_000,
  });
  return (
    <section aria-labelledby="quality-card-heading" className={`rounded-panel bg-raised p-4 shadow-e1 ${className}`}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 id="quality-card-heading" className="text-title font-semibold">{t("qualityCard.title")}</h2>
        {!asked ? (
          <Button variant="secondary" onClick={() => setAsked(true)}>{t("qualityCard.show")}</Button>
        ) : summary.isSuccess ? (
          <span className="text-meta text-ink-3">{t("qualityCard.computed", { when: formatRecent(summary.data.computedAt) })}</span>
        ) : null}
      </div>
      {!asked ? (
        <p className="mt-1 text-meta text-ink-3">{t("qualityCard.hint")}</p>
      ) : summary.isPending ? (
        <p role="status" className="mt-2 text-meta text-ink-3">{t("qualityCard.loading")}</p>
      ) : summary.isError ? (
        <div className="mt-2">
          <p role="alert" className="text-meta text-danger">{t("qualityCard.failed")}</p>
          <Button className="mt-1" onClick={() => void summary.refetch()}>{t("qualityCard.retry")}</Button>
        </div>
      ) : (
        <div className="mt-3 grid gap-4 sm:grid-cols-2">
          {summary.data.kinds.map((kind) => (
            <div key={kind.kind} className="min-w-0">
              <h3 className="text-label uppercase tracking-label text-ink-3">
                {t(kind.kind === "movie" ? "qualityCard.movies" : "qualityCard.series")}
              </h3>
              <ul className="mt-1 grid gap-1">
                {qualityMeasures(kind).map((measure) => (
                  <li key={measure.key}>
                    <a href={measure.href} className="flex flex-wrap items-baseline gap-x-2 rounded-control text-ui hover:text-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
                      <span className="font-medium tabular-nums">
                        {measure.percent === null ? "—" : `${measure.percent}%`}
                      </span>
                      <span>{t(MEASURE_LABEL[measure.key])}</span>
                      <span className="text-meta text-ink-3">
                        {t(measure.capped ? "qualityCard.countCapped" : "qualityCard.count", {
                          count: formatNumber(measure.count),
                          of: formatNumber(measure.of),
                        })}
                      </span>
                    </a>
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
