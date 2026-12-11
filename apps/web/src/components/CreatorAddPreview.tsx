import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatBytes, formatDate } from "../lib/format.js";
import { previewDuration, type CreatorPreviewResponse } from "../lib/creator-add-preview.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";

/**
 * OM118: before subscribing, the channel's latest ten videos and a measured estimate of disk space
 * per month. Asked for explicitly (one extractor listing), never on typing.
 */
export function CreatorAddPreview({ url }: { url: string }) {
  const [asked, setAsked] = useState<string | null>(null);
  const preview = useQuery({
    queryKey: ["creators", "preview", asked],
    queryFn: ({ signal }) =>
      api<CreatorPreviewResponse>(`/creators/preview?${new URLSearchParams({ url: asked ?? "" })}`, { signal }),
    enabled: asked !== null,
    staleTime: 5 * 60_000,
    retry: false,
  });
  const data = asked !== null ? preview.data : undefined;
  return (
    <section aria-label={t("creatorPreview.region")} className="grid gap-2 rounded-panel border border-rule p-3 text-meta">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="secondary" disabled={!url.trim() || preview.isFetching} onClick={() => setAsked(url.trim())}>
          {preview.isFetching ? t("creatorPreview.loading") : t("creatorPreview.show")}
        </Button>
        <span className="text-ink-3">{t("creatorPreview.help")}</span>
      </div>
      {preview.isError && asked !== null && <p role="alert" className="text-danger">{preview.error.message}</p>}
      {data?.status === "invalid" && <p className="text-warning">{t("creatorPreview.invalid")}</p>}
      {data?.status === "unavailable" && <p className="text-warning">{t("creatorPreview.unavailable")}</p>}
      {data?.status === "ok" && (
        <>
          {data.items.length === 0 ? (
            <p className="text-ink-2">{t("creatorPreview.empty")}</p>
          ) : (
            <ol aria-label={t("creatorPreview.latest")} className="grid gap-0.5">
              {data.items.map((item, index) => (
                <li key={`${index}-${item.title}`} className="flex flex-wrap justify-between gap-2 border-b border-rule py-0.5 last:border-b-0">
                  <span className="min-w-0 break-words text-ink">{item.title}</span>
                  <span className="shrink-0 text-ink-3">
                    {[item.publishedAt ? formatDate(item.publishedAt) : null, previewDuration(item.durationSeconds)]
                      .filter(Boolean)
                      .join(" · ")}
                  </span>
                </li>
              ))}
            </ol>
          )}
          <p className="text-ink-2">
            {data.estimate?.bytesPerMonth != null
              ? t("creatorPreview.estimate", {
                  size: formatBytes(data.estimate.bytesPerMonth),
                  videos: data.estimate.videosPerMonth ?? 0,
                  basis: data.estimate.basisVideos,
                })
              : data.estimate && data.estimate.basisVideos < 3
                ? t("creatorPreview.noBasis")
                : t("creatorPreview.noEstimate")}
          </p>
        </>
      )}
    </section>
  );
}
