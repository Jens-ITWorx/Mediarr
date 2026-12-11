import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { readPushJobRetryPreview } from "../lib/push-job-retry.js";
import { jobTypeLabel } from "../lib/held-back.js";
import { statusLabel } from "../lib/status-catalog.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { JobFeedback } from "./JobFeedback.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { Button, QueryErrorState } from "./ui/index.js";

export function PushJobRetryPrompt({ jobId, onClose }: { jobId: string; onClose: () => void }) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return <WorkspaceDialog open title={t("pushRetry.title")} description={t("pushRetry.adminRequired")} onClose={onClose} footer={<Button onClick={onClose}>{t("workspaceDialog.close")}</Button>}><p className="text-meta text-ink-3">{t("pushRetry.noAction")}</p></WorkspaceDialog>;
  return <ScopedPushRetry key={JSON.stringify([jobId, ...scope])} jobId={jobId} scope={scope} onClose={onClose} />;
}
function ScopedPushRetry({ jobId, scope, onClose }: { jobId: string; scope: readonly [string, boolean]; onClose: () => void }) {
  const qc = useQueryClient(), mode = useObserveMode(), [started, setStarted] = useState(false), [unknownOutcome, setUnknownOutcome] = useState(false);
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const key = ["push-job-retry-preview", ...scope, "admin", jobId], path = `/push/jobs/${encodeURIComponent(jobId)}`;
  const query = useQuery({ queryKey: key, enabled: !started && !unknownOutcome, retry: false, gcTime: 0, refetchOnWindowFocus: "always", refetchInterval: started || unknownOutcome ? false : 30_000, queryFn: async ({ signal }) => {
    if (!current()) throw new Error(); const result = readPushJobRetryPreview(await api<unknown>(`${path}/retry-preview`, { signal }), jobId);
    signal.throwIfAborted(); if (!current() || !result) throw new Error(); return result;
  } });
  const view = query.isSuccess && !query.isFetching ? query.data : null;
  const ready = Boolean(view?.retryAllowed && view.reviewToken && view.expiresAt && Date.parse(view.expiresAt) > Date.now() && mode.mutationsAllowed && !started && !unknownOutcome);
  const retry = useMutation({ mutationFn: async () => {
    if (!ready || !view?.reviewToken || !current()) throw new Error();
    const result = await api<{ jobId?: unknown; status?: unknown }>(`${path}/retry`, { method: "POST", body: JSON.stringify({ reviewToken: view.reviewToken }) });
    if (!current() || result.jobId !== jobId || result.status !== "queued") throw new Error(); return result;
  }, onSuccess: () => { if (current()) { qc.setQueryData(["job-feedback", jobId], { status: "queued", phase: null, error: null }); setStarted(true); void qc.invalidateQueries({ queryKey: ["activity"] }); } }, onError: error => {
    if (!current()) return;
    // Only a concrete pre-effect refusal permits another explicit preview/attempt.
    const reason = error instanceof ApiRequestError ? error.apiError.details?.reason : null;
    if (error instanceof ApiRequestError && !["REQUEST_OUTCOME_UNKNOWN", "REQUEST_ALREADY_COMPLETED", "IDEMPOTENCY_CONFLICT"].includes(String(reason)) && ([400, 401, 403, 404, 409].includes(error.status) || error.status === 503 && error.apiError.code === "EFFECT_DENIED")) void query.refetch();
    else setUnknownOutcome(true);
  } });
  return <WorkspaceDialog open width="lg" title={t("pushRetry.title")} description={t("pushRetry.body")} onClose={onClose} closeDisabled={retry.isPending} footer={<div className="flex flex-wrap justify-end gap-2"><Button variant="secondary" disabled={retry.isPending} onClick={onClose}>{t("workspaceDialog.close")}</Button>{!started && !unknownOutcome && <Button disabled={!ready || retry.isPending} onClick={() => retry.mutate()}>{t(retry.isPending ? "pushRetry.retrying" : "pushRetry.confirm")}</Button>}</div>}>
    {query.isFetching && <p role="status">{t("common.loading")}</p>}
    {query.isError && <QueryErrorState error={null} code="PUSH-JOB-RETRY" onRetry={() => void query.refetch()} />}
    {view && <><p className="text-ui font-medium">{jobTypeLabel(view.type)} · {statusLabel(view.status)}</p><p className="mt-2 text-meta text-ink-3">{t(`pushRetry.reason.${view.reason}`)}</p></>}
    {!mode.mutationsAllowed && !started && <p className="mt-2 text-meta text-warning">{t("pushRetry.modeBlocked")}</p>}
    {retry.isError && <p role="alert" className="mt-2 text-danger">{t(unknownOutcome ? "pushRetry.unknownOutcome" : "pushRetry.failed")}</p>}
    {started && <JobFeedback jobId={jobId} refreshKey="activity" label={view ? jobTypeLabel(view.type) : t("pushRetry.task")} />}
    {unknownOutcome && <Link to="/activity" className="mt-2 inline-flex min-h-11 items-center text-ui underline" onClick={onClose}>{t("nav.activity")}</Link>}
    <p className="mt-3 text-meta text-ink-3">{t("pushRetry.noAction")}</p>
  </WorkspaceDialog>;
}
