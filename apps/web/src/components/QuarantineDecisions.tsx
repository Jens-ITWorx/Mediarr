import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { quarantineDecisionView, type QuarantineDecision } from "../lib/quarantine-decisions.js";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState, StateChip } from "./ui/index.js";

/**
 * OP122: a quarantine decision deserves a second chance too. The latest decisions fold open on
 * request (nothing is read before that); one whose download was not imported can be taken back, so
 * the item waits for a decision again. Taking it back never moves or deletes a file.
 */
export function QuarantineDecisions({ isAdmin }: { isAdmin: boolean }) {
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const observe = useObserveMode({ enabled: open && isAdmin });
  const decisions = useQuery({
    queryKey: ["recovery", "quarantine-resolved"],
    enabled: open && isAdmin,
    retry: false,
    queryFn: ({ signal }) => api<{ items: QuarantineDecision[] }>("/recovery/quarantine/resolved", { signal }),
  });
  const reopen = useMutation({
    retry: false,
    mutationFn: (item: QuarantineDecision) =>
      api(`/recovery/quarantine/${encodeURIComponent(item.id)}/reopen`, { method: "POST" }),
    onSuccess: async (_result, item) => {
      setNotice(t("quarantineDecisions.reopened", { path: item.originalPath }));
      await qc.invalidateQueries({ queryKey: ["recovery"] });
    },
    onError: (error: Error) => setNotice(error.message),
  });
  if (!isAdmin) return null;
  return (
    <details className="mt-3 rounded-control border border-rule p-3 text-xs" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary className="cursor-pointer text-ui font-medium">{t("quarantineDecisions.title")}</summary>
      <p className="mt-2 text-ink-3">{t("quarantineDecisions.hint")}</p>
      {notice && <p role="status" className="mt-2 text-ink-2">{notice}</p>}
      {!open ? null : decisions.isPending ? (
        <p role="status" className="mt-2 text-ink-3">{t("recoveryPage.loading")}</p>
      ) : decisions.isError ? (
        <QueryErrorState error={decisions.error} onRetry={() => void decisions.refetch()} code="QUARANTINE_DECISIONS_UNAVAILABLE" />
      ) : decisions.data.items.length === 0 ? (
        <p className="mt-2 text-ink-3">{t("quarantineDecisions.empty")}</p>
      ) : (
        <ul className="mt-2 divide-y divide-rule">
          {decisions.data.items.map((item) => {
            const view = quarantineDecisionView(item);
            return (
              <li key={item.id} className="flex flex-wrap items-center gap-2 py-2">
                <StateChip tone={item.decision === "released" ? "success" : "neutral"}>{view.decision}</StateChip>
                <div className="min-w-0 flex-1">
                  <p className="break-all text-ink">{item.originalPath}</p>
                  <p className="text-ink-3">{formatDateTime(item.resolvedAt)}</p>
                </div>
                {item.reopenable ? (
                  <Button
                    variant="secondary"
                    disabled={reopen.isPending || !observe.mutationsAllowed}
                    onClick={() => reopen.mutate(item)}
                  >
                    {t("quarantineDecisions.reopen")}
                  </Button>
                ) : (
                  <span className="text-ink-3">{view.locked}</span>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </details>
  );
}
