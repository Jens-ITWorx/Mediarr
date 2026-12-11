import type { VideoRecentUpgradesPage } from "@mediarr/contracts";
import { useEffect, useRef, useState } from "react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { useDebouncedValue } from "../lib/library-list.js";
import { formatDateTime } from "../lib/format.js";
import { readVideoRecentUpgrades, videoRecentUpgradesNextCursor, VIDEO_HISTORY_MAX_PAGES, type VideoHistoryKind } from "../lib/video-upgrade-history.js";
import { t } from "../i18n/messages.js";
import { Button, PageHeader, PosterCard, PosterGrid, QueryErrorState, SelectInput, TextInput } from "./ui/index.js";
import { RecordedUpgradeFacts } from "./RecordedUpgradeFacts.js";
interface Props { libraryFiltersSaved?: boolean; kind: VideoHistoryKind; q: string; days: 7 | 30; onQueryChange: (value: string) => void; onDaysChange: (days: 7 | 30) => void; onReturn: () => void }
export function RecentVideoUpgrades(props: Props) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined), role = session.data?.user.role;
  if (session.isError) return <QueryErrorState error={session.error} onRetry={() => void session.refetch()} code="RECENT-UPGRADE-SESSION" />;
  if (!scope || !role) return <p role="status">{t("recordedUpgrade.loading")}</p>;
  return <ScopedRecentUpgrades key={JSON.stringify([props.kind, ...scope, role])} {...props} scope={scope} role={role} />;
}
function ScopedRecentUpgrades({ kind, q, days, onQueryChange, onDaysChange, onReturn, scope, role, libraryFiltersSaved }: Props & { scope: readonly [string, boolean]; role: string }) {
  const qc = useQueryClient(), [typed, setTyped] = useState(q), latest = useRef({ q, days }); latest.current = { q, days };
  useEffect(() => setTyped(q), [q]);
  const debounced = useDebouncedValue(typed.trim().slice(0, 200), 300), key = ["video-recent-upgrades", kind, debounced, days, ...scope, role];
  const chain = useRef<{ key: string; pages: VideoRecentUpgradesPage[] }>({ key: "", pages: [] });
  const contextKey = JSON.stringify([kind, debounced, days]);
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === role;
  useEffect(() => () => { void qc.cancelQueries({ queryKey: key, exact: true }); }, [kind, q, debounced, days, qc]);
  const query = useInfiniteQuery({ queryKey: key, enabled: debounced === q, initialPageParam: null as string | null, maxPages: VIDEO_HISTORY_MAX_PAGES,
    queryFn: async ({ signal, pageParam }) => {
      if (!current() || latest.current.q !== debounced || latest.current.days !== days) throw new Error(t("recordedUpgrade.invalid"));
      const params = new URLSearchParams({ kind, q: debounced, days: String(days), limit: "25" }); if (pageParam !== null) params.set("cursor", pageParam);
      const value = await api<unknown>(`/library/recent-upgrades?${params}`, { signal }); signal.throwIfAborted();
      const page = readVideoRecentUpgrades(value, kind, debounced, pageParam);
      if (!current() || latest.current.q !== debounced || latest.current.days !== days || Date.parse(page.window.asOf) - Date.parse(page.window.since) !== days * 86_400_000) throw new Error(t("recordedUpgrade.invalid"));
      const index = pageParam === null ? -1 : chain.current.key === contextKey ? chain.current.pages.findIndex(old => old.nextCursor === pageParam) : -1;
      if (pageParam !== null && index < 0) throw new Error(t("recordedUpgrade.invalid"));
      const prior = index < 0 ? [] : chain.current.pages.slice(0, index + 1);
      videoRecentUpgradesNextCursor(page, [...prior, page]);
      chain.current = { key: contextKey, pages: [...prior, page].slice(-VIDEO_HISTORY_MAX_PAGES) };
      return page;
    }, getNextPageParam: page => page.nextCursor ?? undefined, retry: false, staleTime: Infinity, gcTime: 0, refetchOnMount: "always", refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  const pages = query.data?.pages ?? [], items = pages.flatMap(page => page.items), complete = pages.length > 0 && pages[pages.length - 1]!.complete;
  const visible = current() && typed.trim().slice(0, 200) === q && debounced === q && query.isSuccess && !query.isRefetching;
  const restart = () => { if (current()) void qc.resetQueries({ queryKey: key, exact: true }); };
  return <div className="mx-auto max-w-6xl px-5 pb-16 md:px-8">
    <PageHeader title={t(kind === "movie" ? "nav.movies" : "nav.series")} subtitle={t("recordedUpgrade.recentTitle")} actions={<Button onClick={onReturn}>{t("recordedUpgrade.back")}</Button>} />
    {libraryFiltersSaved && <p className="mt-2 text-meta text-ink-2">{t("videoLibrary.savedForReturn")}</p>}
    <div className="my-4 flex flex-wrap items-end gap-3 border-y border-rule py-3">
      <label className="min-w-0 text-meta">{t("library.search.label")}<TextInput type="search" aria-label={t("library.search.label")} maxLength={200} value={typed} onChange={event => { void qc.cancelQueries({ queryKey: key, exact: true }); setTyped(event.target.value); onQueryChange(event.target.value.trim().slice(0, 200)); }} /></label>
      <label className="text-meta">{t("recordedUpgrade.period")}<SelectInput aria-label={t("recordedUpgrade.period")} value={String(days)} onChange={event => { const value = Number(event.target.value); if (value === 7 || value === 30) { void qc.cancelQueries({ queryKey: key, exact: true }); onDaysChange(value); } }}><option value="7">{t("recordedUpgrade.days7")}</option><option value="30">{t("recordedUpgrade.days30")}</option></SelectInput></label>
      <Button disabled={query.isFetching} onClick={restart}>{t("recordedUpgrade.restart")}</Button>
    </div>
    <p className="text-meta text-ink-3">{t("recordedUpgrade.recentCoverage")}</p>
    {query.isError ? <QueryErrorState error={query.error} onRetry={restart} code="VIDEO-RECENT-UPGRADES" /> : !visible ? <p role="status" className="my-4">{t("recordedUpgrade.loading")}</p> : <>
      {pages[0] && <p className="my-3 text-meta">{t("recordedUpgrade.pinnedWindow", { since: formatDateTime(pages[0].window.since), asOf: formatDateTime(pages[0].window.asOf) })}</p>}
      <p role="status" className="my-3 text-meta">{t("recordedUpgrade.loadedTitles", { count: items.length })}</p>
      {items.length === 0 ? <p className="my-5 text-ui text-ink-3">{t(complete ? "recordedUpgrade.emptyRecent" : "recordedUpgrade.emptyRecentPending")}</p> : <PosterGrid>{items.map(item => {
        const card = <PosterCard title={item.card.title} subtitle={item.card.year === null ? null : String(item.card.year)} posterUrl={item.card.posterUrl} dimmed={!item.card.monitored} />;
        return <article key={item.card.id} className="min-w-0 rounded-control border border-rule p-2">
          {kind === "movie" ? <Link to="/movie/$id" params={{ id: item.card.id }} className="block rounded-panel focus-visible:ring-2 focus-visible:ring-accent">{card}</Link> : <Link to="/series/$id" params={{ id: item.card.id }} className="block rounded-panel focus-visible:ring-2 focus-visible:ring-accent">{card}</Link>}
          <div className="mt-3"><RecordedUpgradeFacts entry={item.latestUpgrade} /></div>
        </article>;
      })}</PosterGrid>}
      <div className="mt-5 space-y-2"><p className="text-meta text-ink-3">{t(complete ? "recordedUpgrade.completeRecent" : "recordedUpgrade.moreRecent")}</p>
        {pages[0]?.cursor !== null && pages.length > 0 && <p className="text-meta text-ink-3">{t("recordedUpgrade.windowed")}</p>}
        {!complete && <Button disabled={query.isFetching} onClick={() => void query.fetchNextPage()}>{t(query.isFetchingNextPage ? "recordedUpgrade.loading" : "recordedUpgrade.loadMore")}</Button>}
      </div>
    </>}
  </div>;
}
