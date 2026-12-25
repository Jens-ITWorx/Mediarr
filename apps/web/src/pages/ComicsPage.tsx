import { ComicCreatorLibrary, ComicCreatorIndex } from "../components/ComicCreators.js";
import { autoFocusWithFinePointer } from "../lib/pointer.js";
import { useMemo, useRef, useEffect, useState, type FormEvent } from "react";
import { Link } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { useUrlParam, useUrlTextParam } from "../lib/url-state.js";
import { useSession, mixedReadScope, isCurrentMixedReadScope } from "../auth.js";
import { t } from "../i18n/messages.js";
import { LIST_STALE_TIME_MS } from "../lib/library-list.js";
import {
  ActionMenu,
  Button,
  MENU_LINK,
  PosterCard,
  PosterGrid,
  SelectInput,
  StateChip,
  TextInput,
  Toggle,
} from "../components/ui/index.js";
import { ActiveFilterChips, activeFilter } from "../components/ActiveFilterChips.js";
import { LibraryFilterBar, MediaLibraryStack } from "../components/MediaLibraryStack.js";
import { LibraryTable } from "../components/LibraryTable.js";
import { ComicReadingLists } from "../components/ComicReadingLists.js";
import { ComicWeeklyPull } from "../components/ComicWeeklyPull.js";
import { ComicImportSettings } from "../components/ComicImportSettings.js";
import { ComicStoryArcs } from "../components/ComicStoryArcs.js";
import { compareSizes } from "../lib/size-sort.js";
import { compareNextAppearance, nextAppearanceDate } from "../lib/comic-upcoming-sort.js";
import { formatBytes, formatDate } from "../lib/format.js";
import { comicSeriesStatusLabel } from "../lib/comic-series-status.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { itemsToChange, runTableBulk } from "../lib/table-bulk.js";
import { BulkAllCheckbox, BulkRowCheckbox, TableBulkBar } from "../components/TableBulkBar.js";
import { ComicArtworkSweepStatus } from "../components/ComicArtworkSweep.js";
import { WorkspaceDialog } from "../components/WorkspaceDialog.js";

interface ComicSeries {
  sizeBytes: number | null;
  identity_id: string;
  title: string;
  publisher: string | null;
  start_year: number | null;
  status: string;
  monitored: number;
  total_issues: number | null;
  posterUrl: string | null;
  issueCount: number;
  fileCount: number;
  wantedCount: number;
  /** OM071: soonest announced store date (YYYY-MM-DD); absent on older servers. */
  nextStoreDate?: string | null;
}
interface ComicVineCandidate {
  id: string;
  title: string;
  year: number | null;
  publisher: string | null;
  issueCount: number | null;
  coverUrl: string | null;
}

const COMIC_FILTERS = ["all", "monitored", "wanted", "complete", "unmonitored"] as const;
const COMIC_SORTS = ["title", "upcoming", "publisher", "year", "wanted", "size-asc", "size-desc"] as const;
type ComicFilter = (typeof COMIC_FILTERS)[number];
const COMIC_FILTER_LABELS = {
  all: "comicsPage.allStates",
  monitored: "comicsPage.monitored2",
  wanted: "comicsPage.wanted2",
  complete: "comicsPage.complete2",
  unmonitored: "comicsPage.unmonitored2",
} as const satisfies Record<ComicFilter, string>;
type ComicSort = (typeof COMIC_SORTS)[number];

function seriesState(series: ComicSeries) {
  if (series.wantedCount > 0)
    return (
      <StateChip tone="wanted">{t("comicsPage.wanted", { wantedCount: series.wantedCount })}</StateChip>
    );
  if (series.issueCount > 0 && series.fileCount >= series.issueCount)
    return <StateChip tone="success">{t("comicsPage.complete")}</StateChip>;
  if (series.monitored === 1) return <StateChip tone="info">{t("comicsPage.monitored")}</StateChip>;
  return <StateChip tone="neutral">{t("comicsPage.unmonitored")}</StateChip>;
}

export function ComicsPage() {
  const actor = useSession();
  const [creator] = useUrlParam<string>("creator", "");
  const [role] = useUrlParam<string>("role", "");
  return creator ? <ComicCreatorLibrary key={JSON.stringify([creator, role, mixedReadScope(actor.data), actor.data?.user.role])} labelKey={creator} role={role} /> : <ComicLibraryPage />;
}

function ComicLibraryPage() {
  const qc = useQueryClient();
  const session = useSession();
  const [comicView, setComicView] = useUrlParam<"library" | "reading-lists" | "pull" | "arcs">(
    "view",
    "library",
    ["library", "reading-lists", "pull", "arcs"]
  );
  const isAdmin = session.data?.user.role === "admin";
  const readScope = mixedReadScope(session.data),
    readAuthority = JSON.stringify([readScope, session.data?.user.role]);
  const currentRead = () =>
    Boolean(
      readScope &&
      session.isSuccess &&
      isCurrentMixedReadScope(qc, readScope) &&
      qc.getQueryData<typeof session.data>(["session"])?.user.role === session.data?.user.role
    );
  const comics = useQuery({
    queryKey: ["comics", "series"],
    queryFn: ({ signal }) => api<{ series: ComicSeries[] }>("/comics/series", { signal }),
    staleTime: LIST_STALE_TIME_MS,
  });
  const observe = useObserveMode({ enabled: isAdmin });
  const effectsDisabled =
    !isAdmin || observe.isPending || observe.isError || observe.data?.observe === true;
  const disabledReason = !isAdmin
    ? t("comicsPage.administratorAccessIsRequiredTo")
    : observe.data?.observe
      ? t("comicsPage.shadowObserveIsActiveComic")
      : t("comicsPage.runtimeEffectStateMustBe");

  const [addOpen, setAddOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [publisher, setPublisher] = useState("");
  const [startYear, setStartYear] = useState("");
  const [monitored, setMonitored] = useState(true);
  const [addMode, setAddMode] = useState<"search" | "manual">("search");
  const [volumeQuery, setVolumeQuery] = useState("");
  const [selectedVolumeState, setSelectedVolume] = useState<
    (ComicVineCandidate & { scopeKey: string }) | null
  >(null);
  const selectedVolume =
    currentRead() && selectedVolumeState?.scopeKey === readAuthority ? selectedVolumeState : null;
  // Library view state lives in the URL so it survives reload, Back/Forward and sharing.
  const [query, setQuery] = useUrlTextParam("q");
  const [publisherFilter, setPublisherFilter] = useUrlTextParam("publisher");
  const [filter, setFilter] = useUrlParam<ComicFilter>("filter", "all", COMIC_FILTERS);
  const [sort, setSort] = useUrlParam<ComicSort>("sort", "title", COMIC_SORTS);
  const [notice, setNotice] = useState<string | null>(null);

  const add = useMutation({
    mutationFn: async () => {
      const picked = addMode === "search" ? selectedVolume : null;
      const body: Record<string, unknown> = picked
        ? { title: picked.title, comicVineId: picked.id, monitored }
        : { title: title.trim(), monitored };
      if (!picked && publisher.trim()) body.publisher = publisher.trim();
      if (!picked && startYear.trim()) body.startYear = Number(startYear);
      return api<{ id: string }>("/comics/series", {
        method: "POST",
        body: JSON.stringify(body),
      });
    },
    onSuccess: () => {
      setTitle("");
      setPublisher("");
      setStartYear("");
      setMonitored(true);
      setSelectedVolume(null);
      setVolumeQuery("");
      setAddOpen(false);
      setNotice(t("residual.comic_series_added_to_the_library_523457"));
      void qc.invalidateQueries({ queryKey: ["comics", "series"] });
    },
    onError: (error: Error) => setNotice(error.message),
  });
  const volumeRead = useRef<AbortController | null>(null);
  const volumeGeneration = useRef(0);
  const volumeSearch = useMutation({
    mutationFn: async (query: string) => {
      if (!currentRead() || !isAdmin) throw new Error(t("videoLibrary.scopeChanged"));
      volumeRead.current?.abort();
      const controller = new AbortController();
      volumeRead.current = controller;
      const generation = ++volumeGeneration.current;
      const result = await api<{ candidates: ComicVineCandidate[] }>(
        `/comics/volume-search?query=${encodeURIComponent(query)}`,
        { signal: controller.signal }
      );
      controller.signal.throwIfAborted();
      if (
        generation !== volumeGeneration.current ||
        qc.getQueryState(["session"])?.status !== "success" ||
        qc.getQueryData<typeof session.data>(["session"])?.user.id !== session.data?.user.id ||
        qc.getQueryData<typeof session.data>(["session"])?.user.role !== "admin"
      )
        throw new Error(t("videoLibrary.scopeChanged"));
      return { ...result, scopeKey: readAuthority };
    },
    onSuccess: () => setSelectedVolume(null),
  });
  useEffect(() => {
    volumeGeneration.current++;
    volumeRead.current?.abort();
    setSelectedVolume(null);
    volumeSearch.reset();
    return () => {
      volumeGeneration.current++;
      volumeRead.current?.abort();
    };
  }, [
    volumeQuery,
    addMode,
    addOpen,
    session.data?.user.id,
    session.data?.user.role,
    readScope?.[1],
  ]);
  const currentVolumeData =
    currentRead() && volumeSearch.data?.scopeKey === readAuthority ? volumeSearch.data : null;
  // OM063: covers for every series without one, as one job with progress and a report
  const [sweepStarted, setSweepStarted] = useState(false);
  const sweep = useMutation({
    mutationFn: () => api<{ jobId: string }>("/comics/artwork-sweep", { method: "POST", body: "{}" }),
    onSuccess: () => {
      setSweepStarted(true);
      void qc.invalidateQueries({ queryKey: ["comics", "artwork-sweep"] });
    },
    onError: (error: Error) => setNotice(error.message),
  });
  // OM123: bulk follow / unfollow in the table view, through the guarded per-series route
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const toggleRow = (id: string, checked: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  const selectedSeries = (comics.data?.series ?? []).filter((series) => selected.has(series.identity_id));
  const bulkFollow = (monitored: boolean) =>
    runTableBulk(
      itemsToChange(selectedSeries.map((series) => ({ ...series, monitored: series.monitored === 1 })), monitored),
      (series) =>
        api(`/comics/series/${series.identity_id}/monitored`, {
          method: "PUT",
          body: JSON.stringify({ monitored }),
        })
    ).finally(() => void qc.invalidateQueries({ queryKey: ["comics", "series"] }));
  const scan = useMutation({
    mutationFn: () =>
      api<{ jobId: string }>("/comics/library-scan", { method: "POST", body: "{}" }),
    onSuccess: ({ jobId }) =>
      setNotice(t("residual.comic_library_scan_queued_as_job_value0_follow_it_in_527503", { value0: jobId })),
    onError: (error: Error) => setNotice(error.message),
  });

  const publishers = useMemo(
    () =>
      [
        ...new Set(
          (comics.data?.series ?? []).map((series) => series.publisher).filter(Boolean) as string[]
        ),
      ].sort((a, b) => a.localeCompare(b)),
    [comics.data]
  );
  const visible = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    const rows = (comics.data?.series ?? []).filter((series) => {
      if (
        needle &&
        !`${series.title} ${series.publisher ?? ""} ${series.start_year ?? ""}`
          .toLocaleLowerCase()
          .includes(needle)
      )
        return false;
      if (publisherFilter && series.publisher !== publisherFilter) return false;
      if (filter === "monitored" && series.monitored !== 1) return false;
      if (filter === "unmonitored" && series.monitored === 1) return false;
      if (filter === "wanted" && series.wantedCount === 0) return false;
      if (
        filter === "complete" &&
        !(series.issueCount > 0 && series.fileCount >= series.issueCount)
      )
        return false;
      return true;
    });
    return [...rows].sort((a, b) => {
      if (sort === "size-asc" || sort === "size-desc")
        return (
          compareSizes(a.sizeBytes, b.sizeBytes, sort === "size-asc" ? "asc" : "desc") ||
          a.identity_id.localeCompare(b.identity_id)
        );
      if (sort === "publisher")
        return (
          (a.publisher ?? "").localeCompare(b.publisher ?? "") || a.title.localeCompare(b.title)
        );
      if (sort === "year")
        return (b.start_year ?? 0) - (a.start_year ?? 0) || a.title.localeCompare(b.title);
      if (sort === "wanted") return b.wantedCount - a.wantedCount || a.title.localeCompare(b.title);
      if (sort === "upcoming") return compareNextAppearance(a, b);
      return a.title.localeCompare(b.title, undefined, { sensitivity: "base", numeric: true });
    });
  }, [comics.data, filter, publisherFilter, query, sort]);

  const onSubmit = (event: FormEvent): void => {
    event.preventDefault();
    if (
      (addMode === "search" ? selectedVolume !== null : Boolean(title.trim())) && !effectsDisabled && !add.isPending) add.mutate();
  };

  if (comicView === "reading-lists")
    return <ComicReadingLists onLibrary={() => setComicView("library")} />;
  if (comicView === "pull") return <ComicWeeklyPull onLibrary={() => setComicView("library")} />;
  if (comicView === "arcs") return <ComicStoryArcs onLibrary={() => setComicView("library")} />;

  return (
    <>
      <MediaLibraryStack
        title={t("nav.comics")}
        subtitle={t("comicsPage.seriesIssuesReadingOrdersAnd")}
        storageKey="mediarr.comics.density"
        query={comics}
        count={comics.data?.series.length}
        isEmpty={(data) => data.series.length === 0}
        emptyText={t("comics.empty")}
        actions={
          <div className="flex flex-wrap items-center gap-1.5">
            <div
              role="group"
              aria-label={t("comicsPage.comicsView")}
              className="grid w-full grid-cols-2 overflow-hidden rounded-control border border-rule sm:inline-flex sm:w-auto"
            >
              <button
                type="button"
                aria-pressed="true"
                className="min-h-11 bg-accent px-3 text-meta text-on-accent md:min-h-8"
              >{t("comicsPage.library")}</button>
              <button
                type="button"
                aria-pressed="false"
                onClick={() => setComicView("reading-lists")}
                className="min-h-11 border-l border-rule px-3 text-meta text-ink-3 hover:bg-interactive hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent md:min-h-8"
              >{t("comicsPage.readingLists")}</button>
              <button
                type="button"
                aria-pressed="false"
                onClick={() => setComicView("pull")}
                className="min-h-11 border-t border-rule px-3 text-meta text-ink-3 hover:bg-interactive hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent sm:border-l sm:border-t-0 md:min-h-8"
              >{t("comicsPage.weeklyPull")}</button>
              <button
                type="button"
                aria-pressed="false"
                onClick={() => setComicView("arcs")}
                className="min-h-11 border-l border-t border-rule px-3 text-meta text-ink-3 hover:bg-interactive hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent sm:border-t-0 md:min-h-8"
              >{t("comicsPage.storyArcs")}</button>
            </div>
            <Button
              variant="primary"
              disabled={effectsDisabled}
              title={effectsDisabled ? disabledReason : undefined}
              onClick={() => setAddOpen(true)}
            >{t("comicsPage.addComic")}</Button>
            <ActionMenu>
              <Button
                variant="ghost"
                disabled={effectsDisabled || scan.isPending}
                title={effectsDisabled ? disabledReason : undefined}
                onClick={() => scan.mutate()}
              >
                {scan.isPending ? t("comicsPage.queueingScan") : t("comicsPage.scanLibrary")}
              </Button>
              <Button
                variant="ghost"
                disabled={effectsDisabled || sweep.isPending}
                onClick={() => sweep.mutate()}
              >
                {sweep.isPending ? t("comicArtwork.starting") : t("comicArtwork.action")}
              </Button>
              <Link to="/calendar" search={{ domains: "comic" }} className={MENU_LINK}>{t("comicsPage.upcoming")}</Link>
              <Button variant="ghost" onClick={() => setComicView("reading-lists")}>{t("comicsPage.readingOrders")}</Button>
            </ActionMenu>
          </div>
        }
        toolbar={
          <div className="grid gap-2">
            <LibraryFilterBar>
              <TextInput
                type="search"
                aria-label={t("comicsPage.searchComicLibrary")}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("comicsPage.titlePublisherOrYear")}
                className="min-w-[min(100%,18rem)] flex-1 sm:max-w-sm"
              />
              <SelectInput
                aria-label={t("comicsPage.comicPublisher")}
                className="w-auto min-w-40"
                value={publisherFilter}
                onChange={(event) => setPublisherFilter(event.target.value)}
              >
                <option value="">{t("comicsPage.allPublishers")}</option>
                {publishers.map((item) => (
                  <option key={item} value={item}>
                    {item}
                  </option>
                ))}
              </SelectInput>
              <SelectInput
                aria-label={t("comicsPage.comicState")}
                className="w-auto min-w-36"
                value={filter}
                onChange={(event) => setFilter(event.target.value as ComicFilter)}
              >
                <option value="all">{t("comicsPage.allStates")}</option>
                <option value="monitored">{t("comicsPage.monitored2")}</option>
                <option value="wanted">{t("comicsPage.wanted2")}</option>
                <option value="complete">{t("comicsPage.complete2")}</option>
                <option value="unmonitored">{t("comicsPage.unmonitored2")}</option>
              </SelectInput>
              <SelectInput
                aria-label={t("comicsPage.comicSort")}
                className="w-auto min-w-36"
                value={sort}
                onChange={(event) => setSort(event.target.value as ComicSort)}
              >
                <option value="title">{t("comicsPage.titleAZ")}</option>
                <option value="upcoming">{t("comicsPage.sortUpcoming")}</option>
                <option value="publisher">{t("comicsPage.publisher")}</option>
                <option value="year">{t("comicsPage.newestStartYear")}</option>
                <option value="wanted">{t("comicsPage.wantedFirst")}</option>
                <option value="size-desc">{t("comicsPage.sizeLargestFirst")}</option>
                <option value="size-asc">{t("comicsPage.sizeSmallestFirst")}</option>
              </SelectInput>
              <span className="ml-auto text-meta text-ink-3" role="status">
                {t("comicsPage.of", { length: visible.length, length2: comics.data?.series.length ?? 0 })}
              </span>
            </LibraryFilterBar>
            <ActiveFilterChips
              filters={[
                activeFilter("search", query.trim() !== "", t("library.filters.search", { value: query.trim() }), () => setQuery("")),
                activeFilter("publisher", publisherFilter !== "", publisherFilter, () => setPublisherFilter("")),
                activeFilter("state", filter !== "all", t(COMIC_FILTER_LABELS[filter]), () => setFilter("all")),
              ]}
            />
            {notice && (
              <p
                role="status"
                className="border-l-2 border-info bg-info/5 px-3 py-2 text-meta text-ink-2"
              >
                {notice}
              </p>
            )}
            {observe.data?.observe ? (
              <p className="border-l-2 border-warning bg-warning/5 px-3 py-2 text-meta text-ink-2">{t("comicsPage.shadowObserveIsActiveBrowse")}</p>
            ) : null}
            <ComicArtworkSweepStatus started={sweepStarted} />
          </div>
        }
        renderTable={() =>
          visible.length === 0 ? (
            <p className="py-8 text-center text-sm text-ink-3">{t("comicsPage.noComicsMatchTheseFilters")}</p>
          ) : (
            <div className="border-t border-rule">
              <TableBulkBar
                label={t("tableBulk.region", { domain: t("nav.comics") })}
                isAdmin={isAdmin}
                selectedCount={selectedSeries.length}
                onClear={() => setSelected(new Set())}
                actions={[
                  { key: "follow", label: t("tableBulk.follow"), run: () => bulkFollow(true) },
                  { key: "unfollow", label: t("tableBulk.unfollow"), run: () => bulkFollow(false) },
                ]}
                extra={<span className="text-ink-3">{t("tableBulk.noProfiles")}</span>}
              />
              <LibraryTable minWidth={980}>
                <thead>
                  <tr className="border-b border-rule text-left text-label uppercase tracking-label text-ink-3">
                    {isAdmin && (
                      <th className="w-10 py-2 pr-2 font-medium">
                        <BulkAllCheckbox
                          visibleIds={visible.map((series) => series.identity_id)}
                          selected={selected}
                          onChange={(ids) => setSelected(new Set(ids))}
                        />
                      </th>
                    )}
                    <th className="w-40 py-2 pr-3 font-medium">{t("comicsPage.publisher")}</th>
                    <th className="py-2 pr-3 font-medium">{t("comicsPage.comic")}</th>
                    <th className="w-20 py-2 pr-3 text-right font-medium">{t("comicsPage.year")}</th>
                    <th className="w-28 py-2 pr-3 text-right font-medium">{t("comicsPage.have")}</th>
                    <th className="w-24 py-2 pr-3 text-right font-medium">{t("comicsPage.wanted2")}</th>
                    <th className="w-28 py-2 pr-3 font-medium">{t("comicsPage.status")}</th>
                    <th className="w-28 py-2 pr-3 text-right font-medium">{t("comicsPage.sizeOnDisk")}</th>
                    <th className="w-28 py-2 text-right font-medium">{t("comicsPage.monitoring")}</th>
                  </tr>
                </thead>
                <tbody>
                  {visible.map((series) => (
                    <tr
                      key={series.identity_id}
                      className="border-b border-rule align-middle hover:bg-interactive/30"
                    >
                      {isAdmin && (
                        <td className="py-2 pr-2">
                          <BulkRowCheckbox
                            checked={selected.has(series.identity_id)}
                            label={t("tableBulk.selectRow", { title: series.title })}
                            onChange={(checked) => toggleRow(series.identity_id, checked)}
                          />
                        </td>
                      )}
                      <td className="py-2 pr-3 text-ink-2">{series.publisher ?? "—"}</td>
                      <td className="py-2 pr-3">
                        <Link
                          to="/comics/$id"
                          params={{ id: series.identity_id }}
                          className="font-medium text-ink outline-none hover:text-accent focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          {series.title}
                        </Link>
                        {sort === "upcoming" && nextAppearanceDate(series) && (
                          <span className="block text-meta text-ink-3">
                            {t("comicsPage.nextIssueOn", { date: formatDate(nextAppearanceDate(series)!) })}
                          </span>
                        )}
                      </td>
                      <td className="py-2 pr-3 text-right text-meta text-ink-2">
                        {series.start_year ?? "—"}
                      </td>
                      <td className="py-2 pr-3 text-right text-meta text-ink-2">
                        {series.fileCount}/{series.total_issues ?? series.issueCount}
                      </td>
                      <td className="py-2 pr-3 text-right text-meta text-ink-2">
                        {series.wantedCount}
                      </td>
                      <td className="py-2 pr-3 text-ink-2">{comicSeriesStatusLabel(series.status) ?? t("comicsPage.unknown")}</td>
                      <td className="py-2 pr-3 text-right text-meta text-ink-2">
                        {series.sizeBytes == null ? t("comicsPage.unknown2") : formatBytes(series.sizeBytes)}
                      </td>
                      <td className="py-2 text-right">{seriesState(series)}</td>
                    </tr>
                  ))}
                </tbody>
              </LibraryTable>
            </div>
          )
        }
        renderGrid={(_data, dense) =>
          visible.length === 0 ? (
            <p className="py-8 text-center text-sm text-ink-3">{t("comicsPage.noComicsMatchTheseFilters")}</p>
          ) : (
            <PosterGrid dense={dense}>
              {visible.map((series) => (
                <Link
                  key={series.identity_id}
                  to="/comics/$id"
                  params={{ id: series.identity_id }}
                  className="rounded-panel outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                  <PosterCard
                    title={series.title}
                    subtitle={[
                      sort === "upcoming" && nextAppearanceDate(series)
                        ? t("comicsPage.nextIssueOn", { date: formatDate(nextAppearanceDate(series)!) })
                        : null,
                      series.publisher,
                      series.start_year ? String(series.start_year) : null,
                      comicSeriesStatusLabel(series.status),
                      t("residual.value0_value1_issues_f70398", { value0: series.fileCount, value1: series.total_issues ?? series.issueCount }),
                      series.sizeBytes == null ? t("musicTrackFiles.sizeUnknown") : formatBytes(series.sizeBytes),
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                    posterUrl={series.posterUrl}
                    state={seriesState(series)}
                  />
                </Link>
              ))}
            </PosterGrid>
          )
        }
      />

      <WorkspaceDialog
        open={addOpen}
        onClose={() => setAddOpen(false)}
        title={t("comicsPage.addComicSeries")}
        description={t("comicsPage.createTheCanonicalSeriesNow")}
        width="xl"
      >
            <form onSubmit={onSubmit} className="grid gap-3">
              <div className="flex gap-2 border-b border-rule pb-3">
                <Button
                  type="button"
                  variant={addMode === "search" ? "primary" : "ghost"}
                  onClick={() => setAddMode("search")}
                >
                  {t("comicsPage.searchComicVine")}
                </Button>
                <Button
                  type="button"
                  variant={addMode === "manual" ? "primary" : "ghost"}
                  onClick={() => setAddMode("manual")}
                >
                  {t("comicsPage.addManually")}
                </Button>
              </div>
              {addMode === "search" ? (
                <section className="grid gap-2" aria-label={t("comicsPage.searchComicVine")}>
                  <label className="grid gap-1 text-meta text-ink-2">
                    {t("comicsPage.volumeTitleQuery")}
                    <TextInput
                      value={volumeQuery}
                      maxLength={120}
                      onChange={(event) => setVolumeQuery(event.target.value)}
                    />
                  </label>
                  <Button
                    type="button"
                    variant="secondary"
                    disabled={
                      !session.isSuccess ||
                      !isAdmin ||
                      volumeSearch.isPending ||
                      volumeQuery.trim().length < 2
                    }
                    onClick={() => volumeSearch.mutate(volumeQuery.trim())}
                  >
                    {volumeSearch.isPending
                      ? t("comicsPage.searchingVolumes")
                      : t("comicsPage.searchVolumes")}
                  </Button>
                  {volumeSearch.isError && (
                    <p role="alert" className="text-meta text-danger">
                      {volumeSearch.error.message}
                    </p>
                  )}
                  {currentVolumeData && currentVolumeData.candidates.length === 0 && (
                    <p role="status" className="text-meta text-ink-3">
                      {t("comicsPage.noComicVineVolumesFound")}
                    </p>
                  )}
                  {currentVolumeData?.candidates.map((candidate) => (
                    <Button
                      variant="ghost"
                      key={candidate.id}
                      type="button"
                      aria-pressed={selectedVolume?.id === candidate.id}
                      onClick={() => {
                        if (currentRead())
                          setSelectedVolume({ ...candidate, scopeKey: readAuthority });
                      }}
                      className={`flex min-h-11 items-center gap-3 rounded-control border p-2 text-left ${selectedVolume?.id === candidate.id ? "border-accent bg-accent/10" : "border-rule hover:bg-interactive"}`}
                    >
                      {candidate.coverUrl && (
                        <img
                          src={candidate.coverUrl}
                          alt=""
                          loading="lazy"
                          referrerPolicy="no-referrer"
                          className="h-14 w-10 rounded-control object-cover"
                        />
                      )}
                      <span className="min-w-0 flex-1">
                        <strong className="block break-words">{candidate.title}</strong>
                        <span className="text-meta text-ink-3">
                          {[
                            candidate.year,
                            candidate.publisher,
                            candidate.issueCount == null
                              ? null
                              : t("comicsPage.issueCount", { count: candidate.issueCount }),
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </span>
                        <span className="sr-only">{candidate.id}</span>
                      </span>
                    </Button>
                  ))}
                  <p className="text-meta text-ink-3">{t("comicsPage.chooseExactVolume")}</p>
                </section>
              ) : (
                <>
                  <label className="grid gap-1 text-meta text-ink-2">{t("comicsPage.title")}<TextInput
                  autoFocus={autoFocusWithFinePointer()}
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  required
                  placeholder={t("comicsPage.seriesTitle")}
                />
              </label>
              <div className="grid gap-3 sm:grid-cols-[minmax(0,1fr)_8rem]">
                <label className="grid gap-1 text-meta text-ink-2">{t("comicsPage.publisher")}<TextInput
                    value={publisher}
                    onChange={(event) => setPublisher(event.target.value)}
                    placeholder={t("comicsPage.optionalPublisher")}
                  />
                </label>
                <label className="grid gap-1 text-meta text-ink-2">{t("comicsPage.startYear")}<TextInput
                    inputMode="numeric"
                    value={startYear}
                    onChange={(event) =>
                      setStartYear(event.target.value.replace(/\D/g, "").slice(0, 4))
                    }
                    placeholder="2026"
                  />
                </label>
              </div>
                </>
              )}
              <Toggle
                id="comic-add-monitored"
                label={t("comicsPage.monitorNewIssues")}
                checked={monitored}
                onChange={setMonitored}
              />
              {effectsDisabled && <p className="text-meta text-warning">{disabledReason}</p>}
              <div className="flex justify-end gap-2 border-t border-rule pt-3">
                <Button variant="ghost" onClick={() => setAddOpen(false)}>{t("comicsPage.cancel")}</Button>
                <Button
                  type="submit"
                  variant="primary"
                  disabled={effectsDisabled || !(addMode === "search" ? selectedVolume : title.trim()) || add.isPending}
                >
                  {add.isPending ? t("comicsPage.adding") : t("comicsPage.addComic2")}
                </Button>
              </div>
            </form>
      </WorkspaceDialog>
      <div className="mx-auto grid max-w-[1600px] gap-4 px-3 pb-8 md:px-4">
        <ComicCreatorIndex />
        <ComicImportSettings disabled={effectsDisabled} />
      </div>
    </>
  );
}
