import { useQuery } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { releaseActionText, type ReleaseActionEntry } from "../lib/release-action-history.js";
import { Button, SectionLabel } from "./ui/index.js";

/**
 * OP121 — in a problem's details: what was already done about this release and its item (blocked,
 * forgiven, searched again), with time and who, so the same step is not tried blindly twice.
 */
export function ReleaseActionHistory({
  fingerprint,
  resourceRef,
}: {
  fingerprint: string;
  resourceRef: string | null;
}) {
  const history = useQuery({
    queryKey: ["recovery-history", fingerprint, resourceRef],
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({ fingerprint });
      if (resourceRef) params.set("resourceRef", resourceRef);
      return api<{ entries: ReleaseActionEntry[] }>(`/recovery/history?${params.toString()}`, {
        signal,
      });
    },
  });
  return (
    <div>
      <SectionLabel>{t("releaseActions.title")}</SectionLabel>
      {history.isPending ? (
        <p className="mt-1 text-ink-3">{t("releaseActions.loading")}</p>
      ) : history.isError ? (
        <div className="mt-1 space-y-2">
          {history.isFetching ? (
            <p role="status" className="text-ink-3">
              {t("releaseActions.loading")}
            </p>
          ) : (
            <p role="alert" className="text-ink-3">
              {t("releaseActions.unavailable")}
            </p>
          )}
          <Button
            type="button"
            variant="ghost"
            disabled={history.isFetching}
            onClick={() => void history.refetch()}
          >
            {t("common.retry")}
          </Button>
        </div>
      ) : history.data.entries.length === 0 ? (
        <p className="mt-1 text-ink-3">{t("releaseActions.none")}</p>
      ) : (
        <ol className="mt-1 space-y-0.5">
          {history.data.entries.map((entry, index) => (
            <li key={`${entry.occurredAt}-${index}`} className="text-ink-2">
              <span className="text-ink-3">{formatDateTime(entry.occurredAt)}</span> ·{" "}
              {releaseActionText(entry)}
            </li>
          ))}
        </ol>
      )}
    </div>
  );
}
