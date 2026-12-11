import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { renameDriftSummary } from "../lib/rename-drift.js";
import { t } from "../i18n/messages.js";
import { Button, StateChip } from "./ui/index.js";
import { PreviewRename, renamePreviewPath, type RenamePreviewResult } from "./PreviewRename.js";

/**
 * FS031 — on a movie/series page: do the files still follow the naming scheme? The preview is read
 * only when the section is opened (no request on page load) and shares PreviewRename's cache, so
 * opening the full rename review afterwards does not read the files again.
 */
export function RenameDriftSection({ resourceRef, title }: { resourceRef: string; title: string }) {
  const [open, setOpen] = useState(false);
  const [reviewing, setReviewing] = useState(false);
  const preview = useQuery({
    queryKey: ["rename-preview", resourceRef],
    queryFn: ({ signal }) => api<RenamePreviewResult>(renamePreviewPath(resourceRef), { signal }),
    enabled: open,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const summary = preview.data?.resourceRef === resourceRef ? renameDriftSummary(preview.data) : null;
  return (
    <details
      className="mt-6 rounded-panel border border-rule p-3 text-ui"
      onToggle={(event) => setOpen(event.currentTarget.open)}
    >
      <summary className="cursor-pointer font-semibold">{t("fs031.title")}</summary>
      {open && preview.isPending ? <p role="status" className="mt-2 text-meta">{t("fs031.loading")}</p> : null}
      {preview.isError ? (
        <div className="mt-2">
          <p role="alert">{t("fs031.error", { message: preview.error.message })}</p>
          <Button onClick={() => void preview.refetch()}>{t("fs031.retry")}</Button>
        </div>
      ) : null}
      {summary ? (
        <div className="mt-2 grid gap-2">
          <p role="status">
            {summary.total === 0
              ? t("fs031.noFiles")
              : summary.drifted === 0 && summary.review === 0
                ? t("fs031.allMatch", { total: summary.total })
                : t("fs031.counts", { drifted: summary.drifted, review: summary.review, total: summary.total })}
            {summary.truncated ? ` ${t("fs031.truncated")}` : ""}
          </p>
          {summary.rows.length > 0 ? (
            <ul className="grid gap-1.5">
              {summary.rows.map((row) => (
                <li key={row.fileAssetId} className="grid min-w-0 gap-0.5">
                  <span className="flex flex-wrap items-center gap-2">
                    <StateChip tone={row.status === "ready" ? "warning" : "danger"}>
                      {row.status === "ready" ? t("fs031.drifts") : t("fs031.needsReview")}
                    </StateChip>
                    <span className="min-w-0 break-all text-ink-2">{row.currentName}</span>
                  </span>
                  {row.proposedName ? (
                    <span className="min-w-0 break-all text-meta text-ink-3">
                      {t("fs031.wouldBecome", { name: row.proposedName })}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
          {summary.hiddenRows > 0 ? <p className="text-meta text-ink-3">{t("fs031.more", { count: summary.hiddenRows })}</p> : null}
          {summary.drifted + summary.review > 0 ? (
            <div>
              <Button onClick={() => setReviewing(true)}>{t("fs031.openRename")}</Button>
            </div>
          ) : null}
        </div>
      ) : null}
      {reviewing ? (
        <PreviewRename resourceRef={resourceRef} {...{ title }} initiallyOpen onClose={() => setReviewing(false)} />
      ) : null}
    </details>
  );
}
