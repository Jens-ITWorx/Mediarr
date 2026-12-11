import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { unpackFailureText, type UnpackFailure } from "../lib/unpack-failures.js";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState, SectionLabel, StateChip } from "./ui/index.js";

/**
 * OP107: downloads of only archives whose unpack failed show "Unpack failed" with the reason and a
 * "Unpack again" button. The retry runs the normal guarded import job; one that needs
 * reconciliation is not offered a retry. Renders nothing while there is nothing to show.
 */
export function UnpackFailures() {
  const qc = useQueryClient();
  const observe = useObserveMode();
  const [notice, setNotice] = useState<string | null>(null);
  const failures = useQuery({
    queryKey: ["recovery", "unpack-failures"],
    retry: false,
    queryFn: ({ signal }) => api<{ items: UnpackFailure[] }>("/recovery/unpack-failures", { signal }),
  });
  const retry = useMutation({
    retry: false,
    mutationFn: (item: UnpackFailure) =>
      api<{ jobId: string }>(`/recovery/unpack-failures/${encodeURIComponent(item.grabId)}/retry`, { method: "POST" }),
    onSuccess: async (_result, item) => {
      setNotice(t("unpackFailures.queued", { title: item.title }));
      await qc.invalidateQueries({ queryKey: ["recovery", "unpack-failures"] });
    },
    onError: (error: Error) => setNotice(error.message),
  });
  if (failures.isPending) return null;
  if (failures.isError)
    return <QueryErrorState error={failures.error} onRetry={() => void failures.refetch()} code="UNPACK_FAILURES_UNAVAILABLE" />;
  if (failures.data.items.length === 0 && !notice) return null;
  return (
    <section aria-label={t("unpackFailures.title")} className="rounded-panel border border-rule p-4">
      <SectionLabel>{t("unpackFailures.title")}</SectionLabel>
      {notice && <p role="status" className="mt-1 text-meta text-ink-2">{notice}</p>}
      <ul className="mt-2 divide-y divide-rule">
        {failures.data.items.map((item) => {
          const text = unpackFailureText(item);
          return (
            <li key={item.grabId} className="flex flex-wrap items-center gap-2 py-2 text-meta">
              <StateChip tone="warning">{t("unpackFailures.chip")}</StateChip>
              <div className="min-w-0 flex-1">
                <p className="break-all font-medium text-ink">{item.title}</p>
                <p className="text-ink-2">{text.reason}</p>
                <p className="text-ink-3">{text.next} · {formatDateTime(item.failedAt)}</p>
              </div>
              {item.retryable && (
                <Button
                  variant="secondary"
                  disabled={retry.isPending || !observe.mutationsAllowed}
                  onClick={() => retry.mutate(item)}
                >
                  {t("unpackFailures.retry")}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
