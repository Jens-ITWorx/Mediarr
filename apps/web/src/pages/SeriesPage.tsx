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
import { intlLocale, readUiLocale } from "../i18n/locale.js";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { subtitleFilterLabel } from "../lib/library-natural-query.js";
import { cardSize, formatBytes, formatDate } from "../lib/format.js";
import { Button, ChoiceInput, IconStateChip, PosterCard, PosterGrid } from "../components/ui/index.js";
import { LibraryListToolbar, PagedLibraryStack } from "../components/MediaLibraryStack.js";
import { LibraryTable, RowPoster, SortHeader } from "../components/LibraryTable.js";
import { AddTitleFlow } from "../components/AddTitleFlow.js";
import { BulkPasteAdd } from "../components/BulkPasteAdd.js";
import { BulkBar, SelectableCard, useBulkSelection } from "../components/BulkSelection.js";
import { LibraryMassEdit } from "../components/LibraryMassEdit.js";
import { useDebouncedValue, useLibraryList, type ListSearch } from "../lib/library-list.js";
import { invalidateVideoMonitoring } from "../lib/video-monitoring-cache.js";
import { seriesDesiredState, type SeriesDesiredState } from "../lib/series-desired-state.js";
import { useColumnSet } from "../lib/column-set.js";
import { ColumnPicker } from "../components/ColumnPicker.js";
import { InventoryExport } from "../components/InventoryExport.js";
import { watchBadge, type WatchState } from "../lib/watch-state.js";
import { endedSeriesGap } from "../lib/ended-series-gap.js";

interface SeriesRow extends SeriesDesiredState {
  sizeBytes: number | null;
  id: string;
  title: string;
  year: number | null;
  posterUrl: string | null;
  episodeCount: number;
  episodeFileCount: number;
  watchState?: WatchState;
  watchedEpisodeCount?: number;
  ended?: boolean;
  /** VI041: when the series was added; absent on older servers */
  addedAt?: string | null;
  /** FS015: the next episode's air date; absent on older servers */
  nextAirDate?: string | null;
}

const SERIES_COLUMNS = [
  { id: "title", get label() { return t("seriesPage.title"); }, required: true },
  { id: "year", get label() { return t("seriesPage.year"); } },
  { id: "episodes", get label() { return t("seriesPage.episodes"); } },
  { id: "next", get label() { return t("seriesPage.nextAiring"); } },
  { id: "state", get label() { return t("seriesPage.state"); } },
  { id: "size", get label() { return t("seriesPage.sizeOnDisk"); } },
] as const;

function seriesState(s: SeriesRow): ReactNode {
  const state = seriesDesiredState(s);
  const chip = <IconStateChip tone={state.tone} label={state.label} icon={state.icon} />;
  // FS105: an ended series says so beside its state, unless the state already reads "finished"
  if (s.ended !== true || state.icon === "task_alt") return chip;
  const gap = endedSeriesGap(s); // FE062
  return (
    <span className="inline-flex flex-wrap items-center gap-1.5">
      {chip}
      <span className="text-meta text-ink-3">{t("seriesHero.status.ended")}</span>
      {gap !== null && <span className="text-meta text-warning">{t("seriesPage.endedGap", { count: gap })}</span>}
    </span>
  );
}

/** TV series stack (P0D) — URL-synced view state, server-side narrowing, growing grid. */
export function SeriesPage() {
  const search = useSearch({ from: "/series" }) as ListSearch, navigate = useNavigate();
  const session = useSession(), scope = mixedReadScope(session.isSuccess ? session.data : undefined), role = session.data?.user.role;
  if (search.recentUpgraded) return <RecentVideoUpgrades libraryFiltersSaved={(hasVideoLibraryFilters(search) || !!parseVideoLibraryJump({ ...search }))} kind="series" q={search.q ?? ""} days={search.upgradeDays ?? 7}
    onQueryChange={q => void navigate({ to: "/series", search: (prev: ListSearch) => ({ ...prev, jumpLetter: undefined, jumpDecade: undefined, q: q || undefined }), replace: true })}
    onDaysChange={days => void navigate({ to: "/series", search: (prev: ListSearch) => ({ ...prev, upgradeDays: days === 7 ? undefined : days }), replace: true })}
    onReturn={() => void navigate({ to: "/series", search: (prev: ListSearch) => ({ ...prev, recentUpgraded: undefined, upgradeDays: undefined }) })} />;
  if (search.upgrade) return <VideoUpgradeWorklist libraryFiltersSaved={(hasVideoLibraryFilters(search) || !!parseVideoLibraryJump({ ...search }))} kind="series" q={search.q ?? ""}
    onQueryChange={q => void navigate({ to: "/series", search: (prev: ListSearch) => ({ ...prev, jumpLetter: undefined, jumpDecade: undefined, q: q || undefined }), replace: true })}
    onReturn={() => void navigate({ to: "/series", search: (prev: ListSearch) => ({ ...prev, upgrade: undefined }) })} />;
  if (session.isError) return <QueryErrorState error={session.error} onRetry={() => void session.refetch()} code="SERIES-SESSION" />;
  if (!scope || !role) return <p role="status">{t("videoLibrary.loading")}</p>;
  return <SeriesLibraryPage key={JSON.stringify([...scope, role])} scope={scope} role={role} />;
}
function SeriesLibraryPage({ scope, role }: { scope: readonly [string, boolean]; role: string }) {
  const qc = useQueryClient();
  const navigate = useNavigate();
  const search = useSearch({ from: "/series" }) as ListSearch;
  const [typed, setTyped] = useState(search.q ?? "");
  useEffect(() => setTyped(search.q ?? ""), [search.q]);
  const debouncedQ = useDebouncedValue(typed.trim(), 300);
  const effective: ListSearch = {
    ...search,
    ...(debouncedQ ? { q: debouncedQ } : { q: undefined }),
  };
  const list = useLibraryList<SeriesRow>("/series", "series", effective, { scope, role, videoJump: true });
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
  ].filter((value) => value !== undefined).length;
  const showAdvanced = moreFiltersOpen || activeAdvancedCount > 0;
  const bulk = useBulkSelection();
  const [columns, toggleColumn] = useColumnSet("mediarr.series.columns", SERIES_COLUMNS);
  const [addRequest, setAddRequest] = useState<{ term: string; nonce: number } | null>(null);

  const setSearch = (patch: Partial<ListSearch>): void => {
    void navigate({
      to: "/series",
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
      title={t("nav.series")}
      storageKey="mediarr.series.density"
      list={list}
      positionRail={(effective.sort ?? "title") === "title" || effective.sort === "year" ? <VideoLibraryPosition key={JSON.stringify([...scope, role, effective.q, effective.filter, effective.sort, effective.order, effective.genre, effective.decade, effective.rootFolderId, effective.representationProfileId])} index={list.videoJumpIndex} result={list.videoJumpResult} busy={bulk.busy || list.query.isFetching || list.isRefreshing} onJump={selection => { if (bulk.busy) return; void navigate({ to: "/series", search: (prev: ListSearch) => ({ ...prev, jumpLetter: selection.kind === "letter" ? selection.token : undefined, jumpDecade: selection.kind === "decade" ? selection.token : undefined }), replace: false }); }} /> : undefined}
      emptyText={t("library.series.empty")}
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
            domain="series"
            onAdded={() => void qc.invalidateQueries({ queryKey: ["series"] })}
            openRequest={addRequest}
          />
          <BulkPasteAdd domain="series" onAdded={() => void qc.invalidateQueries({ queryKey: ["series"] })} />
          <Link
            to="/restore-rebuild"
            className="flex min-h-11 items-center rounded-control border border-rule-strong px-3 py-2 text-meta text-ink hover:bg-interactive md:min-h-8 md:py-1.5"
          >{t("seriesPage.importExisting")}</Link>
          <BulkBar
            endpoint="/series/bulk"
            selection={bulk}
            loadedIds={list.items.map((x) => x.id)}
            matchingTotal={list.filteredTotal}
            onDone={() => void invalidateVideoMonitoring(qc, "series")}
          />
          <LibraryMassEdit
            kind="series"
            selection={bulk}
            onDone={() => void qc.invalidateQueries({ queryKey: ["series"] })}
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
          filters={["all", "monitored", "missing", "available", "unmonitored", "unwatched", "partial", "watched", "noartwork"]}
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
            onClick={() => void navigate({ to: "/series", search: (prev: ListSearch) => ({ ...prev, recentUpgraded: true, upgradeDays: undefined }) })}>{t("recordedUpgrade.openRecent")}</Button>
          <Button variant="ghost" disabled={bulk.busy} aria-pressed={false}
            onClick={() => void navigate({ to: "/series", search: (prev: ListSearch) => ({ ...prev, upgrade: true }) })}>{t("videoUpgrade.open")}</Button>
          <div className="ml-auto">
            <InventoryExport kind="series" path="/series" listKey="series" search={effective} scope={scope} role={role} />
          </div>
        </div>
        {showAdvanced && (
          <div className="mb-3 rounded-panel border border-rule bg-raised/40 p-3">
            <VideoLibraryFilters key={JSON.stringify([...scope, role, effective])} path="/series" search={effective} scope={scope} role={role} onLabel={rememberFacetLabel} openFamilies={openFacets} onOpenFamilies={setOpenFacets} busy={list.query.isRefetching || list.query.isPlaceholderData || list.query.isPending} unavailable={list.query.isError} onChange={setSearch} />
          </div>
        )}
        {list.videoJumpResult && list.videoJumpResult.state !== "positioned" && <p className="my-2 text-meta text-ink-2" role="status">{t("videoPosition.notAvailable")}</p>}
        </>
      }
      renderTable={(items) => (
        <div>
          <ColumnPicker columns={SERIES_COLUMNS} visible={columns} onToggle={toggleColumn} />
          <LibraryTable minWidth={640}>
            <thead>
              <tr className="border-b border-rule text-left text-label uppercase tracking-label text-ink-3">
                {bulk.active && <th className="w-8 py-2" />}
                <SortHeader label={t("library.table.title")} active={(search.sort ?? "title") === "title"} direction={search.order ?? "asc"} onSort={(order) => setSearch({ sort: "title", order })} className="pr-3" />
                {columns.has("year") && (
                  <SortHeader label={t("library.table.year")} active={(search.sort ?? "title") === "year"} direction={search.order ?? "asc"} onSort={(order) => setSearch({ sort: "year", order })} className="pr-3" />
                )}
                {columns.has("episodes") && (
                  <th className="py-2 pr-3 font-medium">{t("library.table.episodes")}</th>
                )}
                {columns.has("next") && (
                  <th className="py-2 pr-3 font-medium">{t("seriesPage.nextAiring")}</th>
                )}
                {columns.has("state") && (
                  <th className="py-2 font-medium">{t("library.table.state")}</th>
                )}
                {columns.has("size") && <SortHeader label={t("seriesPage.sizeOnDisk")} active={(search.sort ?? "title") === "size"} direction={search.order ?? "asc"} onSort={(order) => setSearch({ sort: "size", order })} align="right" />}
              </tr>
            </thead>
            <tbody>
              {items.map((s) => (
                <tr
                  key={s.id}
                  data-library-id={s.id}
                  className={`border-b border-rule last:border-b-0 hover:bg-interactive/35 ${bulk.selected.has(s.id) ? "bg-accent-muted/30" : ""}`}
                >
                  {bulk.active && (
                    <td className="py-1.5">
                      <ChoiceInput
                        type="checkbox"
                        checked={bulk.selected.has(s.id)}
                        onChange={() => bulk.toggle(s.id)}
                        aria-label={t("bulk.select", { title: s.title })}
                        className="size-4"
                      />
                    </td>
                  )}
                  <td className="py-1.5 pr-3">
                    <span className="flex items-center gap-2">
                      <RowPoster url={s.posterUrl} />
                      <Link
                        to="/series/$id"
                        params={{ id: s.id }}
                        className="rounded-control font-medium outline-none hover:text-accent focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        {s.title}
                      </Link>
                    </span>
                  </td>
                  {columns.has("year") && (
                    <td className="py-1.5 pr-3 text-meta text-ink-2">
                      {s.year ?? "—"}
                    </td>
                  )}
                  {columns.has("episodes") && (
                    <td className="py-1.5 pr-3 text-meta text-ink-2">
                      {s.desiredEpisodeCount > 0
                        ? t("seriesPage.desiredCurrent", { completeEpisodeCount: s.completeEpisodeCount, desiredEpisodeCount: s.desiredEpisodeCount })
                        : t("seriesPage.noAiredDemand")}
                    </td>
                  )}
                  {columns.has("next") && (
                    <td className="py-1.5 pr-3 text-meta text-ink-2">
                      {s.nextAirDate ? formatDate(s.nextAirDate.slice(0, 10)) : "—"}
                    </td>
                  )}
                  {columns.has("state") && <td className="py-1.5">{seriesState(s)}</td>}
                  {columns.has("size") && (
                    <td className="py-1.5 text-right">
                      {s.sizeBytes == null ? t("seriesPage.unknown") : formatBytes(s.sizeBytes)}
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
        <PosterGrid dense={dense} minCardWidth={180}>
          {items.map((s) => (
            <Fragment key={s.id}>
            {headings.has(s.id) && (
              <h3 className="col-span-full mt-2 border-b border-rule pb-1 text-meta font-semibold text-ink-2 first:mt-0">
                {headings.get(s.id)}
              </h3>
            )}
            <SelectableCard
              id={s.id}
              label={s.title}
              active={bulk.active}
              selected={bulk.selected.has(s.id)}
              onToggle={bulk.toggle}
              onStartSelection={bulk.startWith}
            >
              <PosterHoverPreview kind="series" id={s.id}>
              <Link
                data-library-id={s.id}
                to="/series/$id"
                params={{ id: s.id }}
                className="block rounded-panel outline-none [contain-intrinsic-size:auto_360px] [content-visibility:auto] focus-visible:ring-2 focus-visible:ring-accent"
              >
                <PosterCard
                  aspect="poster"
                  title={s.title}
                  subtitle={[s.year, cardSize(s.sizeBytes, t("musicTrackFiles.sizeUnknown"))].filter(value => value != null).join(" · ")}
                  posterUrl={s.posterUrl}
                  state={seriesState(s)}
                  dimmed={!s.monitored}
                  watch={watchBadge(s)}
                />
              </Link>
              {!bulk.active && <LibraryCardActions kind="series" id={s.id} itemTitle={s.title} monitored={s.monitored} selection={bulk} />}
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
