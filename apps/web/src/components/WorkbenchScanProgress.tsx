import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { isCurrentMixedReadScope } from "../auth.js";
import { api } from "../lib/api.js";
import { handOverJob, isTerminalJobStatus, reclaimJob } from "../lib/background-jobs.js";
import { readWorkbenchScan, workbenchScanId, workbenchScanPoll, type WorkbenchScanSnapshot } from "../lib/workbench-scan.js";
import { statusLabel } from "../lib/status-catalog.js";
import { t } from "../i18n/messages.js";
import type { Candidate } from "../pages/WorkbenchPage.js";
import { Button, QueryErrorState, StateChip } from "./ui/index.js";

export function WorkbenchScanProgress({ jobId, scope, onJobId, onResults, onForget, reviewGeneration }: {
  jobId: string; scope: readonly [string, boolean]; onJobId: (id: string) => void;
  onResults: (candidates: Candidate[], incomplete: boolean) => void; onForget: () => void;
  reviewGeneration: () => number;
}) {
  const qc = useQueryClient(), latest = useRef<string | undefined>(undefined), forgotten = useRef(false);
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const query = useQuery<WorkbenchScanSnapshot>({ queryKey: ["workbench-scan", ...scope, "admin", jobId], retry: false, gcTime: 0, refetchInterval: workbenchScanPoll,
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error(t("workbenchScan.invalid"));
      const value = readWorkbenchScan(await api<unknown>(`/workbench/scans/${jobId}`, { signal }), jobId);
      signal.throwIfAborted(); if (!current() || !value) throw new Error(t("workbenchScan.invalid")); return value;
    },
  });
  const data = query.isSuccess ? query.data : undefined, active = data?.status === "queued" || data?.status === "running";
  latest.current = data?.status;
  useEffect(() => {
    reclaimJob(jobId);
    return () => {
      if (!forgotten.current && !isTerminalJobStatus(latest.current) && isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin")
        handOverJob({ jobId, actor: scope[0], label: "workbench.scan", refreshKeys: ["workbench-scan"] });
    };
  }, [jobId, qc, scope]);
  const cancel = useMutation({ mutationFn: async () => { if (!current() || !active || query.isFetching) throw new Error(t("workbenchScan.invalid")); await api(`/workbench/scans/${jobId}/cancel`, { method: "POST" }); }, onSettled: () => void query.refetch() });
  const retry = useMutation({ onMutate: reviewGeneration, mutationFn: async () => {
    if (!current() || !data || !isTerminalJobStatus(data.status) || query.isFetching) throw new Error(t("workbenchScan.invalid"));
    const result = await api<{ jobId: unknown }>(`/workbench/scans/${jobId}/retry`, { method: "POST" });
    if (!current() || !workbenchScanId(result.jobId)) throw new Error(t("workbenchScan.invalid")); return result.jobId;
  }, onSuccess: (id, _variables, startedAt) => {
    if (!current()) return;
    if (reviewGeneration() === startedAt) onJobId(id);
    else handOverJob({ jobId: id, actor: scope[0], label: "workbench.scan", refreshKeys: ["workbench-scan"] });
  } });
  const results = useMutation({ onMutate: reviewGeneration, mutationFn: async () => {
    if (!current() || !data || !isTerminalJobStatus(data.status) || query.isFetching) throw new Error(t("workbenchScan.invalid"));
    const value = readWorkbenchScan(await api<unknown>(`/workbench/scans/${jobId}?includeResults=true`), jobId, true);
    if (!current() || !value) throw new Error(t("workbenchScan.invalid")); return value;
  }, onSuccess: (value, _variables, startedAt) => { if (current() && reviewGeneration() === startedAt) onResults(value.candidates, value.incomplete); } });
  const busy = cancel.isPending || retry.isPending || results.isPending;
  return <section aria-label={t("workbenchScan.title")} className="rounded-panel border border-rule p-3 text-ui">
    <h2 className="font-medium">{t("workbenchScan.title")}</h2>
    <p className="mt-1 text-meta text-ink-3">{t("workbenchScan.background")}</p>
    {query.isError ? <QueryErrorState error={query.error} code="WORKBENCH-SCAN" onRetry={() => void query.refetch()} /> : !data ? <p role="status">{t("common.loading")}</p> : <>
      <p role="status" className="mt-2"><StateChip tone={data.status === "succeeded" ? "success" : data.status === "failed" ? "danger" : "neutral"}>{statusLabel(data.status)}</StateChip>{" "}{t("workbenchScan.progress", { scanned: data.scanned, total: data.scanned + data.remaining })}</p>
      <progress className="mt-2 w-full" value={data.scanned} max={data.scanned + data.remaining} aria-label={t("workbenchScan.progress", { scanned: data.scanned, total: data.scanned + data.remaining })} />
      {!active && data.incomplete && <p role="note" className="mt-2 text-warning">{t(data.stoppedReason === "budget" ? "workbenchScan.budget" : "workbenchScan.partial", { remaining: data.remaining })}</p>}
      <div className="mt-2 flex flex-wrap gap-2">
        {active && <Button disabled={busy || query.isFetching} onClick={() => cancel.mutate()}>{t(cancel.isPending ? "workbenchScan.cancelling" : "workbenchScan.cancel")}</Button>}
        {isTerminalJobStatus(data.status) && <><Button disabled={busy || query.isFetching} onClick={() => results.mutate()}>{t(results.isPending ? "workbenchScan.loadingResults" : "workbenchScan.loadResults")}</Button><Button variant="ghost" disabled={busy || query.isFetching} onClick={() => retry.mutate()}>{t(retry.isPending ? "workbenchScan.restarting" : "workbenchScan.retry")}</Button></>}
      </div>
    </>}
    {(cancel.isError || retry.isError || results.isError) && <p role="alert" className="mt-2 text-danger">{t("workbenchScan.actionFailed")}</p>}
    <div className="mt-2 flex flex-wrap items-center gap-3"><Button variant="ghost" disabled={busy || query.isFetching} onClick={() => void query.refetch()}>{t("workbenchScan.refresh")}</Button><Link to="/activity" className="text-meta text-accent underline">{t("workbenchScan.activity")}</Link><Button variant="ghost" disabled={busy} onClick={() => { forgotten.current = true; reclaimJob(jobId); onForget(); }}>{t("workbenchScan.forget")}</Button></div>
  </section>;
}
