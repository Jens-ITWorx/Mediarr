import { useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { isCurrentLibraryAdmin, requireLibraryBatchAuthority } from "../lib/library-batch-authority.js";
import { readDownloadPauseControl, readDownloadPauseReceipt, settleDownloadPauseFlow, type DownloadPauseFlow as Flow } from "../lib/download-pause-control.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { createRequestId } from "../lib/request-id.js";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState } from "./ui/index.js";

export function DownloadPauseControls({ grabId, resourceRef, initiallyOpen = false }: { grabId: string; resourceRef: string | null; initiallyOpen?: boolean }) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedDownloadPauseControls key={JSON.stringify([grabId, resourceRef, ...scope, "admin"])} grabId={grabId} resourceRef={resourceRef} scope={scope} initiallyOpen={initiallyOpen} />;
}
function ScopedDownloadPauseControls({ grabId, resourceRef, scope, initiallyOpen }: { grabId: string; resourceRef: string | null; scope: readonly [string, boolean]; initiallyOpen: boolean }) {
  const qc = useQueryClient(), [open, setOpen] = useState(initiallyOpen), alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const current = () => isCurrentLibraryAdmin(qc, scope);
  const key = ["download-pause-control", grabId, resourceRef, ...scope, "admin"], flowKey = ["download-pause-flow", grabId, ...scope, "admin"];
  const flow = useQuery<Flow>({ queryKey: flowKey, queryFn: async () => null, initialData: null, enabled: false, staleTime: Infinity, gcTime: Infinity });
  const observe = useObserveMode();
  const read = useQuery({ queryKey: key, enabled: open, retry: false, staleTime: 0,
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error(t("downloadPause.invalidEvidence"));
      const value = readDownloadPauseControl(await api<unknown>(`/downloads/${encodeURIComponent(grabId)}/pause-control`, { signal }), grabId, resourceRef);
      if (!current()) throw new Error(t("downloadPause.invalidEvidence"));
      return value;
    },
  });
  const settle = (operationId: string, next: Flow) => {
    // Settle only this existing operation even after its UI scope changes; never recreate a purge.
    qc.setQueryData<Flow>(flowKey, old => settleDownloadPauseFlow(old, operationId, next));
  };
  const change = useMutation({ retry: false,
    mutationFn: async ({ action, operationId, snapshot, reviewedAt }: { action: "pause" | "resume"; operationId: string; snapshot: string; reviewedAt: string }) => {
      requireLibraryBatchAuthority(qc, scope, true);
      const state = qc.getQueryState(key), age = Date.now() - Date.parse(reviewedAt);
      const evidence = state?.status === "success" ? readDownloadPauseControl(state.data, grabId, resourceRef) : null;
      if (!alive.current || state?.fetchStatus !== "idle" || state.isInvalidated || !evidence || evidence.snapshot !== snapshot || evidence.action !== action || age < 0 || age >= 30_000 || !Number.isFinite(age) || qc.getQueryData<Flow>(flowKey))
        throw new Error(t("downloadPause.reviewRequired"));
      qc.setQueryData<Flow>(flowKey, (): Flow => ({ operationId, stage: "pending" }));
      try {
        return readDownloadPauseReceipt(await api<unknown>(`/downloads/${encodeURIComponent(grabId)}/pause-control`, {
          method: "POST", body: JSON.stringify({ action, snapshot, reviewedAt }),
        }), grabId, action);
      } catch (error) { settle(operationId, { operationId, stage: "uncertain" }); throw error; }
    },
    onSuccess: async (receipt, variables) => {
      settle(variables.operationId, receipt.outcome === "confirmed" ? null : { operationId: variables.operationId, stage: "uncertain" });
      if (!alive.current || !current()) return;
      await read.refetch();
      if (current()) void qc.invalidateQueries({ queryKey: ["activity"] });
    },
  });
  const evidence = read.isSuccess && !read.isFetching ? read.data : null;
  const blocked = !observe.mutationsAllowed;
  const refresh = async () => {
    if (!current() || flow.data?.stage === "pending") return;
    const result = await read.refetch();
    if (alive.current && current() && result.isSuccess && flow.data?.stage === "uncertain") settle(flow.data.operationId, null);
  };
  return <div className="min-w-0 text-left">
    <Button variant="ghost" aria-expanded={open} onClick={() => setOpen(value => !value)}>{t("downloadPause.controls")}</Button>
    {open && <div className="mt-2 max-w-sm space-y-2 whitespace-normal text-meta">
      {read.isPending || read.isFetching ? <p role="status">{t("downloadPause.loading")}</p> : read.isError ? <QueryErrorState error={read.error} onRetry={() => void refresh()} code="DOWNLOAD-CONTROL" /> : evidence && <>
        <p>{t(`downloadPause.state.${evidence.state}`)}</p>
        {evidence.blockedReason ? <p>{t(`downloadPause.reason.${evidence.blockedReason}`)}</p> : evidence.snapshot && evidence.action && <Button
          disabled={blocked || change.isPending || Boolean(flow.data)}
          onClick={() => change.mutate({ action: evidence.action!, snapshot: evidence.snapshot!, reviewedAt: evidence.reviewedAt, operationId: createRequestId() })}
        >{t(evidence.action === "pause" ? "downloadPause.pause" : "downloadPause.resume")}</Button>}
      </>}
      {blocked && <p>{t("downloadPause.observeBlocked")}</p>}
      {flow.data?.stage === "pending" && <p role="status">{t("downloadPause.pending")}</p>}
      {flow.data?.stage === "uncertain" && <p role="alert">{t("downloadPause.uncertain")}</p>}
      {change.isError && !flow.data && <p role="alert">{t("downloadPause.reviewRequired")}</p>}
      <Button variant="ghost" disabled={read.isFetching || flow.data?.stage === "pending"} onClick={() => void refresh()}>{t("downloadPause.refresh")}</Button>
    </div>}
  </div>;
}
