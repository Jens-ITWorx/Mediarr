import { useLayoutEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { createRequestId } from "../lib/request-id.js";
import { formatBytes, formatDateTime } from "../lib/format.js";
import { prepareRecentFormatRequest, readRecentFormatTest, recentFormatDraftKey, type RecentFormatDraft, type RecentFormatRequest } from "../lib/recent-format-test.js";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState } from "./ui/index.js";

export function RecentFormatTest({ draft, disabled }: { draft: RecentFormatDraft; disabled: boolean }) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined), signature = recentFormatDraftKey(draft);
  if (session.isError) return <QueryErrorState error={session.error} onRetry={() => void session.refetch()} code="RECENT-FORMAT-SESSION" />;
  if (session.isPending) return <p role="status">{t("recentFormat.loadingSession")}</p>;
  if (!scope || session.data?.user.role !== "admin") return <p className="text-meta text-ink-3">{t("recentFormat.adminOnly")}</p>;
  if (signature === null || !prepareRecentFormatRequest(draft, "00000000-0000-4000-8000-000000000001")) return <p role="alert" className="text-meta">{t("recentFormat.invalidDraft")}</p>;
  return <ScopedRecentFormatTest key={JSON.stringify([...scope, "admin", signature])} draft={draft} scope={scope} signature={signature} disabled={disabled} />;
}
function ScopedRecentFormatTest({ draft, scope, signature, disabled }: { draft: RecentFormatDraft; scope: readonly [string, boolean]; signature: string; disabled: boolean }) {
  const qc = useQueryClient(), [request, setRequest] = useState<RecentFormatRequest | null>(null);
  const alive = useRef(true), started = useRef(new Set<string>()), claimed = useRef<string | null>(null), latestRequest = useRef<string | null>(null), latest = useRef(signature); latest.current = signature;
  const key = ["recent-format-test", ...scope, "admin", signature, request?.requestId ?? null] as const;
  useLayoutEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const current = () => alive.current && latest.current === signature && isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const query = useQuery({ queryKey: key, enabled: request !== null, retry: false, gcTime: 0, staleTime: Infinity, refetchOnMount: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
    queryFn: async ({ signal }) => {
      const ticket = request!;
      if (!current()) throw new Error(t("recentFormat.scopeChanged"));
      if (started.current.has(ticket.requestId)) throw new Error(t("recentFormat.explicitRerun"));
      started.current.add(ticket.requestId);
      try {
        const value = await api<unknown>("/policy/formats/test-recent", { method: "POST", body: JSON.stringify(ticket), signal });
        signal.throwIfAborted(); const result = readRecentFormatTest(value, ticket);
        if (!current() || !result) throw new Error(t("recentFormat.invalidResult"));
        return result;
      } finally { if (claimed.current === ticket.requestId) claimed.current = null; }
    },
  });
  const run = () => {
    if (!current() || disabled || claimed.current || query.isFetching) return;
    const next = prepareRecentFormatRequest(draft, createRequestId());
    if (!next) return;
    claimed.current = next.requestId; latestRequest.current = next.requestId; setRequest(next);
  };
  const stop = () => { const ticket = request; if (!ticket || latestRequest.current !== ticket.requestId) return; latestRequest.current = null; if (claimed.current === ticket.requestId) claimed.current = null; void qc.cancelQueries({ queryKey: key, exact: true }); setRequest(old => old?.requestId === ticket.requestId ? null : old); };
  const result = !disabled && current() && request !== null && latestRequest.current === request.requestId && query.isSuccess && !query.isFetching && !!qc.getQueryState(key) ? query.data : null;
  const booleanFact = (value: boolean | null) => t(value === null ? "recentFormat.unavailable" : value ? "recentFormat.yes" : "recentFormat.no");
  const buckets = result ? [
    { key: "matched", title: t("recentFormat.matchedExamples"), items: result.examples.matched },
    { key: "notMatched", title: t("recentFormat.notMatchedExamples"), items: result.examples.notMatched },
    { key: "unknown", title: t("recentFormat.unknownExamples"), items: result.examples.unknown },
    { key: "invalid", title: t("recentFormat.invalidExamples"), items: result.examples.invalid },
  ] : [];
  return <section aria-label={t("recentFormat.title")} className="mt-3 min-w-0 space-y-3 border-t border-rule pt-3">
    <div className="flex flex-wrap gap-2"><Button disabled={disabled || query.isFetching} onClick={run}>{t("recentFormat.run")}</Button>{request && (query.isFetching || claimed.current !== null) && <Button onClick={stop}>{t("recentFormat.stop")}</Button>}</div>
    <p className="text-meta text-ink-3">{t("recentFormat.scope")}</p>
    {query.isFetching && <p role="status">{t("recentFormat.running")}</p>}
    {query.isError && request && <QueryErrorState error={query.error} onRetry={run} code="RECENT-FORMAT" />}
    {result && <>
      <p className="text-meta">{t("recentFormat.provenance", { examined: result.provenance.snapshotsExamined, limit: result.provenance.snapshotLimit })}</p>
      {result.provenance.unreadableSnapshots > 0 && <p role="status" className="text-meta text-ink-2">{t("recentFormat.unreadable", { count: result.provenance.unreadableSnapshots })}</p>}
      <p className="text-meta text-ink-3">{t(result.provenance.historyComplete ? "recentFormat.historyExhausted" : "recentFormat.windowBounded")}</p>
      {result.counts.insufficientHistory && <p className="text-meta">{t("recentFormat.fewer")}</p>}
      <h3 className="text-ui font-medium">{t("recentFormat.evidenceHeading")}</h3>
      <dl className="grid min-w-0 gap-2 text-meta sm:grid-cols-2 lg:grid-cols-3">
        {[
          [t("recentFormat.observations"), result.counts.observationsScanned], [t("recentFormat.unique"), result.counts.uniqueCandidates], [t("recentFormat.duplicates"), result.counts.duplicateObservations],
          [t("recentFormat.matched"), result.counts.matched], [t("recentFormat.notMatched"), result.counts.notMatched], [t("recentFormat.unknown"), result.counts.unknown], [t("recentFormat.invalid"), result.counts.invalid], [t("recentFormat.outOfScope"), result.counts.outOfScope],
        ].map(([label, value]) => <div key={String(label)} className="rounded-control border border-rule p-2"><dt className="text-ink-3">{label}</dt><dd className="text-ui">{value}</dd></div>)}
      </dl>
      <h3 className="text-ui font-medium">{t("recentFormat.canonicalHeading")}</h3>
      <p className="text-meta">{t(result.provenance.canonicalSpecVersion === "legacy" ? "recentFormat.legacyVersion" : "recentFormat.expressionVersion")}</p>
      <dl className="grid min-w-0 gap-2 text-meta sm:grid-cols-3">{[
        [t("recentFormat.evaluated"), result.counts.evaluated], [t("recentFormat.canonicalMatched"), result.counts.canonicalMatched], [t("recentFormat.canonicalNotMatched"), result.counts.canonicalNotMatched],
      ].map(([label, value]) => <div key={String(label)} className="rounded-control border border-rule p-2"><dt className="text-ink-3">{label}</dt><dd className="text-ui">{value}</dd></div>)}</dl>
      {result.provenance.legacyMissingFacts && <p role="status" className="text-meta text-ink-2">{t("recentFormat.legacyMissingFacts")}</p>}
      {result.counts.observationsScanned === 0 && <p role="status">{t("recentFormat.empty")}</p>}
      <p className="text-meta text-ink-3">{t("recentFormat.evidence")}</p>
      <div className="grid min-w-0 gap-3 lg:grid-cols-2">{buckets.map(bucket => <section key={bucket.key} aria-label={bucket.title} className="min-w-0 space-y-2 rounded-control border border-rule p-2">
        <h4 className="text-ui font-medium">{bucket.title}</h4>
        {bucket.items.length === 0 ? <p className="text-meta text-ink-3">{t("recentFormat.noExamples")}</p> : <div role="region" aria-label={bucket.title} tabIndex={0} className="max-h-80 overflow-y-auto"><ol className="space-y-3">{bucket.items.map(example => <li key={example.id} className="min-w-0 break-words text-meta">
          <p className="font-medium">{example.title}</p>
          {example.titleTruncated && <p className="text-ink-3">{t("recentFormat.truncated")}</p>}
          <p>{t("recentFormat.canonicalMatchFact", { value: booleanFact(example.canonicalMatched) })}</p>
          <p>{t("recentFormat.canonicalValidFact", { value: booleanFact(example.canonicalValid) })}</p>
          <p>{t(example.evidenceComplete ? "recentFormat.evidenceComplete" : "recentFormat.evidenceIncomplete")}</p>
          {example.unknownReason && <p className="text-ink-3">{t(`recentFormat.reason.${example.unknownReason}`)}</p>}
          <p>{t("recentFormat.recorded", { at: formatDateTime(example.recordedAt) })}</p>
          <p>{t("recentFormat.domain", { domain: example.domain ?? t("recentFormat.domainUnknown") })}</p>
          <p>{t("recentFormat.size", { size: example.sizeBytes === null ? t("recentFormat.sizeUnknown") : formatBytes(example.sizeBytes) })}</p>
        </li>)}</ol></div>}
      </section>)}</div>
    </>}
  </section>;
}
