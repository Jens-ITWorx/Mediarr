import type { VideoUpgradeHistoryPage } from "@mediarr/contracts";
import { useRef, useState } from "react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { readVideoUpgradeHistory, videoHistoryNextCursor, VIDEO_HISTORY_MAX_PAGES, type VideoHistoryKind } from "../lib/video-upgrade-history.js";
import { t } from "../i18n/messages.js";
import { Button, QueryErrorState } from "./ui/index.js";
import { RecordedUpgradeFacts } from "./RecordedUpgradeFacts.js";
export function VideoUpgradeHistory({ kind, id }: { kind: VideoHistoryKind; id: string }) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined), role = session.data?.user.role;
  if (session.isError) return <QueryErrorState error={session.error} onRetry={() => void session.refetch()} code="VIDEO-HISTORY-SESSION" />;
  if (!scope || !role) return <p role="status">{t("recordedUpgrade.loading")}</p>;
  return <ScopedHistory key={JSON.stringify([kind, id, ...scope, role])} kind={kind} id={id} scope={scope} role={role} />;
}
function ScopedHistory({ kind, id, scope, role }: { kind: VideoHistoryKind; id: string; scope: readonly [string, boolean]; role: string }) {
  const qc = useQueryClient(), [open, setOpen] = useState(false), key = ["video-upgrade-history", kind, id, ...scope, role];
  const chain = useRef<VideoUpgradeHistoryPage[]>([]);
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === role;
  const query = useInfiniteQuery({ queryKey: key, enabled: open, initialPageParam: null as string | null, maxPages: VIDEO_HISTORY_MAX_PAGES,
    queryFn: async ({ signal, pageParam }) => {
      if (!current()) throw new Error(t("recordedUpgrade.invalid"));
      const params = new URLSearchParams({ limit: "25" }); if (pageParam !== null) params.set("cursor", pageParam);
      const value = await api<unknown>(`/library/${kind}/${encodeURIComponent(id)}/upgrade-history?${params}`, { signal }); signal.throwIfAborted();
      const page = readVideoUpgradeHistory(value, kind, id, pageParam);
      if (!current()) throw new Error(t("recordedUpgrade.invalid"));
      const index = pageParam === null ? -1 : chain.current.findIndex(old => old.nextCursor === pageParam);
      if (pageParam !== null && index < 0) throw new Error(t("recordedUpgrade.invalid"));
      const prior = index < 0 ? [] : chain.current.slice(0, index + 1);
      videoHistoryNextCursor(page, [...prior, page]);
      chain.current = [...prior, page].slice(-VIDEO_HISTORY_MAX_PAGES);
      return page;
    }, getNextPageParam: page => page.nextCursor ?? undefined, retry: false, staleTime: 0, gcTime: 0, refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  const pages = query.data?.pages ?? [], entries = pages.flatMap(page => page.entries), complete = pages.length > 0 && pages[pages.length - 1]!.complete;
  const restart = () => { if (current()) void qc.resetQueries({ queryKey: key, exact: true }); };
  return <details className="mt-4 min-w-0 rounded-control border border-rule p-3" onToggle={event => { const next = event.currentTarget.open; setOpen(next); if (!next) void qc.cancelQueries({ queryKey: key, exact: true }); }}>
    <summary className="cursor-pointer text-ui font-medium">{t("recordedUpgrade.historyTitle")}</summary>
    <div className="mt-3 space-y-3"><p className="text-meta text-ink-3">{t("recordedUpgrade.coverage")}</p>
      <Button variant="ghost" disabled={query.isFetching} onClick={restart}>{t("recordedUpgrade.restart")}</Button>
      {query.isError ? <QueryErrorState error={query.error} onRetry={restart} code="VIDEO-UPGRADE-HISTORY" /> : !open || !query.isSuccess || query.isRefetching ? <p role="status">{t("recordedUpgrade.loading")}</p> : <>
        <p role="status" className="text-meta">{t("recordedUpgrade.loadedEntries", { count: entries.length })}</p>
        {entries.length === 0 ? <p className="text-meta">{t(complete ? "recordedUpgrade.emptyHistory" : "recordedUpgrade.emptyHistoryPending")}</p> : <div role="region" aria-label={t("recordedUpgrade.historyTitle")} tabIndex={0} className="max-h-96 min-w-0 overflow-y-auto"><ol className="divide-y divide-rule">{entries.map(entry => <li key={entry.id} className="py-3"><RecordedUpgradeFacts entry={entry} /></li>)}</ol></div>}
        <p className="text-meta text-ink-3">{t(complete ? "recordedUpgrade.completeHistory" : "recordedUpgrade.moreHistory")}</p>
        {pages[0]?.cursor !== null && pages.length > 0 && <p className="text-meta text-ink-3">{t("recordedUpgrade.windowed")}</p>}
        {!complete && <Button disabled={query.isFetching} onClick={() => void query.fetchNextPage()}>{t(query.isFetchingNextPage ? "recordedUpgrade.loading" : "recordedUpgrade.loadMore")}</Button>}
      </>}
    </div>
  </details>;
}
