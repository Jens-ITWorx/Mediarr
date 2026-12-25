import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { titleRefreshSummary, type TitleRefreshResult } from "../lib/title-refresh.js";
import { t } from "../i18n/messages.js";
import { Button } from "./ui/index.js";
import { Tooltip } from "./ui/Tooltip.js";

/** "Refresh & scan" for one movie or series: fetch metadata again and re-read its files (admin). */
export function TitleRefreshButton({ kind, identityId, pageKey }: { kind: "movie" | "series"; identityId: string; pageKey: readonly unknown[] }) {
  const session = useSession();
  const observe = useObserveMode();
  const qc = useQueryClient();
  const refresh = useMutation({
    mutationFn: () =>
      api<TitleRefreshResult>(`/${kind === "movie" ? "movies" : "series"}/${encodeURIComponent(identityId)}/refresh`, { method: "POST" }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: pageKey }),
  });
  if (session.data?.user.role !== "admin") return null;
  return (
    <div className="space-y-1">
      <Tooltip content={observe.mutationsAllowed ? t("titleRefresh.hint") : t("titleRefresh.observeBlocked")}>
        <Button
          variant="secondary"
          disabled={!observe.mutationsAllowed || refresh.isPending}
          onClick={() => refresh.mutate()}
        >
          {refresh.isPending ? t("titleRefresh.pending") : t("titleRefresh.action")}
        </Button>
      </Tooltip>
      {refresh.isSuccess && (
        <div role="status" className="text-meta text-ink-2">
          {titleRefreshSummary(kind, refresh.data).map((line) => <p key={line}>{line}</p>)}
        </div>
      )}
      {refresh.isError && (
        <p role="alert" className="text-meta text-danger">
          {refresh.error instanceof Error ? refresh.error.message : t("titleRefresh.failed")}
        </p>
      )}
    </div>
  );
}
