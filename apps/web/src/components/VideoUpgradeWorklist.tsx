import { useEffect, useState } from "react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { useDebouncedValue } from "../lib/library-list.js";
import { readVideoUpgradePage, videoUpgradeNextCursor, videoUpgradeQuality, videoUpgradeWindow, VIDEO_UPGRADE_MAX_PAGES } from "../lib/video-upgrade-worklist.js";
import { t } from "../i18n/messages.js";
import { Button, PageHeader, PosterCard, PosterGrid, QueryErrorState, StateChip, TextInput } from "./ui/index.js";

interface Props { libraryFiltersSaved?: boolean; kind: "movie" | "series"; q: string; onQueryChange: (q: string) => void; onReturn: () => void }
export function VideoUpgradeWorklist(props: Props) {
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined), role = session.data?.user.role;
  if (session.isError) return <QueryErrorState error={session.error} onRetry={() => void session.refetch()} code="VIDEO-UPGRADE-SESSION" />;
  if (!scope || !role) return <p role="status">{t("videoUpgrade.loading")}</p>;
  return <ScopedVideoUpgradeWorklist key={JSON.stringify([props.kind, ...scope, role])} {...props} scope={scope} role={role} />;
}
function ScopedVideoUpgradeWorklist({ kind, q, onQueryChange, onReturn, scope, role, libraryFiltersSaved }: Props & { scope: readonly [string, boolean]; role: string }) {
  const qc = useQueryClient(), [typed, setTyped] = useState(q);
  useEffect(() => setTyped(q), [q]);
  const debounced = useDebouncedValue(typed.trim().slice(0, 200), 300);
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === role;
  const key = ["video-upgrade-worklist", kind, debounced, ...scope, role];
  const query = useInfiniteQuery({ queryKey: key, enabled: debounced === q, initialPageParam: null as string | null, maxPages: VIDEO_UPGRADE_MAX_PAGES,
    queryFn: async ({ signal, pageParam }) => {
      if (!current()) throw new Error(t("videoUpgrade.invalidEvidence"));
      const params = new URLSearchParams({ kind, q: debounced, limit: "25" }); if (pageParam !== null) params.set("cursor", pageParam);
      const page = readVideoUpgradePage(await api<unknown>(`/library/upgrade-candidates?${params}`, { signal }), kind, debounced, pageParam);
      if (!current()) throw new Error(t("videoUpgrade.invalidEvidence"));
      return page;
    },
    getNextPageParam: videoUpgradeNextCursor,
    retry: false, staleTime: Infinity, refetchOnMount: "always", refetchOnWindowFocus: false, refetchOnReconnect: false,
  });
  const scan = videoUpgradeWindow(query.data?.pages ?? []), visible = debounced === q && query.isSuccess && !query.isRefetching;
  const restart = () => { if (current()) void qc.resetQueries({ queryKey: key, exact: true }); };
  return <div className="mx-auto max-w-6xl px-5 pb-16 md:px-8">
    <PageHeader title={t(kind === "movie" ? "nav.movies" : "nav.series")} subtitle={t("videoUpgrade.description")} actions={<Button onClick={onReturn}>{t("videoUpgrade.back")}</Button>} />
    {libraryFiltersSaved && <p className="mt-2 text-meta text-ink-2">{t("videoLibrary.savedForReturn")}</p>}
    <div className="mt-4 flex flex-wrap items-center gap-2 border-y border-rule py-2">
      <TextInput type="search" value={typed} maxLength={200} aria-label={t("library.search.label")} onChange={event => { setTyped(event.target.value); onQueryChange(event.target.value.trim().slice(0, 200)); }} />
      <StateChip tone="warning">{t("videoUpgrade.filter")}</StateChip><span className="text-meta text-ink-3">{t("videoUpgrade.order")}</span>
      <Button variant="ghost" disabled={query.isFetching} onClick={restart}>{t("videoUpgrade.restart")}</Button>
    </div>
    {kind === "series" && <p className="mt-3 text-meta text-ink-3">{t("videoUpgrade.seriesProof")}</p>}
    <p className="mt-2 text-meta text-ink-3">{t("videoUpgrade.unknownHint")}</p>
    {query.isError ? <QueryErrorState error={query.error} onRetry={restart} code="VIDEO-UPGRADE-WORKLIST" />
      : !visible ? <p role="status" className="py-5 text-ui text-ink-3">{t("videoUpgrade.loading")}</p>
        : <>
          <p role="status" className="my-3 text-meta text-ink-2">{t("videoUpgrade.progress", { found: scan.items.length, scanned: scan.scanned, unknown: scan.unknown })}</p>
          {scan.items.length === 0 && <p className="my-5 text-ui text-ink-3">{t(scan.complete ? "videoUpgrade.emptyComplete" : "videoUpgrade.emptyIncomplete")}</p>}
          <PosterGrid minCardWidth={200}>{scan.items.map(item => {
            const subtitle = videoUpgradeQuality(item.evidence[0]!);
            const card = <PosterCard title={item.card.title || t("videoUpgrade.untitled")} subtitle={subtitle} posterUrl={item.card.posterUrl} state={<StateChip tone="warning">{t("videoUpgrade.filter")}</StateChip>} />;
            return <article key={item.card.id} className="min-w-0">
              {kind === "movie" ? <Link to="/movie/$id" params={{ id: item.card.id }} className="block rounded-panel focus-visible:ring-2 focus-visible:ring-accent">{card}</Link>
                : <Link to="/series/$id" params={{ id: item.card.id }} className="block rounded-panel focus-visible:ring-2 focus-visible:ring-accent">{card}</Link>}
              {item.episode && <p className="mt-2 break-words text-meta font-medium">{t("videoUpgrade.episode", { season: String(item.episode.seasonNumber).padStart(2, "0"), episode: String(item.episode.episodeNumber).padStart(2, "0"), title: item.episode.title ?? "" })}</p>}
              <ul className="mt-1 space-y-1 text-meta text-ink-3">{item.evidence.map(evidence => <li key={evidence.slot} className="break-words">{t("videoUpgrade.slot", { slot: evidence.slot, quality: videoUpgradeQuality(evidence) })}</li>)}</ul>
              {item.evidenceUnknown && <p className="mt-1 text-meta text-ink-3">{t("videoUpgrade.itemUnknown")}</p>}
            </article>;
          })}</PosterGrid>
          <div className="mt-5 space-y-2">
            <p className="text-meta text-ink-3">{t(scan.complete ? "videoUpgrade.complete" : "videoUpgrade.incomplete")}</p>
            {scan.windowed && <p className="text-meta text-ink-3">{t("videoUpgrade.windowed")}</p>}
            {!scan.complete && <Button disabled={query.isFetching} onClick={() => void query.fetchNextPage()}>
              {t(query.isFetchingNextPage ? "videoUpgrade.loading" : "videoUpgrade.more")}
            </Button>}
          </div>
        </>}
  </div>;
}
