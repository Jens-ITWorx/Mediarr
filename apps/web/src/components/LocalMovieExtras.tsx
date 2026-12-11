import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatBytes } from "../lib/format.js";
import { previewDuration } from "../lib/creator-add-preview.js";
import { extraKindKey, type LocalExtrasResponse } from "../lib/local-extras.js";
import { t } from "../i18n/messages.js";

/**
 * FS034: featurettes, making-ofs and trailers in the movie's own folder, apart from the feature.
 * Read only when opened: the server lists the folder and asks ffprobe for each length.
 */
export function LocalMovieExtras({ movieId }: { movieId: string }) {
  const [open, setOpen] = useState(false);
  const extras = useQuery({
    queryKey: ["movie", movieId, "local-extras"],
    queryFn: ({ signal }) => api<LocalExtrasResponse>(`/library/movie/${movieId}/local-extras`, { signal }),
    enabled: open,
    staleTime: 5 * 60_000,
  });
  const data = extras.data;
  return (
    <details className="mt-4 text-meta" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-ui font-semibold text-ink">{t("localExtras.heading")}</summary>
      <div className="mt-2 grid gap-2">
        {extras.isPending && open && <p role="status" className="text-ink-3">{t("localExtras.loading")}</p>}
        {extras.isError && <p role="alert" className="text-danger">{extras.error.message}</p>}
        {data && data.folders === 0 && <p className="text-ink-3">{t("localExtras.noFolder")}</p>}
        {data && data.folders > 0 && data.extras.length === 0 && <p className="text-ink-3">{t("localExtras.none")}</p>}
        {data && data.extras.length > 0 && (
          <ul aria-label={t("localExtras.heading")} className="divide-y divide-rule border-y border-rule">
            {data.extras.map((extra) => (
              <li key={extra.relativePath} className="flex flex-wrap items-baseline justify-between gap-2 py-1.5">
                <span className="min-w-0 break-all">
                  <span className="text-ink">{extra.name}</span>
                  <span className="ml-2 text-ink-3">{t(extraKindKey(extra.kind))}</span>
                </span>
                <span className="shrink-0 text-ink-3">
                  {[previewDuration(extra.durationSeconds) ?? t("localExtras.lengthUnknown"), formatBytes(extra.sizeBytes)].join(" · ")}
                </span>
              </li>
            ))}
          </ul>
        )}
        {data?.truncated && <p className="text-ink-3">{t("localExtras.truncated")}</p>}
        <p className="text-ink-3">{t("localExtras.readOnly")}</p>
      </div>
    </details>
  );
}
