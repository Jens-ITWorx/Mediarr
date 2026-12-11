import { useId } from "react";
import { useQuery } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { absPositionLine, readAbsProgress } from "../lib/abs-progress.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";

/**
 * FE090 on the audiobook detail: where the Audiobookshelf user is in this edition. Read from
 * Audiobookshelf only when asked; playing and keeping progress stays Audiobookshelf's job.
 */
export function AbsListeningProgress({ editionId }: { editionId: string }) {
  const headingId = useId();
  const query = useQuery({
    queryKey: ["abs-progress", editionId],
    queryFn: async ({ signal }) =>
      readAbsProgress(
        await api<unknown>(`/integrations/audiobookshelf/progress?editionId=${encodeURIComponent(editionId)}`, { signal })
      ),
    enabled: false,
    retry: false,
  });
  const data = query.data;
  return (
    <section aria-labelledby={headingId} className="mt-4 grid gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <h3 id={headingId} className="text-ui font-semibold">{t("absProgress.title")}</h3>
        <Button onClick={() => void query.refetch()} disabled={query.isFetching}>
          {query.isFetching ? t("absProgress.loading") : data ? t("absProgress.refresh") : t("absProgress.load")}
        </Button>
      </div>
      {query.isError && (
        <p role="alert" className="text-meta text-danger">
          {query.error instanceof Error ? query.error.message : t("absProgress.failed")}
        </p>
      )}
      {data?.state === "found" && (
        <p role="status" className="text-meta text-ink-2">
          {absPositionLine(data.progress)}
          {data.progress.lastUpdate ? ` · ${t("absProgress.lastListened", { at: formatDateTime(data.progress.lastUpdate) })}` : ""}
          {` · ${t("absProgress.via", { name: data.connection })}`}
        </p>
      )}
      {data?.state === "not-started" && (
        <p role="status" className="text-meta text-ink-3">{t("absProgress.notStarted", { name: data.connection })}</p>
      )}
      {data?.state === "not-published" && <p role="status" className="text-meta text-ink-3">{t("absProgress.notPublished")}</p>}
      {data?.state === "no-connection" && <p role="status" className="text-meta text-ink-3">{t("absProgress.noConnection")}</p>}
      {data?.state === "unreachable" && (
        <p role="alert" className="text-meta text-warning">
          {t("absProgress.unreachable")}
          {data.error ? ` ${data.error}` : ""}
        </p>
      )}
      <p className="text-meta text-ink-3">{t("absProgress.hint")}</p>
    </section>
  );
}
