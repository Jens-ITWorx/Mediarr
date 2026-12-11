import { useId, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { methodKey, readImportUndoReview, reviewSummary, verdictKey } from "../lib/import-undo.js";
import { Button, QueryErrorState } from "./ui/index.js";

/**
 * OP098 — under an import's journal: could it be undone? Closed by default (no request until
 * opened). Read-only by design: it explains what the journal and the disk say, and offers no
 * button, because taking a file out of the library or deleting a library copy is an owner decision.
 */
export function ImportUndoReview({ planId, scope }: { planId: string; scope: readonly unknown[] }) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const review = useQuery({
    queryKey: ["recovery", "import-undo", planId, ...scope],
    enabled: open,
    retry: false,
    queryFn: async ({ signal }) =>
      readImportUndoReview(await api<unknown>(`/recovery/imports/${encodeURIComponent(planId)}/undo-review`, { signal })),
  });
  return (
    <div className="grid gap-1.5">
      <div>
        <Button variant="ghost" aria-expanded={open} aria-controls={`${id}-review`} onClick={() => setOpen((value) => !value)}>
          {t("importUndo.toggle")}
        </Button>
      </div>
      {open && (
        <section id={`${id}-review`} aria-label={t("importUndo.title")} className="grid gap-1.5 rounded-control border border-rule p-2 text-meta">
          {review.isPending && <p role="status" className="text-ink-3">{t("common.loading")}</p>}
          {review.isError && <QueryErrorState error={review.error} onRetry={() => void review.refetch()} code="IMPORT_UNDO_REVIEW_UNAVAILABLE" />}
          {review.data && (
            <>
              <p className="text-ink-2">{t("importUndo.methodLine", { method: t(methodKey(review.data.method)) })}</p>
              <p className="text-ink">{reviewSummary(review.data)}</p>
              {review.data.planStatus === "completed" && (
                <ul className="grid gap-1">
                  {review.data.files.map((file) => (
                    <li key={file.libraryPath} className="grid gap-0.5 border-l border-rule pl-2">
                      <span className="text-ink-2 [overflow-wrap:anywhere]">{file.libraryPath}</span>
                      {file.originalPath && (
                        <span className="text-ink-3 [overflow-wrap:anywhere]">{t("importUndo.from", { path: file.originalPath })}</span>
                      )}
                      <span className="text-ink-2">{t(verdictKey(file.verdict))}</span>
                    </li>
                  ))}
                </ul>
              )}
              <p className="text-ink-3">{t("importUndo.noAction")}</p>
            </>
          )}
        </section>
      )}
    </div>
  );
}
