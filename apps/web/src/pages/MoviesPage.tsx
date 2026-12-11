import { PosterHoverPreview } from "../components/PosterHoverPreview.js";
import { VideoLibraryPosition } from "../components/VideoLibraryPosition.js";
import { parseVideoLibraryJump } from "../lib/video-library-jump.js";
import { mixedReadScope, useSession } from "../auth.js";
import { VideoLibraryFilters } from "../components/VideoLibraryFilters.js";
import { useFacetLabels } from "../lib/use-facet-labels.js";
import type { VideoFacetFamily } from "../lib/video-library-filters.js";
import { hasVideoLibraryFilters } from "../lib/video-library-filters.js";
import { QueryErrorState } from "../components/ui/index.js";
import { LibraryCardActions } from "../components/LibraryCardActions.js";
import { RecentVideoUpgrades } from "../components/RecentVideoUpgrades.js";
import { VideoUpgradeWorklist } from "../components/VideoUpgradeWorklist.js";
import { Fragment, useEffect, useState, type ReactNode } from "react";
import { gridGroup, groupStarts } from "../lib/grid-groups.js";
import { qualityLabel } from "../lib/quality-label.js";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { subtitleFilterLabel } from "../lib/library-natural-query.js";
import { formatBytes, formatDate, formatNumber } from "../lib/format.js";
import { Button, ChoiceInput, PosterCard, PosterGrid, StateChip } from "../components/ui/index.js";
import { LibraryListToolbar, PagedLibraryStack } from "../components/MediaLibraryStack.js";
import { LibraryTable, RowPoster, SortHeader } from "../components/LibraryTable.js";
import { AddTitleFlow } from "../components/AddTitleFlow.js";
import { BulkPasteAdd } from "../components/BulkPasteAdd.js";
import { BulkBar, SelectableCard, useBulkSelection } from "../components/BulkSelection.js";
import { LibraryMassEdit } from "../components/LibraryMassEdit.js";
import { useDebouncedValue, useLibraryList, type ListSearch } from "../lib/library-list.js";
import { invalidateVideoMonitoring } from "../lib/video-monitoring-cache.js";
import { useColumnSet } from "../lib/column-set.js";
import { ColumnPicker } from "../components/ColumnPicker.js";
import { InventoryExport } from "../components/InventoryExport.js";
import type { MovieListRow } from "../lib/response-types.js";
import { watchBadge } from "../lib/watch-state.js";
import { qualitySegments, type QualityTier } from "../lib/quality-bar.js";
import type { ListFilter } from "../lib/library-list.js";
import { movieCardSubtitle, releaseCountdown } from "../lib/movie-card.js";
import { intlLocale, readUiLocale } from "../i18n/locale.js";

const TIER_COLOR: Record<QualityTier, string> = {
  "2160p": "bg-accent",
  "1080p": "bg-info",
  "720p": "bg-warning",
  sd: "bg-ink-3",
};

/** VI042: the library's resolution spread as one thin bar; each tier filters the grid. */
function QualityBar({
  buckets,
  active,
  onPick,
}: {
  buckets: Record<string, number> | undefined;
  active: ListFilter | undefined;
  onPick: (filter: ListFilter) => void;
}) {
  const segments = qualitySegments(buckets);
  if (segments.length === 0) return null;
  return (
    <div className="mb-2" role="group" aria-label={t("moviesPage.qualityBar")}>
      <div aria-hidden="true" className="flex h-1.5 overflow-hidden rounded-control bg-interactive">
        {segments.map((s) => (
          <span
            key={s.tier}
            className={`${TIER_COLOR[s.tier]} ${active && active !== s.filter ? "opacity-40" : ""}`}
            style={{ width: `${s.share}%` }}
          />
        ))}
      </div>
      <div className="mt-1 flex flex-wrap gap-1">
        {segments.map((s) => (
          <Button
            key={s.tier}
            variant="ghost"
            className="px-2 text-meta"
            aria-pressed={active === s.filter}
            onClick={() => onPick(s.filter)}
          >
            <span aria-hidden="true" className={`h-2 w-2 rounded-full ${TIER_COLOR[s.tier]}`} />
            {t(`moviesPage.qualityTier.${s.tier}`, { count: formatNumber(s.count) })}
          </Button>
        ))}
      </div>
    </div>
  );
}

interface MovieRow extends MovieListRow {
  sizeBytes: number | null;
}

const MOVIE_COLUMNS = [
  { id: "title", get label() { return t("moviesPage.title"); }, required: true },
  { id: "year", get label() { return t("moviesPage.year"); } },
  { id: "state", get label() { return t("moviesPage.state"); } },
  { id: "size", get label() { return t("moviesPage.sizeOnDisk"); } },
  { id: "quality", get label() { return t("moviesPage.column.quality"); } },
  { id: "profile", get label() { return t("moviesPage.column.profile"); } },
  { id: "root", get label() { return t("moviesPage.column.root"); } },
  { id: "added", get label() { return t("moviesPage.column.added"); } },
] as const;

function movieState(m: MovieRow): ReactNode {
  if (m.hasFile) return <StateChip tone="success">{t("library.state.available")}</StateChip>;
  // FS001: a wanted movie that is not out yet is not a gap; say when it will be
  if (m.monitored && m.notYetAvailable) {
    const from = m.notYetAvailable.availableFrom;
    // FS011: a release within three months counts down instead of naming a date
    const countdown = releaseCountdown(from, Date.now(), intlLocale(readUiLocale()));
    return (
      <StateChip tone="neutral">
        {countdown
          ? t("library.state.outIn", { when: countdown })
          : from
            ? t("library.state.notYetFrom", { date: formatDate(from) })
            : t("library.state.notYet")}
      </StateChip>
    );
  }
  if (m.monitored) return <StateChip tone="wanted">{t("library.state.wanted")}</StateChip>;
  return <StateChip tone="neutral">{t("library.state.unmonitored")}</StateChip>;
}

/**
 * Movies stack (P0D): the view state (search, filter, sort) lives in the URL so it survives reload,
 * Back/Forward and sharing; the server narrows and pages; the grid grows as the operator scrolls
 * and always says how much of the filtered library is on screen.
 */
export function MoviesPage() {
  const search = useSearch({ from: "/movies" }) as ListSearch, navigate = useNavigate();
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined), role = session.data?.user.role;
  if (search.recentUpgraded) return <RecentVideoUpgrades libraryFiltersSaved={(hasVideoLibraryFilters(search) || !!parseVideoLibraryJump({ ...search }))} kind="movie" q={search.q ?? ""} days={search.upgradeDays ?? 7}
    onQueryChange={q => void navigate({ to: "/movies", search: (prev: ListSearch) => ({ ...prev, jumpLetter: undefined, jumpDecade: undefined, q: q || undefined }), replace: true })}
    onDaysChange={days => void navigate({ to: "/movies", search: (prev: ListSearch) => ({ ...prev, upgradeDays: days === 7 ? undefined : days }), replace: true })}
    onReturn={() => void navigate({ to: "/movies", search: (prev: ListSearch) => ({ ...prev, recentUpgraded: undefined, upgradeDays: undefined }) })} />;
  if (search.upgrade) return <VideoUpgradeWorklist libraryFiltersSaved={(hasVideoLibraryFilters(search) || !!parseVideoLibraryJump({ ...search }))} kind="movie" q={search.q ?? ""}
    onQueryChange={q => void navigate({ to: "/movies", search: (prev: ListSearch) => ({ ...prev, jumpLetter: undefined, jumpDecade: undefined, q: q || undefined }), replace: true })}
    onReturn={() => void navigate({ to: "/movies", search: (prev: ListSearch) => ({ ...prev, upgrade: undefined }) })} />;
  if (session.isError) return <QueryErrorState error={session.error} onRetry={() => void session.refetch()} code="MOVIES-SESSION" />;
  if (!scope || !role) return <p role="status">{t("videoLibrary.loading")}</p>;
  return <MoviesLibraryPage key={JSON.stringify([...scope, role])} scope={scope} role={role} />;
}
function MoviesLibraryPage({ scope, role }: { scope: readonly [string, boolean]; role: string }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const search = useSearch({ from: "/movies" }) as ListSearch;
  const [typed, setTyped] = useState(search.q ?? "");
  useEffect(() => setTyped(search.q ?? ""), [search.q]);
  const debouncedQ = useDebouncedValue(typed.trim(), 300);
  const effective: ListSearch = {
    ...search,
    ...(debouncedQ ? { q: debouncedQ } : { q: undefined }),
  };
  const list = useLibraryList<MovieRow>("/movies", "movies", effective, { scope, role, videoJump: true });
  const [facetLabel, rememberFacetLabel] = useFacetLabels(JSON.stringify([...scope, role]));
  const [openFacets, setOpenFacets] = useState<VideoFacetFamily[]>([]);
  const [moreFiltersOpen, setMoreFiltersOpen] = useState(false);
  const activeAdvancedCount = [
    search.genre,
    search.decade,
    search.year,
    search.subtitle,
    search.rootFolderId,
    search.representationProfileId,
    search.filter && ["2160p", "1080p", "720p", "sd"].includes(search.filter) ? search.filter : undefined,
  ].filter((value) => value !== undefined).length;
  const showAdvanced = moreFiltersOpen || activeAdvancedCount > 0;
  const bulk = useBulkSelection();
  const [columns, toggleColumn] = useColumnSet("mediarr.movies.columns", MOVIE_COLUMNS);
  const [addRequest, setAddRequest] = useState<{ term: string; nonce: number } | null>(null);

  const setSearch = (patch: Partial<ListSearch>): void => {
    void navigate({
      to: "/movies",
      search: (prev: ListSearch) => {
        const next: ListSearch = { ...prev, jumpLetter: undefined, jumpDecade: undefined, ...patch };
        for (const k of Object.keys(next) as (keyof ListSearch)[])
          if (!next[k] || next[k] === "all") delete next[k];
        return next;
      },
      replace: true,
    });
  };
  return (
    <PagedLibraryStack
      title={t("nav.movies")}
      storageKey="mediarr.movies.density"
      list={list}
      positionRail={(effective.sort ?? "title") === "title" || effective.sort === "year" ? <VideoLibraryPosition key={JSON.stringify([...scope, role, effective.q, effective.filter, effective.sort, effective.order, effective.genre, effective.decade, effective.rootFolderId, effective.representationProfileId])} index={list.videoJumpIndex} result={list.videoJumpResult} busy={bulk.busy || list.query.isFetching || list.isRefreshing} onJump={selection => { if (bulk.busy) return; void navigate({ to: "/movies", search: (prev: ListSearch) => ({ ...prev, jumpLetter: selection.kind === "letter" ? selection.token : undefined, jumpDecade: selection.kind === "decade" ? selection.token : undefined }), replace: false }); }} /> : undefined}
      emptyText={t("library.movies.empty")}
      clearFilters={[
        ...(search.q
          ? [{ label: t("mav.library.clearSearch", { q: search.q }), onClear: () => { setTyped(""); setSearch({ q: undefined }); } }]
          : []),
        ...(search.filter && search.filter !== "all"
          ? [{ label: t("mav.library.clearFilter", { filter: t(`library.filter.${search.filter}`) }), onClear: () => setSearch({ filter: "all" }) }]
          : []),
        ...(search.genre ? [{ label: t("videoLibrary.active", { family: t("videoLibrary.genre"), value: search.genre }), onClear: () => setSearch({ genre: undefined }) }] : []),
        ...(search.decade !== undefined ? [{ label: t("videoLibrary.active", { family: t("videoLibrary.decade"), value: `${search.decade}–${search.decade + 9}` }), onClear: () => setSearch({ decade: undefined }) }] : []),
        ...(search.year !== undefined ? [{ label: t("videoLibrary.active", { family: t("naturalQuery.yearFamily"), value: String(search.year) }), onClear: () => setSearch({ year: undefined }) }] : []),
        ...(search.subtitle ? [{ label: subtitleFilterLabel(search.subtitle), onClear: () => setSearch({ subtitle: undefined }) }] : []),
        ...(search.rootFolderId ? [{ label: t("videoLibrary.active", { family: t("videoLibrary.root"), value: facetLabel("root", search.rootFolderId) }), onClear: () => setSearch({ rootFolderId: undefined }) }] : []),
        ...(search.representationProfileId ? [{ label: t("videoLibrary.active", { family: t("videoLibrary.profile"), value: facetLabel("profile", search.representationProfileId) }), onClear: () => setSearch({ representationProfileId: undefined }) }] : []),
      ]}
      addFromSearch={
        search.q ? (
          <Button variant="primary" onClick={() => setAddRequest({ term: search.q ?? "", nonce: Date.now() })}>
            {t("mav.library.searchToAdd", { term: search.q })}
          </Button>
        ) : undefined
      }
      actions={
        <div className="flex flex-wrap items-center justify-end gap-1.5">
          <AddTitleFlow
            domain="movie"
            onAdded={() => void qc.invalidateQueries({ queryKey: ["movies"] })}
            openRequest={addRequest}
          />
          <BulkPasteAdd domain="movie" onAdded={() => void qc.invalidateQueries({ queryKey: ["movies"] })} />
          <Link
            to="/restore-rebuild"
            className="flex min-h-11 items-center rounded-control border border-rule-strong px-3 py-2 text-meta text-ink hover:bg-interactive md:min-h-8 md:py-1.5"
          >{t("moviesPage.importExisting")}</Link>
          <BulkBar
            endpoint="/movies/bulk"
            minimumAvailability
            selection={bulk}
            loadedIds={list.items.map((x) => x.id)}
            matchingTotal={list.filteredTotal}
            onDone={() => void invalidateVideoMonitoring(qc, "movie")}
          />
          <LibraryMassEdit
            kind="movie"
            selection={bulk}
            onDone={() => void qc.invalidateQueries({ queryKey: ["movies"] })}
          />
        </div>
      }
      toolbar={
        <>
        <LibraryListToolbar
          videoPosition
          searchValue={typed}
          onSearchChange={(v) => {
            setTyped(v);
            setSearch({ q: v.trim() || undefined });
          }}
          filter={search.filter ?? "all"}
          filters={["all", "monitored", "missing", "notyet", "available", "unmonitored", "unwatched", "watched", "noartwork"]}
          filterCounts={list.filterCounts}
          onFilterChange={(f) => setSearch({ filter: f })}
          sort={search.sort ?? "title"}
          order={search.order ?? "asc"}
          onSortChange={(sort, order) => setSearch({ sort, order })}
        />
        <div className="mb-2 flex flex-wrap items-center gap-1.5">
          <Button
            variant={showAdvanced ? "secondary" : "ghost"}
            aria-expanded={showAdvanced}
            onClick={() => setMoreFiltersOpen((open) => !open)}
          >
            {activeAdvancedCount > 0
              ? t("ux.library.moreFiltersActive", { count: activeAdvancedCount })
              : t("ux.library.moreFilters")}
          </Button>
          <Button variant="ghost" disabled={bulk.busy} aria-pressed={false}
            onClick={() => void navigate({ to: "/movies", search: (prev: ListSearch) => ({ ...prev, recentUpgraded: true, upgradeDays: undefined }) })}>{t("recordedUpgrade.openRecent")}</Button>
          <Button variant="ghost" disabled={bulk.busy} aria-pressed={false}
            onClick={() => void navigate({ to: "/movies", search: (prev: ListSearch) => ({ ...prev, upgrade: true }) })}>{t("videoUpgrade.open")}</Button>
          <div className="ml-auto">
            <InventoryExport kind="movie" path="/movies" listKey="movies" search={effective} scope={scope} role={role} />
          </div>
        </div>
        {showAdvanced && (
          <div className="mb-3 rounded-panel border border-rule bg-raised/40 p-3">
            <QualityBar
              buckets={list.qualityBuckets}
              active={search.filter}
              onPick={(filter) => setSearch({ filter: search.filter === filter ? "all" : filter })}
            />
            <VideoLibraryFilters key={JSON.stringify([...scope, role, effective])} path="/movies" search={effective} scope={scope} role={role} onLabel={rememberFacetLabel} openFamilies={openFacets} onOpenFamilies={setOpenFacets} busy={list.query.isRefetching || list.query.isPlaceholderData || list.query.isPending} unavailable={list.query.isError} onChange={setSearch} />
          </div>
        )}
        {list.videoJumpResult && list.videoJumpResult.state !== "positioned" && <p className="my-2 text-meta text-ink-2" role="status">{t("videoPosition.notAvailable")}</p>}
        </>
      }
      renderTable={(items) => (
        <div>
          <ColumnPicker columns={MOVIE_COLUMNS} visible={columns} onToggle={toggleColumn} />
          <LibraryTable minWidth={860}>
            <thead>
              <tr className="border-b border-rule text-left text-label uppercase tracking-label text-ink-3">
                {bulk.active && <th className="w-8 py-2" />}
                <SortHeader label={t("library.table.title")} active={(search.sort ?? "title") === "title"} direction={search.order ?? "asc"} onSort={(order) => setSearch({ sort: "title", order })} className="pr-3" />
                {columns.has("year") && (
                  <SortHeader label={t("library.table.year")} active={(search.sort ?? "title") === "year"} direction={search.order ?? "asc"} onSort={(order) => setSearch({ sort: "year", order })} className="pr-3" />
                )}
                {columns.has("state") && (
                  <th className="py-2 font-medium">{t("library.table.state")}</th>
                )}
                {columns.has("size") && <SortHeader label={t("moviesPage.sizeOnDisk")} active={(search.sort ?? "title") === "size"} direction={search.order ?? "asc"} onSort={(order) => setSearch({ sort: "size", order })} align="right" />}
                {columns.has("quality") && (
                  <th className="py-2 pl-3 font-medium">{t("moviesPage.column.quality")}</th>
                )}
                {columns.has("profile") && (
                  <th className="py-2 pl-3 font-medium">{t("moviesPage.column.profile")}</th>
                )}
                {columns.has("root") && (
                  <th className="py-2 pl-3 font-medium">{t("moviesPage.column.root")}</th>
                )}
                {columns.has("added") && (
                  <th className="py-2 pl-3 font-medium">{t("moviesPage.column.added")}</th>
                )}
              </tr>
            </thead>
            <tbody>
              {items.map((m) => (
                <tr
                  key={m.id}
                  data-library-id={m.id}
                  className={`border-b border-rule last:border-b-0 hover:bg-interactive/35 ${bulk.selected.has(m.id) ? "bg-accent-muted/30" : ""}`}
                >
                  {bulk.active && (
                    <td className="py-1.5">
                      <ChoiceInput
                        type="checkbox"
                        checked={bulk.selected.has(m.id)}
                        onChange={() => bulk.toggle(m.id)}
                        aria-label={t("bulk.select", { title: m.title })}
                        className="size-4"
                      />
                    </td>
                  )}
                  <td className="py-1.5 pr-3">
                    <span className="flex items-center gap-2">
                      <RowPoster url={m.posterUrl} />
                      <Link
                        to="/movie/$id"
                        params={{ id: m.id }}
                        className="rounded-control font-medium outline-none hover:text-accent focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        {m.title}
                      </Link>
                    </span>
                  </td>
                  {columns.has("year") && (
                    <td className="py-1.5 pr-3 text-meta text-ink-2">
                      {m.year ?? "—"}
                    </td>
                  )}
                  {columns.has("state") && <td className="py-1.5">{movieState(m)}</td>}
                  {columns.has("size") && (
                    <td className="py-1.5 text-right">
                      {m.sizeBytes == null ? t("moviesPage.unknown") : formatBytes(m.sizeBytes)}
                    </td>
                  )}
                  {columns.has("quality") && (
                    <td className="py-1.5 pl-3 text-meta text-ink-2">{qualityLabel(m.quality) ?? "—"}</td>
                  )}
                  {columns.has("profile") && (
                    <td className="py-1.5 pl-3 text-meta text-ink-2">{m.profileName ?? "—"}</td>
                  )}
                  {columns.has("root") && (
                    <td className="max-w-48 truncate py-1.5 pl-3 text-meta text-ink-2">
                      {m.rootFolder ?? "—"}
                    </td>
                  )}
                  {columns.has("added") && (
                    <td className="py-1.5 pl-3 text-meta text-ink-2">
                      {m.addedAt ? formatDate(m.addedAt) : "—"}
                    </td>
                  )}
                </tr>
              ))}
            </tbody>
          </LibraryTable>
        </div>
      )}
      renderGrid={(items, dense) => {
        // VI041: a year sort reads in decades, a date-added sort in this week and then months
        const headings = groupStarts(items, (row) => gridGroup(search.sort, row, intlLocale(readUiLocale())));
        return (
        <PosterGrid dense={dense}>
          {items.map((m) => (
            <Fragment key={m.id}>
            {headings.has(m.id) && (
              <h3 className="col-span-full mt-2 border-b border-rule pb-1 text-meta font-semibold text-ink-2 first:mt-0">
                {headings.get(m.id)}
              </h3>
            )}
            <SelectableCard
              id={m.id}
              label={m.title}
              active={bulk.active}
              selected={bulk.selected.has(m.id)}
              onToggle={bulk.toggle}
              onStartSelection={bulk.startWith}
            >
              <PosterHoverPreview kind="movie" id={m.id}>
              <Link
                data-library-id={m.id}
                to="/movie/$id"
                params={{ id: m.id }}
                className="block rounded-panel outline-none [contain-intrinsic-size:auto_360px] [content-visibility:auto] focus-visible:ring-2 focus-visible:ring-accent"
              >
                <PosterCard
                  title={m.title}
                  subtitle={movieCardSubtitle(m, search.sort, t("musicTrackFiles.sizeUnknown"))}
                  posterUrl={m.posterUrl}
                  state={movieState(m)}
                  dimmed={!m.monitored}
                  watch={watchBadge(m)}
                />
              </Link>
              {!bulk.active && <LibraryCardActions kind="movie" id={m.id} itemTitle={m.title} monitored={m.monitored} selection={bulk} />}
              </PosterHoverPreview>
            </SelectableCard>
            </Fragment>
          ))}
        </PosterGrid>
        );
      }}
    />
  );
}
