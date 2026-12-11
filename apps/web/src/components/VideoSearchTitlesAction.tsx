import { useEffect, useId, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { isCurrentLibraryAdmin, requireLibraryBatchAuthority } from "../lib/library-batch-authority.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { createRequestId } from "../lib/request-id.js";
import { readVideoSearchTitles, readVideoSearchTitlesTarget, readVideoSearchTitleReceipt, settleVideoSearchTitlesFlow, videoSearchTitleRequest, type VideoSearchTitlesFlow as Flow, type VideoSearchTitlesTarget } from "../lib/video-search-titles.js";
import { t } from "../i18n/messages.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { Button, QueryErrorState, TextInput } from "./ui/index.js";

export function VideoSearchTitlesAction({ target }: { target: VideoSearchTitlesTarget }) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined), validated = readVideoSearchTitlesTarget(target);
  if (!scope || session.data?.user.role !== "admin" || !validated) return null;
  return <ScopedVideoSearchTitlesAction key={JSON.stringify([validated.kind, validated.id, ...scope, "admin"])} target={validated} scope={scope} />;
}
function ScopedVideoSearchTitlesAction({ target, scope }: { target: VideoSearchTitlesTarget; scope: readonly [string, boolean] }) {
  const qc = useQueryClient(), inputId = useId(), alive = useRef(true);
  const [open, setOpen] = useState(false), [title, setTitle] = useState(""), [reviewedRevision, setReviewedRevision] = useState<string | null>(null), [resolutionRevision, setResolutionRevision] = useState<string | null>(null), [saved, setSaved] = useState(false);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const key = ["video-search-titles", target.kind, target.id, ...scope, "admin"], flowKey = ["video-search-titles-flow", target.kind, target.id, ...scope, "admin"];
  const path = `/library/${target.kind}/${encodeURIComponent(target.id)}/search-titles`, current = () => isCurrentLibraryAdmin(qc, scope);
  const observe = useObserveMode({ enabled: open });
  const flow = useQuery<Flow>({ queryKey: flowKey, queryFn: async () => null, enabled: false, initialData: null, staleTime: Infinity, gcTime: Infinity });
  const read = useQuery({ queryKey: key, enabled: open, retry: false, staleTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false,
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error(t("videoSearchTitles.invalidEvidence"));
      const value = readVideoSearchTitles(await api<unknown>(path, { signal }), target);
      if (!current()) throw new Error(t("videoSearchTitles.invalidEvidence"));
      return value;
    },
  });
  const settle = (operationId: string, next: Flow) => qc.setQueryData<Flow>(flowKey, previous => settleVideoSearchTitlesFlow(previous, operationId, next));
  const save = useMutation({ retry: false,
    mutationFn: async ({ operationId, revision, draft }: { operationId: string; revision: string; draft: string }) => {
      requireLibraryBatchAuthority(qc, scope, true);
      const state = qc.getQueryState(key), snapshot = state?.status === "success" ? readVideoSearchTitles(state.data, target) : null;
      if (!alive.current || !snapshot || state?.fetchStatus !== "idle" || state.isInvalidated || snapshot.revision !== revision || reviewedRevision !== revision || qc.getQueryData<Flow>(flowKey)) throw new Error(t("videoSearchTitles.reviewRequired"));
      const request = videoSearchTitleRequest(snapshot, draft);
      qc.setQueryData<Flow>(flowKey, (): Flow => ({ operationId, stage: "pending" }));
      try { return readVideoSearchTitleReceipt(await api<unknown>(path, { method: "POST", body: JSON.stringify(request) }), target, request, snapshot); }
      catch (error) { settle(operationId, { operationId, stage: "uncertain" }); throw error; }
    },
    onSuccess: (receipt, variables) => {
      settle(variables.operationId, null);
      if (!alive.current || !current()) return;
      qc.setQueryData(key, receipt.snapshot); setTitle(""); setReviewedRevision(null); setResolutionRevision(null); setSaved(true);
    },
  });
  const evidence = read.isSuccess && !read.isFetching ? read.data : null;
  let draftError: string | null = null;
  if (title && evidence) { try { videoSearchTitleRequest(evidence, title); } catch (error) { draftError = error instanceof Error ? error.message : t("videoSearchTitles.invalidTitle"); } }
  const blocked = !observe.mutationsAllowed, pending = flow.data?.stage === "pending";
  const canReview = evidence && !pending && (flow.data?.stage !== "uncertain" || resolutionRevision === evidence.revision);
  const refresh = async () => {
    if (!current() || pending) return;
    setReviewedRevision(null); setResolutionRevision(null); setSaved(false);
    const result = await read.refetch();
    if (alive.current && current() && result.isSuccess && result.data) setResolutionRevision(result.data.revision);
  };
  const review = (checked: boolean) => {
    if (!current() || !evidence || !canReview) return;
    if (checked && flow.data?.stage === "uncertain") settle(flow.data.operationId, null);
    setReviewedRevision(checked ? evidence.revision : null);
  };
  return <>
    <Button variant="ghost" aria-haspopup="dialog" onClick={() => { setReviewedRevision(null); setResolutionRevision(null); setSaved(false); setOpen(true); }}>{t("videoSearchTitles.open")}</Button>
    {open && createPortal(<WorkspaceDialog open={open} onClose={() => setOpen(false)} title={t("videoSearchTitles.title")} description={t("videoSearchTitles.description")} width="lg" closeDisabled={pending}>
      <div className="space-y-4 p-4">
        {read.isPending || read.isFetching ? <p role="status">{t("videoSearchTitles.loading")}</p> : read.isError ? <QueryErrorState error={read.error} onRetry={() => void refresh()} code="VIDEO-SEARCH-TITLES" /> : evidence && <>
          <p className="break-words"><strong>{t("videoSearchTitles.canonical")}</strong> {evidence.canonicalTitle}</p>
          <h3 className="font-medium">{t("videoSearchTitles.existing")}</h3>
          {evidence.aliases.length ? <ul tabIndex={0} aria-label={t("videoSearchTitles.existing")} className="max-h-60 space-y-2 overflow-y-auto focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">{evidence.aliases.map(alias => <li key={alias.id} className="break-words"><span>{alias.title}</span><span className="block text-meta text-ink-3">{t(`videoSearchTitles.type.${alias.type}`)}{alias.language ? ` / ${alias.language}` : ""}{alias.region ? ` / ${alias.region}` : ""}</span></li>)}</ul> : <p className="text-ink-3">{t("videoSearchTitles.empty")}</p>}
          {(evidence.hasMore || evidence.aliases.length >= 20) && <p role="status">{t("videoSearchTitles.capacity")}</p>}
          <label htmlFor={inputId} className="block text-ui font-medium">{t("videoSearchTitles.input")}</label>
          <TextInput id={inputId} value={title} maxLength={200} disabled={pending} onChange={event => { setTitle(event.target.value); setSaved(false); }} />
          {draftError && <p role="alert" className="text-meta text-warning">{draftError}</p>}
          <label className="flex items-start gap-2 text-meta"><input type="checkbox" checked={reviewedRevision === evidence.revision} disabled={!canReview} onChange={event => review(event.target.checked)} /><span>{t("videoSearchTitles.review")}</span></label>
          <Button variant="primary" disabled={blocked || !title || Boolean(draftError) || pending || Boolean(flow.data) || reviewedRevision !== evidence.revision} onClick={() => save.mutate({ operationId: createRequestId(), revision: evidence.revision, draft: title })}>{t("videoSearchTitles.add")}</Button>
        </>}
        {blocked && <p className="text-meta">{t("videoSearchTitles.observeBlocked")}</p>}
        {pending && <p role="status">{t("videoSearchTitles.pending")}</p>}
        {flow.data?.stage === "uncertain" && <p role="alert">{t("videoSearchTitles.uncertain")}</p>}
        {save.isError && !flow.data && <p role="alert">{t("videoSearchTitles.reviewRequired")}</p>}
        {saved && <p role="status">{t("videoSearchTitles.saved")}</p>}
        <Button variant="ghost" disabled={read.isFetching || pending} onClick={() => void refresh()}>{t("videoSearchTitles.refresh")}</Button>
      </div>
    </WorkspaceDialog>, document.body)}
  </>;
}
