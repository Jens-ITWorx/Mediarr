import { useState } from "react";
import { useInfiniteQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { type SessionResponse } from "@mediarr/contracts";
import { isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import { t } from "../i18n/messages.js";
import { api, isCursorInvalidError } from "../lib/api.js";
import { combineCreatorRecentPages, creatorRecentDuration, parseCreatorRecentPage } from "../lib/creator-recent-feed.js";
import { formatDateTime, formatNumber } from "../lib/format.js";
import { Button, PosterCard, StateChip } from "./ui/index.js";

/** Reads local registration only. Scope changes unmount the observer and abort its consumed signal. */
export function CreatorRecentTimeline() {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess && !session.isError ? session.data : undefined);
  if (!scope || !session.data?.user.role) return null;
  return <ScopedTimeline key={JSON.stringify([...scope, session.data.user.role])} scope={scope} role={session.data.user.role} />;
}

function ScopedTimeline({ scope, role }: { scope: readonly [string, boolean]; role: string }) {
  const qc = useQueryClient();
  const [generation, setGeneration] = useState(0);
  const current = () => isCurrentMixedReadScope(qc, scope) && qc.getQueryData<SessionResponse | null>(["session"])?.user.role === role;
  const query = useInfiniteQuery({
    queryKey: ["creators", "recent", ...scope, role, generation],
    initialPageParam: null as string | null,
    gcTime: 0, staleTime: 30_000, retry: false, refetchOnWindowFocus: false, refetchOnReconnect: false,
    maxPages: 4,
    queryFn: async ({ signal, pageParam }) => {
      if (!current()) throw new Error(t("creatorRecent.error"));
      const search = new URLSearchParams({ limit: "24" });
      if (pageParam) search.set("cursor", pageParam);
      const page = parseCreatorRecentPage(await api<unknown>(`/creators/recent?${search}`, { signal }));
      if (!current() || !page || (pageParam !== null && page.nextCursor === pageParam)) throw new Error(t("creatorRecent.error"));
      return page;
    },
    getNextPageParam: page => page.nextCursor ?? undefined,
  });
  const items = query.data ? combineCreatorRecentPages(query.data.pages) : null;
  const invalid = query.data !== undefined && items === null;
  const refresh = () => { if (current()) { void qc.cancelQueries({ queryKey: ["creators", "recent", ...scope, role, generation] }); setGeneration(value => value + 1); } };
  return <section aria-labelledby="creator-recent-heading" className="min-w-0">
    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-rule pb-3">
      <h1 id="creator-recent-heading" className="text-title font-semibold">{t("creatorRecent.heading")}</h1>
      <Button onClick={refresh} disabled={query.isFetching}>{t("creatorRecent.refresh")}</Button>
    </div>
    <p className="mt-3 text-ui text-ink-2">{t("creatorRecent.scope")}</p>
    <p className="mt-1 text-meta text-ink-3">{t("creatorRecent.livePages")}</p>
    {query.isPending ? <p role="status" className="mt-4 text-ui">{t("creatorRecent.loading")}</p> : null}
    {(query.isError || invalid) ? <div role="alert" className="mt-4 space-y-2 text-ui">
      <p>{invalid || isCursorInvalidError(query.error) ? t("creatorRecent.stale") : items?.length ? t("creatorRecent.pageError") : t("creatorRecent.error")}</p>
      {!invalid && !isCursorInvalidError(query.error) && <Button disabled={query.isFetching} onClick={() => { if (current()) void (items?.length ? query.fetchNextPage() : query.refetch()); }}>{t("creatorRecent.retry")}</Button>}
    </div> : null}
    {items && !invalid ? <>
      <p role="status" className="my-4 text-meta text-ink-3">{t("creatorRecent.loaded", { count: formatNumber(items.length) })}</p>
      {items.length === 0 && <p className="text-ui text-ink-2">{t("creatorRecent.empty")}</p>}
      <ul className="grid min-w-0 grid-cols-1 gap-x-4 gap-y-6 sm:grid-cols-2 xl:grid-cols-3">{items.map(item => {
        const duration = creatorRecentDuration(item.durationSeconds);
        const state = <StateChip tone={item.status === "on-disk" ? "success" : item.status === "wanted" ? "wanted" : item.status === "recorded-missing" ? "warning" : "neutral"}>{t(`creatorRecent.${item.status}`)}</StateChip>;
        return <li key={item.id} className="min-w-0">
          <article>
            <Link to="/creator-media/$id" params={{ id: item.id }} aria-label={t("creatorRecent.open", { title: item.title })} className="block rounded-panel outline-none focus-visible:ring-2 focus-visible:ring-accent">
              <PosterCard aspect="video" title={item.title} posterUrl={item.artworkUrl} badge={duration} />
            </Link>
            <Link to="/creators/$id" params={{ id: item.creator.id }} className="mt-2 inline-block break-words text-ui text-ink-2 underline hover:text-accent">{item.creator.name}</Link>
            <dl className="mt-2 grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-meta">
              <dt className="text-ink-3">{t("creatorRecent.published")}</dt><dd className="break-words text-ink-2">{item.publishedAt ? formatDateTime(item.publishedAt) : t("creatorRecent.publishedUnknown")}</dd>
              <dt className="text-ink-3">{t("creatorRecent.duration")}</dt><dd className="text-ink-2">{duration ?? t("creatorRecent.durationUnknown")}</dd>
              <dt className="text-ink-3">{t("creatorRecent.status")}</dt><dd>{state}</dd>
            </dl>
            {!item.artworkUrl && <p className="mt-1 text-meta text-ink-3">{t("creatorRecent.artworkUnknown")}</p>}
          </article>
        </li>;
      })}</ul>
      {query.hasNextPage && <Button className="mt-5" disabled={query.isFetching} onClick={() => { if (current()) void query.fetchNextPage(); }}>{query.isFetchingNextPage ? t("creatorRecent.loading") : t("creatorRecent.more")}</Button>}
    </> : null}
  </section>;
}
