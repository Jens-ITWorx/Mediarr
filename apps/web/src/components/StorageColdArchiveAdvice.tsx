import { useId, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { readColdArchiveAdvice, type ColdArchiveAdvice } from "../lib/cold-archive.js";
import { formatBytes, formatDateTime } from "../lib/format.js";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState, SelectInput } from "./ui/index.js";
import { MoveRootFolder } from "./MoveRootFolder.js";

export function StorageColdArchiveAdvice() {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope || session.data?.user.role !== "admin") return null;
  return <ScopedColdArchive key={JSON.stringify(scope)} scope={scope} />;
}
function ScopedColdArchive({ scope }: { scope: readonly [string, boolean] }) {
  const label = useId(), qc = useQueryClient(), [domain, setDomain] = useState<"movie" | "series">("movie"), [after, setAfter] = useState<string | null>(null), [requested, setRequested] = useState(false);
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === "admin";
  const query = useQuery({ queryKey: ["cold-archive-advice", ...scope, "admin", domain, after], enabled: requested, retry: false, gcTime: 0, refetchOnWindowFocus: false,
    queryFn: async ({ signal }) => {
      if (!current()) throw new Error(t("coldArchive.invalid"));
      const params = new URLSearchParams({ domain, limit: "25", ...(after ? { after } : {}) });
      const result = readColdArchiveAdvice(await api<unknown>(`/storage/cold-archive/proposals?${params}`, { signal }), domain);
      signal.throwIfAborted(); if (!current() || !result) throw new Error(t("coldArchive.invalid")); return result;
    },
  });
  return <details className="mt-4 border-t border-rule pt-3">
    <summary className="min-h-11 cursor-pointer text-ui font-medium md:min-h-0">{t("coldArchive.title")}</summary>
    <p className="mt-2 text-ui text-ink-3">{t("coldArchive.intro")}</p>
    <div className="mt-3 flex flex-wrap items-end gap-3"><label className="text-meta" htmlFor={label}>{t("coldArchive.domain")}<SelectInput id={label} value={domain} disabled={query.isFetching} onChange={event => { setDomain(event.target.value === "series" ? "series" : "movie"); setAfter(null); setRequested(false); }}><option value="movie">{t("wanted.domain.movie")}</option><option value="series">{t("wanted.domain.series")}</option></SelectInput></label><Button disabled={query.isFetching} onClick={() => { if (requested && after === null) void query.refetch(); else { setAfter(null); setRequested(true); } }}>{t(query.isFetching ? "coldArchive.loading" : "coldArchive.load")}</Button></div>
    {query.isFetching ? <p role="status" className="mt-3 text-meta">{t("coldArchive.loading")}</p> : query.isError ? <QueryErrorState error={query.error} onRetry={() => void query.refetch()} code="COLD-ARCHIVE" /> : requested && query.isSuccess ? <>
      <ColdArchiveResults data={query.data} domain={domain} />
      {query.data.nextCursor && <div className="mt-2"><Button variant="ghost" onClick={() => setAfter(query.data.nextCursor)}>{t("coldArchive.next")}</Button></div>}
    </> : null}
  </details>;
}
export function ColdArchiveResults({ data, domain }: { data: ColdArchiveAdvice; domain: "movie" | "series" }) {
  const labels = new Map(data.targets.map(target => [target.id, target.label]));
  return <div className="mt-3 grid gap-3 text-ui">
    <p role="status">{t("coldArchive.summary", { examined: data.examined, count: data.proposals.length })}</p>
    <p className="text-meta text-ink-3">{t("coldArchive.policy", { days: data.evidence.oldestPlayDays, hours: data.evidence.maximumObservationAgeHours })}</p>
    {data.incomplete && <p role="note" className="text-meta text-warning">{t("coldArchive.incomplete")}</p>}
    {data.targets.length === 0 && <p role="note" className="text-meta text-warning">{t("coldArchive.noTargets")}</p>}
    <p className="text-meta text-ink-3">{t("coldArchive.skipped", { target: data.skipped.noColdTarget, files: data.skipped.incompleteFiles, current: data.skipped.currentFileUnknown, play: data.skipped.playbackUnknownOrRecent, torrent: data.skipped.torrentOrOwnershipUnknown })}</p>
    {data.proposals.length === 0 ? <p>{t("coldArchive.empty")}</p> : <ul className="divide-y divide-rule">{data.proposals.map(row => <li key={row.resourceRef} className="grid min-w-0 gap-2 py-3">
      <p className="break-words font-medium">{row.title}</p>
      <p className="text-meta">{t("coldArchive.files", { count: row.fileCount, size: formatBytes(row.bytes) })}</p>
      <p className="text-meta text-ink-3">{t("coldArchive.lastPlay", { at: formatDateTime(row.lastReportedPlayAt) })}</p>
      <p className="text-meta">{t("coldArchive.targets", { names: row.targetRootFolderIds.map(id => labels.get(id) ?? id).join(", ") })}</p>
      <p className="text-meta text-ink-3">{t("coldArchive.reviewHint", { action: t("rootMovePolicy.set") })}</p>
      <div><MoveRootFolder resourceRef={row.resourceRef} domain={domain} title={row.title} /></div>
    </li>)}</ul>}
  </div>;
}
