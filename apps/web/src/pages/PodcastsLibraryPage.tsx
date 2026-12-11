import { useMemo, useState, type FormEvent } from "react";
import { isQuietPodcast } from "../lib/podcast-quiet.js";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { compareSizes } from "../lib/size-sort.js";
import { cardSize, formatBytes, formatDate } from "../lib/format.js";
import { useDebouncedValue, LIST_STALE_TIME_MS } from "../lib/library-list.js";
import { ActiveFilterChips, activeFilter } from "../components/ActiveFilterChips.js";
import { LibraryFilterBar, MediaLibraryStack } from "../components/MediaLibraryStack.js";
import { LibraryTable } from "../components/LibraryTable.js";
import { WorkspaceDialog } from "../components/WorkspaceDialog.js";
import { PodcastOpml } from "../components/PodcastOpml.js";
import { PodcastArtwork, podcastDescription } from "./PodcastsPage.js";
import {
  ActionMenu,
  Button,
  EmptyState,
  MENU_LINK,
  PosterCard,
  PosterGrid,
  SelectInput,
  StateChip,
  TextInput,
  Toggle,
} from "../components/ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { itemsToChange, runTableBulk } from "../lib/table-bulk.js";
import { BulkAllCheckbox, BulkRowCheckbox, TableBulkBar } from "../components/TableBulkBar.js";

interface PodcastShow {
  sizeBytes: number | null;
  identityId: string;
  title: string;
  author: string | null;
  imageUrl: string | null;
  /** OM085: the subscribed feed address, used for OPML export and import matching. */
  feedUrl: string;
  monitored: boolean;
  paused: boolean;
  retentionKeepRecent: number | null;
  counts: { all: number; downloaded: number; wanted: number; skipped: number; failed: number };
  latestPublishedAt: string | null;
  lastError: string | null;
}
interface SearchResult {
  id: number | null;
  title: string;
  author: string | null;
  feedUrl: string;
  artworkUrl: string | null;
  genres: string[];
  episodeCount: number | null;
  latestReleaseAt: string | null;
  explicit: boolean | null;
  subscribed: boolean;
}
interface Preview {
  feedUrl: string;
  redirectedTo: string | null;
  requiresAuth: boolean;
  show: {
    title: string;
    author: string | null;
    description: string | null;
    imageUrl: string | null;
    categories: string[];
    explicit: boolean | null;
  };
  episodeCount: number;
  withEnclosure: number;
  latestPublishedAt: string | null;
  oldestPublishedAt: string | null;
  hasChapters: boolean;
  hasTranscripts: boolean;
  latest: { title: string; publishedAt: string | null; durationSeconds: number | null; episodeType: string | null }[];
  alreadySubscribed: boolean;
  showId: string | null;
}

type PodcastFilter = "all" | "active" | "paused" | "wanted" | "errors";
type PodcastSort = "title" | "latest" | "wanted" | "downloaded" | "size-asc" | "size-desc";

function fmtDate(value: string | null): string {
  return value && Number.isFinite(Date.parse(value)) ? formatDate(value) : "—";
}
function showState(show: PodcastShow) {
  if (show.lastError) return <StateChip tone="danger">{t("podcastsLib.state.error")}</StateChip>;
  if (show.paused) return <StateChip tone="neutral">{t("podcastsLib.state.paused")}</StateChip>;
  if (show.counts.wanted) return <StateChip tone="wanted">{t("podcastsLib.state.wanted", { count: show.counts.wanted })}</StateChip>;
  // OM075 — a feed without a new episode for 90 days reads as quiet, without opening it
  if (show.monitored && isQuietPodcast(show.latestPublishedAt))
    return <StateChip tone="neutral">{t("podcastsLib.state.quiet")}</StateChip>;
  if (show.monitored) return <StateChip tone="success">{t("podcastsLib.state.monitored")}</StateChip>;
  return <StateChip tone="neutral">{t("podcastsLib.state.unmonitored")}</StateChip>;
}

export function PodcastsLibraryPage() {
  const qc = useQueryClient();
  const shows = useQuery({
    queryKey: ["podcasts"],
    queryFn: ({ signal }) => api<{ shows: PodcastShow[] }>("/podcasts", { signal }),
    staleTime: LIST_STALE_TIME_MS,
  });
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<PodcastFilter>("all");
  // OM075 — active shows first: newest episode is the default order
  const [sort, setSort] = useState<PodcastSort>("latest");
  const [subscribeOpen, setSubscribeOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  // OM123: bulk follow / unfollow in the table view, through the guarded per-show route
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const toggleRow = (id: string, checked: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  const selectedShows = (shows.data?.shows ?? []).filter((show) => selected.has(show.identityId));
  const bulkFollow = (monitored: boolean) =>
    runTableBulk(itemsToChange(selectedShows, monitored), (show) =>
      api(`/podcasts/${show.identityId}`, { method: "PATCH", body: JSON.stringify({ monitored }) })
    ).finally(() => void qc.invalidateQueries({ queryKey: ["podcasts"] }));
  const visible = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return [...(shows.data?.shows ?? [])]
      .filter((show) => {
        if (needle && !`${show.title} ${show.author ?? ""}`.toLocaleLowerCase().includes(needle)) return false;
        if (filter === "active" && (!show.monitored || show.paused)) return false;
        if (filter === "paused" && !show.paused) return false;
        if (filter === "wanted" && show.counts.wanted === 0) return false;
        if (filter === "errors" && !show.lastError) return false;
        return true;
      })
      .sort((a, b) => {
        if (sort === "size-asc" || sort === "size-desc")
          return compareSizes(a.sizeBytes, b.sizeBytes, sort === "size-asc" ? "asc" : "desc") || a.identityId.localeCompare(b.identityId);
        if (sort === "latest")
          return (
            (b.latestPublishedAt ?? "").localeCompare(a.latestPublishedAt ?? "") ||
            a.title.localeCompare(b.title, undefined, { sensitivity: "base", numeric: true })
          );
        if (sort === "wanted") return b.counts.wanted - a.counts.wanted || a.title.localeCompare(b.title);
        if (sort === "downloaded") return b.counts.downloaded - a.counts.downloaded || a.title.localeCompare(b.title);
        return a.title.localeCompare(b.title, undefined, { sensitivity: "base", numeric: true });
      });
  }, [filter, query, shows.data, sort]);

  return (
    <>
      <MediaLibraryStack
        title={t("podcastsLib.title")}
        subtitle={t("podcastsLib.subtitle")}
        storageKey="mediarr.podcasts.density"
        query={shows}
        count={shows.data?.shows.length}
        isEmpty={(data) => data.shows.length === 0}
        emptyText={t("podcastsLib.empty")}
        emptyState={
          <EmptyState
            title={t("podcastsLib.emptyTitle")}
            description={t("podcastsLib.emptyExplain")}
            action={<Button variant="primary" onClick={() => setSubscribeOpen(true)}>{t("podcastsLib.emptyAction")}</Button>}
          />
        }
        actions={
          <div className="flex flex-wrap items-center gap-1.5">
            <Button variant="primary" onClick={() => setSubscribeOpen(true)}>{t("podcastsLib.subscribe.open")}</Button>
            {isAdmin && <PodcastOpml shows={shows.data?.shows ?? []} />}
            <ActionMenu>
              <Link to="/wanted" search={{ domain: "podcast", state: "missing" }} className={MENU_LINK}>
                {t("podcastsLib.wanted")}
              </Link>
              <Link to="/calendar" search={{ domains: "podcast" }} className={MENU_LINK}>{t("podcastsLib.upcoming")}</Link>
            </ActionMenu>
          </div>
        }
        toolbar={
          <div className="grid gap-2">
            <LibraryFilterBar>
              <TextInput
                type="search"
                aria-label={t("podcastsLib.search")}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("podcastsLib.search.placeholder")}
                className="min-w-[min(100%,18rem)] flex-1 sm:max-w-sm"
              />
              <SelectInput
                aria-label={t("podcastsLib.filter")}
                className="w-auto min-w-36"
                value={filter}
                onChange={(event) => setFilter(event.target.value as PodcastFilter)}
              >
                <option value="all">{t("podcastsLib.filter.all")}</option>
                <option value="active">{t("podcastsLib.filter.active")}</option>
                <option value="paused">{t("podcastsLib.filter.paused")}</option>
                <option value="wanted">{t("podcastsLib.filter.wanted")}</option>
                <option value="errors">{t("podcastsLib.filter.errors")}</option>
              </SelectInput>
              <SelectInput
                aria-label={t("podcastsLib.sort")}
                className="w-auto min-w-40"
                value={sort}
                onChange={(event) => setSort(event.target.value as PodcastSort)}
              >
                <option value="title">{t("podcastsLib.sort.title")}</option>
                <option value="latest">{t("podcastsLib.sort.latest")}</option>
                <option value="wanted">{t("podcastsLib.sort.wanted")}</option>
                <option value="downloaded">{t("podcastsLib.sort.downloaded")}</option>
                <option value="size-desc">{t("podcastsLib.sort.sizeDesc")}</option>
                <option value="size-asc">{t("podcastsLib.sort.sizeAsc")}</option>
              </SelectInput>
              <span className="ml-auto text-meta text-ink-3" role="status">
                {t("podcastsLib.visible", { visible: visible.length, total: shows.data?.shows.length ?? 0 })}
              </span>
            </LibraryFilterBar>
            <ActiveFilterChips
              filters={[
                activeFilter("search", query.trim() !== "", t("library.filters.search", { value: query.trim() }), () => setQuery("")),
                activeFilter("state", filter !== "all", t(`podcastsLib.filter.${filter}`), () => setFilter("all")),
              ]}
            />
            {notice && (
              <p role="status" className="border-l-2 border-info bg-info/5 px-3 py-2 text-meta text-ink-2">
                {notice}
              </p>
            )}
          </div>
        }
        renderTable={() => (
          <div className="border-t border-rule">
            <TableBulkBar
              label={t("tableBulk.region", { domain: t("podcastsLib.title") })}
              isAdmin={isAdmin}
              selectedCount={selectedShows.length}
              onClear={() => setSelected(new Set())}
              actions={[
                { key: "follow", label: t("tableBulk.follow"), run: () => bulkFollow(true) },
                { key: "unfollow", label: t("tableBulk.unfollow"), run: () => bulkFollow(false) },
              ]}
              extra={<span className="text-ink-3">{t("tableBulk.noProfiles")}</span>}
            />
            <LibraryTable minWidth={1020}>
              <thead>
                <tr className="border-b border-rule text-left text-label uppercase tracking-label text-ink-3">
                  {isAdmin && (
                    <th className="w-10 py-2 pr-2 font-medium">
                      <BulkAllCheckbox
                        visibleIds={visible.map((show) => show.identityId)}
                        selected={selected}
                        onChange={(ids) => setSelected(new Set(ids))}
                      />
                    </th>
                  )}
                  <th className="py-2 pr-3 font-medium">{t("podcastsLib.col.podcast")}</th>
                  <th className="w-44 py-2 pr-3 font-medium">{t("podcastsLib.col.author")}</th>
                  <th className="w-24 py-2 pr-3 text-right font-medium">{t("podcastsLib.col.have")}</th>
                  <th className="w-24 py-2 pr-3 text-right font-medium">{t("podcastsLib.col.wanted")}</th>
                  <th className="w-28 py-2 pr-3 text-right font-medium">{t("podcastsLib.col.episodes")}</th>
                  <th className="w-32 py-2 pr-3 font-medium">{t("podcastsLib.col.latest")}</th>
                  <th className="w-28 py-2 pr-3 text-right font-medium">{t("podcastsLib.col.size")}</th>
                  <th className="w-28 py-2 text-right font-medium">{t("podcastsLib.col.state")}</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((show) => (
                  <tr key={show.identityId} className="border-b border-rule align-middle hover:bg-interactive/30">
                    {isAdmin && (
                      <td className="py-2 pr-2">
                        <BulkRowCheckbox
                          checked={selected.has(show.identityId)}
                          label={t("tableBulk.selectRow", { title: show.title })}
                          onChange={(checked) => toggleRow(show.identityId, checked)}
                        />
                      </td>
                    )}
                    <td className="py-2 pr-3">
                      <Link
                        to="/podcasts/$id"
                        params={{ id: show.identityId }}
                        className="font-medium text-ink outline-none hover:text-accent focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        {show.title}
                      </Link>
                      {show.lastError && <p className="mt-0.5 truncate text-meta text-danger">{show.lastError}</p>}
                    </td>
                    <td className="py-2 pr-3 text-ink-2">{show.author ?? "—"}</td>
                    <td className="py-2 pr-3 text-right text-meta text-ink-2">{show.counts.downloaded}</td>
                    <td className="py-2 pr-3 text-right text-meta text-ink-2">{show.counts.wanted}</td>
                    <td className="py-2 pr-3 text-right text-meta text-ink-2">{show.counts.all}</td>
                    <td className="py-2 pr-3 text-meta text-ink-3">{fmtDate(show.latestPublishedAt)}</td>
                    <td className="py-2 pr-3 text-right text-meta text-ink-2">{show.sizeBytes == null ? t("podcastsLib.size.unknown") : formatBytes(show.sizeBytes)}</td>
                    <td className="py-2 text-right">{showState(show)}</td>
                  </tr>
                ))}
              </tbody>
            </LibraryTable>
          </div>
        )}
        renderGrid={(_data, dense) => (
          <PosterGrid dense={dense} minCardWidth={210}>
            {visible.map((show) => (
              <Link
                key={show.identityId}
                to="/podcasts/$id"
                params={{ id: show.identityId }}
                className="rounded-panel outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <PosterCard
                  aspect="square"
                  title={show.title}
                  subtitle={[
                    cardSize(show.sizeBytes, t("podcastsLib.card.sizeUnknown")),
                    show.author,
                    t("podcastsLib.card.downloaded", { downloaded: show.counts.downloaded, all: show.counts.all }),
                    show.latestPublishedAt ? t("podcastsLib.card.latest", { date: fmtDate(show.latestPublishedAt) }) : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  posterUrl={show.imageUrl}
                  state={showState(show)}
                />
              </Link>
            ))}
          </PosterGrid>
        )}
      />
      {subscribeOpen && <SubscribePodcastDialog
        onClose={() => setSubscribeOpen(false)}
        onSubscribed={() => {
          setSubscribeOpen(false);
          setNotice(t("podcastsLib.subscribed.notice"));
          void qc.invalidateQueries({ queryKey: ["podcasts"] });
        }}
      />}
    </>
  );
}

interface FeedSelection {
  feedUrl: string;
  source: "manual" | "directory";
}

function SubscribePodcastDialog({
  onClose,
  onSubscribed,
}: {
  onClose: () => void;
  onSubscribed: () => void;
}) {
  const session = useSession();
  const observe = useObserveMode();
  const canSubscribe = session.data?.user.role === "admin" && observe.isSuccess && !observe.data.observe;
  const [typed, setTyped] = useState("");
  const q = useDebouncedValue(typed.trim(), 350);
  const isUrl = /^https?:\/\//i.test(typed.trim());
  const searchDirectory = !isUrl && typed.trim() === q && q.length >= 2;
  const search = useQuery({
    queryKey: ["podcast-search", q],
    queryFn: () => api<{ results: SearchResult[] }>(`/podcasts/search?q=${encodeURIComponent(q)}&limit=12`),
    enabled: searchDirectory,
  });
  const [retention, setRetention] = useState("");
  const [authUser, setAuthUser] = useState("");
  const [authPass, setAuthPass] = useState("");
  const [backfill, setBackfill] = useState(false);
  const [backfillNewest, setBackfillNewest] = useState("25");
  const feedRequest = ({ feedUrl, source }: FeedSelection) => ({
    feedUrl,
    ...(source === "manual" && authUser.trim() ? { feedAuth: { username: authUser.trim(), password: authPass } } : {}),
  });
  const previewFeed = useMutation({
    gcTime: 0,
    mutationFn: (selection: FeedSelection) =>
      api<Preview>("/podcasts/preview", {
        method: "POST",
        body: JSON.stringify(feedRequest(selection)),
      }),
  });
  const preview = previewFeed.data;
  const subscribe = useMutation({
    gcTime: 0,
    mutationFn: (selection: FeedSelection) =>
      api<{ showId: string }>("/podcasts", {
        method: "POST",
        body: JSON.stringify({
          ...feedRequest(selection),
          retentionKeepRecent: retention.trim() ? Number(retention) : null,
          backfill,
          ...(backfill && backfillNewest.trim() ? { backfillNewest: Number(backfillNewest) } : {}),
        }),
      }),
    onSuccess: onSubscribed,
  });
  const resetPreview = () => {
    previewFeed.reset();
    subscribe.reset();
  };
  const requestPreview = (selection: FeedSelection) => {
    subscribe.reset();
    previewFeed.mutate(selection);
  };
  const failure = subscribe.error ?? previewFeed.error;
  const error = failure instanceof ApiRequestError ? failure.message
    : subscribe.isError ? t("podcastsLib.subscribe.failed")
    : previewFeed.isError ? t("podcastsLib.preview.failed") : null;
  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (isUrl && !previewFeed.isPending && !subscribe.isPending)
      requestPreview({ feedUrl: typed.trim(), source: "manual" });
  };
  return (
    <WorkspaceDialog
      open
      onClose={() => { if (!subscribe.isPending) onClose(); }}
      title={t("podcastsLib.dialog.title")}
      description={t("podcastsLib.dialog.description")}
      width="4xl"
    >
      <div className="grid gap-3">
        <form onSubmit={submit} className="flex flex-wrap items-center gap-2">
          <TextInput
            autoFocus
            type="search"
            value={typed}
            onChange={(event) => {
              setTyped(event.target.value);
              setAuthUser("");
              setAuthPass("");
              resetPreview();
            }}
            disabled={subscribe.isPending}
            aria-label={t("podcastsLib.dialog.placeholder")} placeholder={t("podcastsLib.dialog.placeholder")}
            className="min-w-[min(100%,22rem)] flex-1"
          />
          {isUrl && (
            <Button type="submit" variant="primary" disabled={previewFeed.isPending || subscribe.isPending}>
              {previewFeed.isPending ? t("podcastsLib.dialog.previewing") : t("podcastsLib.dialog.previewFeed")}
            </Button>
          )}
        </form>
        {isUrl && (
          <details className="text-meta text-ink-3">
            <summary className="cursor-pointer">{t("podcastsLib.dialog.auth")}</summary>
            <div className="mt-2 flex flex-wrap gap-2">
              <TextInput value={authUser} onChange={(event) => { setAuthUser(event.target.value); resetPreview(); }} autoComplete="off" disabled={subscribe.isPending} aria-label={t("podcastsLib.dialog.username")} placeholder={t("podcastsLib.dialog.username")} className="w-48" />
              <TextInput type="password" value={authPass} onChange={(event) => { setAuthPass(event.target.value); resetPreview(); }} autoComplete="new-password" disabled={subscribe.isPending} aria-label={t("podcastsLib.dialog.password")} placeholder={t("podcastsLib.dialog.password")} className="w-48" />
            </div>
          </details>
        )}
        {searchDirectory && (
          <div className="overflow-hidden border-y border-rule">
            {search.isPending ? (
              <p className="px-3 py-3 text-ui text-ink-3">{t("podcastsLib.dialog.searching")}</p>
            ) : search.isError ? (
              <p className="px-3 py-3 text-ui text-danger">{t("podcastsLib.dialog.searchFailed")}</p>
            ) : (search.data?.results ?? []).length === 0 ? (
              <p className="px-3 py-3 text-ui text-ink-3">{t("podcastsLib.dialog.noMatches")}</p>
            ) : (
              <ul className="divide-y divide-rule">
                {search.data!.results.map((result) => (
                  <li key={`${result.id ?? result.feedUrl}`} className="flex items-center gap-3 px-2 py-2">
                    <PodcastArtwork url={result.artworkUrl} className="h-14 w-14" />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-ui font-medium">{result.title}</p>
                      <p className="truncate text-meta text-ink-3">
                        {[result.author, result.genres.slice(0, 2).join(", "), result.episodeCount != null ? t("podcastsLib.dialog.episodes", { count: result.episodeCount }) : null]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                    </div>
                    {result.subscribed ? (
                      <StateChip tone="success">{t("podcastsLib.dialog.subscribed")}</StateChip>
                    ) : (
                      <Button variant="secondary" disabled={subscribe.isPending} onClick={() => requestPreview({ feedUrl: result.feedUrl, source: "directory" })}>{t("podcastsLib.dialog.preview")}</Button>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
        {preview && (
          <section className="border-y border-rule py-3">
            <div className="flex flex-wrap gap-4">
              <PodcastArtwork url={preview.show.imageUrl} className="h-28 w-28" />
              <div className="min-w-0 flex-1">
                <h3 className="text-title font-semibold">{preview.show.title}</h3>
                <p className="mt-1 text-meta text-ink-3">
                  {[preview.show.author, preview.show.categories.join(", "), t("podcastsLib.dialog.episodes", { count: preview.episodeCount })]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
                {podcastDescription(preview.show.description) && (
                  <p className="mt-2 line-clamp-4 whitespace-pre-line text-meta leading-relaxed text-ink-2">
                    {podcastDescription(preview.show.description)}
                  </p>
                )}
              </div>
            </div>
            {preview.alreadySubscribed ? (
              <p className="mt-3 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-ui text-ink-2" role="status">
                {t("podcasts.preview.already")}
                {preview.showId && (
                  <Link to="/podcasts/$id" params={{ id: preview.showId }} onClick={onClose} className="font-medium text-accent underline underline-offset-2">
                    {t("podcasts.preview.open")}
                  </Link>
                )}
              </p>
            ) : (
              <div className="mt-4 grid gap-3 md:grid-cols-[12rem_auto_1fr] md:items-end">
                <label className="grid gap-1 text-meta text-ink-2">
                  {t("podcastsLib.dialog.keepRecent")}
                  <TextInput type="number" min={1} value={retention} onChange={(event) => setRetention(event.target.value)} placeholder={t("podcastsLib.dialog.unlimited")} />
                </label>
                <div className="grid gap-1">
                  <Toggle id="podcast-dialog-backfill" label={t("podcastsLib.dialog.backfill")} checked={backfill} onChange={setBackfill} />
                  {backfill && (
                    <label className="flex items-center gap-2 text-meta text-ink-3">
                      {t("podcastsLib.dialog.newest")}
                      <TextInput type="number" min={1} max={1000} value={backfillNewest} onChange={(event) => setBackfillNewest(event.target.value)} className="w-20" />
                    </label>
                  )}
                </div>
                <div className="flex justify-end gap-2">
                  <Button variant="ghost" onClick={resetPreview} disabled={subscribe.isPending}>{t("podcastsLib.dialog.back")}</Button>
                  <Button
                    variant="primary"
                    disabled={!canSubscribe || subscribe.isPending}
                    onClick={() => { if (previewFeed.variables) subscribe.mutate(previewFeed.variables); }}
                  >
                    {subscribe.isPending ? t("podcastsLib.dialog.subscribing") : t("podcastsLib.dialog.subscribe")}
                  </Button>
                </div>
              </div>
            )}
          </section>
        )}
        {error && <p role="alert" className="text-meta text-danger">{error}</p>}
      </div>
    </WorkspaceDialog>
  );
}
