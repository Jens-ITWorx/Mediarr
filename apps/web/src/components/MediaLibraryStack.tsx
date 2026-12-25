import { withReadableQueryData, isReadAccessRefusal } from "../lib/cached-read.js";
import sortIcon from "../assets/video-position-sort.png";
import { useEffect, useRef, useState, type ReactNode, type TouchEvent } from "react";
import { formatBytes, formatNumber } from "../lib/format.js";
import { readUiDensity } from "../lib/density.js";
import { headerTotal, readLastTotal, writeLastTotal } from "../lib/library-total-cache.js";
import {
  automaticPhoneColumns,
  columnsAfterPinch,
  PHONE_COLUMNS,
  PHONE_MAX_WIDTH,
  readPhoneColumns,
  touchDistance,
  writePhoneColumns,
  type PhoneColumns,
} from "../lib/phone-columns.js";
import { SavedViews } from "./SavedViews.js";
import type { UseQueryResult } from "@tanstack/react-query";
import { t } from "../i18n/messages.js";
import { ActionMenu, Button, PosterGrid, QueryErrorState, SectionLabel } from "./ui/index.js";
import { Tooltip } from "./ui/Tooltip.js";
import { UiIcon } from "./UiIcon.js";
import { onRovingKeyDown } from "../lib/roving-group.js";
import { ActiveFilterChips, activeFilter } from "./ActiveFilterChips.js";
import {
  filterOptionLabel,
  useLoadMoreSentinel,
  type LibraryList,
  type ListFilter,
  type ListOrder,
  type ListSort,
} from "../lib/library-list.js";

export type Density = "comfortable" | "compact";
/** master TODO 173 — grid (posters) or table (rows) where both are meaningful */
export type ViewMode = "grid" | "table";

export function useViewMode(storageKey: string): [ViewMode, (v: ViewMode) => void] {
  const key = `${storageKey}.view`;
  const [view, setView] = useState<ViewMode>(() => {
    try {
      return localStorage.getItem(key) === "table" ? "table" : "grid";
    } catch {
      return "grid";
    }
  });
  const persist = (next: ViewMode): void => {
    setView(next);
    try {
      localStorage.setItem(key, next);
    } catch {
      /* private mode — view just resets next load */
    }
  };
  return [view, persist];
}

function ViewToggle({ view, onChange }: { view: ViewMode; onChange: (v: ViewMode) => void }) {
  return (
    <div
      role="radiogroup"
      aria-label={t("library.view.label")}
      // MA097: one Tab stop; the arrows choose between grid and table (ARIA radio group)
      onKeyDown={(event) => onRovingKeyDown(event, true)}
      className="flex overflow-hidden rounded-control border border-rule"
    >
      {(["grid", "table"] as const).map((v) => {
        const label = t(v === "grid" ? "library.view.grid" : "library.view.table");
        return (
          <Tooltip key={v} content={label}>
            <button
              type="button"
              role="radio"
              data-roving=""
              tabIndex={view === v ? 0 : -1}
              aria-checked={view === v}
              aria-label={label}
              data-view={v}
              onClick={() => onChange(v)}
              className={`inline-flex min-h-11 min-w-11 items-center justify-center outline-none focus-visible:ring-2 focus-visible:ring-accent md:min-h-8 md:min-w-8 ${view === v ? "bg-interactive font-medium text-ink shadow-e1" : "text-ink-3 hover:bg-interactive/35 hover:text-ink"}`}
            >
              <UiIcon name={v === "grid" ? "grid_view" : "table_rows"} />
            </button>
          </Tooltip>
        );
      })}
    </div>
  );
}

/**
 * Per-stack density preference, persisted per browser and keyed by the stack so each remembers.
 * A stack without its own choice follows the global interface density.
 */
export function useDensity(storageKey: string): [Density, (d: Density) => void] {
  const [density, setDensity] = useState<Density>(() => {
    try {
      const stored = localStorage.getItem(storageKey);
      if (stored === "compact" || stored === "comfortable") return stored;
      return readUiDensity() === "comfortable" ? "comfortable" : "compact";
    } catch {
      return "comfortable";
    }
  });
  const persist = (next: Density): void => {
    setDensity(next);
    try {
      localStorage.setItem(storageKey, next);
    } catch {
      /* private mode — density just resets next load */
    }
  };
  return [density, persist];
}

/** VI124 / MA053: the phone grid's column choice for this library (null = automatic). */
function usePhoneColumns(storageKey: string): [PhoneColumns | null, (next: PhoneColumns) => void] {
  const [columns, setColumns] = useState<PhoneColumns | null>(() => readPhoneColumns(browserStorage(), storageKey));
  return [
    columns,
    (next) => {
      setColumns(next);
      writePhoneColumns(browserStorage(), storageKey, next);
    },
  ];
}

function browserStorage(): Storage | undefined {
  try {
    return typeof window === "undefined" ? undefined : window.localStorage;
  } catch {
    return undefined;
  }
}

/** VI124 / MA053: two-finger pinch on the phone grid steps between 2, 3 and 4 columns. */
function usePinchColumns(
  columns: PhoneColumns | null,
  onChange: (next: PhoneColumns) => void,
  active: boolean
) {
  const gesture = useRef<{ start: number; last: number } | null>(null);
  if (!active) return {};
  const phone = () => typeof window !== "undefined" && window.innerWidth <= PHONE_MAX_WIDTH;
  return {
    onTouchStart: (event: TouchEvent<HTMLDivElement>) => {
      if (event.touches.length !== 2 || !phone()) return;
      const distance = touchDistance(event.touches[0]!, event.touches[1]!);
      gesture.current = { start: distance, last: distance };
    },
    onTouchMove: (event: TouchEvent<HTMLDivElement>) => {
      if (!gesture.current || event.touches.length !== 2) return;
      gesture.current.last = touchDistance(event.touches[0]!, event.touches[1]!);
    },
    onTouchEnd: () => {
      const done = gesture.current;
      gesture.current = null;
      if (!done || done.start <= 0) return;
      const current = columns ?? automaticPhoneColumns(window.innerWidth);
      const next = columnsAfterPinch(current, done.last / done.start);
      if (next !== null) onChange(next);
    },
    onTouchCancel: () => {
      gesture.current = null;
    },
  };
}

/** The same three steps as the pinch, for anyone who does not pinch; shown on phones only. */
function PhoneColumnsPicker({
  columns,
  onChange,
}: {
  columns: PhoneColumns | null;
  onChange: (next: PhoneColumns) => void;
}) {
  return (
    <div role="group" aria-label={t("phoneColumns.label")} className="mt-1 grid gap-1 sm:hidden">
      <span className="text-meta text-ink-3">{t("phoneColumns.label")}</span>
      <div className="grid grid-cols-3 gap-1">
        {PHONE_COLUMNS.map((option) => (
          <Button key={option} variant="ghost" aria-pressed={columns === option} onClick={() => onChange(option)}>
            {t("phoneColumns.option", { count: option })}
          </Button>
        ))}
      </div>
      <span className="text-meta text-ink-3">{t("phoneColumns.pinchHint")}</span>
    </div>
  );
}

function DensityToggle({
  density,
  onChange,
}: {
  density: Density;
  onChange: (d: Density) => void;
}) {
  return (
    <div
      role="group"
      aria-label={t("library.density.label")}
      onKeyDown={(event) => onRovingKeyDown(event)}
      className="grid grid-cols-2 overflow-hidden rounded-control border border-rule text-meta"
    >
      {(["comfortable", "compact"] as const).map((mode) => (
        <button
          key={mode}
          type="button"
          data-roving=""
          tabIndex={density === mode ? 0 : -1}
          aria-pressed={density === mode}
          onClick={() => onChange(mode)}
          className={`min-h-11 px-2.5 py-1 transition-colors md:min-h-8 ${
            density === mode
              ? "bg-interactive font-medium text-ink shadow-e1"
              : "text-ink-3 hover:bg-interactive/35 hover:text-ink"
          }`}
        >
          {t(mode === "comfortable" ? "library.density.comfortable" : "library.density.compact")}
        </button>
      ))}
    </div>
  );
}

/**
 * The one filter row every library uses. Desktop: a single line. Phone: search on its own full-width
 * line, the filters sharing the next, so the content starts high on the screen.
 */
export function LibraryFilterBar({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-wrap items-center gap-2 border-y border-rule py-2 [&>input[type=search]]:min-w-0 [&>input[type=search]]:basis-full sm:[&>input[type=search]]:basis-64 [&>label]:min-w-0 [&>select]:min-w-0 max-sm:[&>label]:flex-1 max-sm:[&>select]:flex-1 max-sm:[&>select]:basis-0 max-sm:[&>label>select]:w-full">
      {children}
    </div>
  );
}

/**
 * Dense media-manager control strip. Search, filter and sort remain server-backed and URL-persisted,
 * but the chrome stays on one compact ruled row on desktop instead of consuming a large card.
 */
export function LibraryListToolbar({
  searchValue,
  onSearchChange,
  filter,
  filters,
  onFilterChange,
  sort,
  order,
  onSortChange,
  filterCounts,
  videoPosition,
}: {
  searchValue: string;
  onSearchChange: (value: string) => void;
  filter: ListFilter;
  filters: readonly ListFilter[];
  onFilterChange: (filter: ListFilter) => void;
  /** VI118: hits per filter option, shown next to each label */
  videoPosition?: boolean | undefined;
  filterCounts?: Record<string, number> | undefined;
  sort: ListSort;
  order: ListOrder;
  onSortChange: (sort: ListSort, order: ListOrder) => void;
}) {
  return (
    <>
      <LibraryFilterBar>
        <input
          type="search"
          aria-label={t("library.search.label")}
          value={searchValue}
          onChange={(e) => onSearchChange(e.target.value)}
          placeholder={t("library.search.placeholder")}
          className="min-h-11 min-w-0 flex-1 rounded-control border border-rule bg-interactive px-3 py-1.5 text-ui outline-none placeholder:text-ink-3 focus:border-accent focus:ring-1 focus:ring-accent sm:max-w-sm md:min-h-8"
        />
        <label className="flex min-w-0 items-center gap-1.5 text-meta text-ink-3">
          <span className="hidden uppercase tracking-label lg:inline">
            {t("library.filter.label")}
          </span>
          <select
            aria-label={t("library.filter.label")}
            value={filter}
            onChange={(event) => onFilterChange(event.target.value as ListFilter)}
            className="min-h-11 rounded-control border border-rule bg-interactive px-2 py-1 text-meta hover:border-accent/50 focus:border-accent focus:outline-none md:min-h-8"
          >
            {filters.map((f) => (
              <option key={f} value={f}>
                {filterOptionLabel(t(`library.filter.${f}`), filterCounts?.[f], formatNumber)}
              </option>
            ))}
          </select>
        </label>
        <label className="flex min-w-0 items-center gap-1.5 text-meta text-ink-3">
          <span className="hidden uppercase tracking-label lg:inline">
            {videoPosition && (
              <img className="mr-1 inline-block" src={sortIcon} alt="" width={10} height={12} />
            )}
            {t("library.sort.label")}
          </span>
          <select
            aria-label={t("library.sort.label")}
            value={`${sort}:${order}`}
            onChange={(e) => {
              const [s, o] = e.target.value.split(":") as [ListSort, ListOrder];
              onSortChange(s, o);
            }}
            className="min-h-11 rounded-control border border-rule bg-interactive px-2 py-1 text-meta hover:border-accent/50 focus:border-accent focus:outline-none md:min-h-8"
          >
            <option value="title:asc">{t("library.sort.titleAsc")}</option>
            <option value="title:desc">{t("library.sort.titleDesc")}</option>
            <option value="year:desc">{t("library.sort.yearDesc")}</option>
            <option value="year:asc">{t("library.sort.yearAsc")}</option>
            <option value="added:desc">{t("library.sort.addedDesc")}</option>
            <option value="added:asc">{t("library.sort.addedAsc")}</option>
            <option value="imported:desc">{t("library.sort.importedDesc")}</option>
            <option value="quality:desc">{t("library.sort.qualityDesc")}</option>
            <option value="quality:asc">{t("library.sort.qualityAsc")}</option>
            <option value="size:desc">{t("mediaLibraryStack.sizeLargestFirst")}</option>
            <option value="size:asc">{t("mediaLibraryStack.sizeSmallestFirst")}</option>
          </select>
        </label>
      </LibraryFilterBar>
      <ActiveFilterChips
        filters={[
          activeFilter(
            "search",
            searchValue.trim() !== "",
            t("library.filters.search", { value: searchValue.trim() }),
            () => onSearchChange("")
          ),
          activeFilter("filter", filter !== "all", t(`library.filter.${filter}`), () =>
            onFilterChange("all")
          ),
        ]}
      />
    </>
  );
}

/** The chrome every stack shares: header (title, count, density, actions), toolbar, body. */
function StackShell({
  title,
  subtitle,
  countLabel,
  storageKey,
  density,
  onDensity,
  view,
  onView,
  actions,
  toolbar,
  positionRail,
  children,
}: {
  title: string;
  subtitle?: string | undefined;
  countLabel?: string | undefined;
  storageKey: string;
  density: Density;
  onDensity: (d: Density) => void;
  view?: ViewMode | undefined;
  onView?: ((v: ViewMode) => void) | undefined;
  actions?: ReactNode | undefined;
  toolbar?: ReactNode | undefined;
  positionRail?: ReactNode | undefined;
  children: ReactNode;
}) {
  const [phoneColumns, setPhoneColumns] = usePhoneColumns(storageKey);
  const pinch = usePinchColumns(phoneColumns, setPhoneColumns, view !== "table");
  return (
    // on a phone the add button floats above the strip: the list ends clear of it
    <div className="mx-auto max-w-[1600px] px-3 pb-12 max-sm:pb-32 md:px-4">
      <header className="flex flex-wrap items-center justify-between gap-2 py-4">
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1">
          <h1 className="text-heading font-light leading-7 tracking-tight md:text-heading md:leading-8">
            {title}
          </h1>
          {countLabel !== undefined && <span className="text-xs text-ink-3">{countLabel}</span>}
          {subtitle && <span className="text-ui text-ink-3">{subtitle}</span>}
        </div>
        <div className="flex max-w-full items-center gap-1.5 max-sm:w-full max-sm:justify-between sm:flex-wrap">
          {/* only the controls scroll on a phone; the menu stays in reach, also at 200% text */}
          <div className="flex items-center gap-1.5 max-sm:relative max-sm:min-w-0 max-sm:overflow-x-auto max-sm:[&>*]:shrink-0 sm:contents">
            {view && onView ? <ViewToggle view={view} onChange={onView} /> : null}
            {actions}
          </div>
          <ActionMenu label={t("library.display")} accessibleLabel={t("library.display.options")}>
            {view !== "table" && (
              <div className="grid gap-1 px-1 pb-1">
                <span className="text-label uppercase tracking-label text-ink-3">
                  {t("library.density.label")}
                </span>
                <DensityToggle density={density} onChange={onDensity} />
                <PhoneColumnsPicker columns={phoneColumns} onChange={setPhoneColumns} />
              </div>
            )}
            <div className="grid gap-1 px-1 pb-1 [&_select]:w-full">
              <span className="text-label uppercase tracking-label text-ink-3">
                {t("savedViews.savedViews")}
              </span>
              <SavedViews />
            </div>
          </ActionMenu>
        </div>
      </header>

      <div
        data-video-library-position={positionRail ? "" : undefined}
        className={positionRail ? "video-position-layout" : undefined}
      >
        <div className="min-w-0">
          {toolbar && <div className="mt-2">{toolbar}</div>}
          <div className="mt-3" data-phone-cols={view === "table" ? undefined : (phoneColumns ?? "auto")} {...pinch}>
            {children}
          </div>
        </div>
        {positionRail && <div className="min-w-0">{positionRail}</div>}
      </div>
    </div>
  );
}

/**
 * The shared first-class media-library shell every domain stack (Movies, Series, Comics, Podcasts,
 * Audiobooks, Books, Games, Creators and Music) is built from the same contract: a titled header,
 * optional grid/table toggle, density control and domain-specific actions over a compact toolbar.
 */
export function MediaLibraryStack<T>({
  title,
  subtitle,
  count,
  storageKey,
  query: sourceQuery,
  isEmpty,
  emptyText,
  emptyState,
  actions,
  toolbar,
  renderGrid,
  renderTable,
}: {
  title: string;
  subtitle?: string | undefined;
  count?: number | undefined;
  storageKey: string;
  query: UseQueryResult<T>;
  isEmpty: (data: T) => boolean;
  emptyText: string;
  /** OM124: a designed first-run state (what the library does, and the first step) instead of the line. */
  emptyState?: ReactNode | undefined;
  actions?: ReactNode | undefined;
  toolbar?: ReactNode | undefined;
  renderGrid: (data: T, dense: boolean) => ReactNode;
  /** Non-paged domains get the same persisted grid/table choice as paged movie/series libraries. */
  renderTable?: ((data: T) => ReactNode) | undefined;
}) {
  const query = withReadableQueryData(sourceQuery);
  const accessRefused = query.isError && isReadAccessRefusal(query.error);
  const [density, setDensity] = useDensity(storageKey);
  const [view, setView] = useViewMode(storageKey);
  const dense = density === "compact";
  return (
    <StackShell
      title={title}
      subtitle={subtitle}
      // No count until the data is in: an empty list while loading would read as "0".
      countLabel={count === undefined || query.data === undefined ? undefined : formatNumber(count)}
      storageKey={storageKey}
      density={density}
      onDensity={setDensity}
      {...(renderTable ? { view, onView: setView } : {})}
      actions={accessRefused ? undefined : actions}
      toolbar={accessRefused ? undefined : toolbar}
    >
      {query.isError && query.data !== undefined && <QueryErrorState error={query.error} onRetry={() => void query.refetch()} />}
      {query.isPending ? (
        <PosterGridSkeleton dense={dense} />
      ) : query.data === undefined ? (
        <QueryErrorState error={query.error} onRetry={() => void query.refetch()} />
      ) : isEmpty(query.data) ? (
        (emptyState ?? <p className="py-8 text-ui text-ink-3">{emptyText}</p>)
      ) : renderTable && view === "table" ? (
        renderTable(query.data)
      ) : (
        renderGrid(query.data, dense)
      )}
    </StackShell>
  );
}

/**
 * The paged variant (P0D): the grid grows as pages load, the header says `filtered of total` when a
 * search/filter narrows the view, and the footer always states `showing loaded of filtered` with a
 * Load-more control (the keyboard/screen-reader path; a sentinel auto-loads for scrolling users).
 */
export function PagedLibraryStack<T>({
  title,
  subtitle,
  storageKey,
  list,
  emptyText,
  actions,
  toolbar,
  positionRail,
  renderGrid,
  renderTable,
  clearFilters,
  addFromSearch,
}: {
  title: string;
  subtitle?: string | undefined;
  storageKey: string;
  list: LibraryList<T>;
  /** VI043: what narrows the view, each with its own way out when nothing is left */
  clearFilters?: { label: string; onClear: () => void }[] | undefined;
  /** VI044: shown when a search finds nothing in the library, e.g. "Search Dune to add" */
  addFromSearch?: ReactNode | undefined;
  emptyText: string;
  actions?: ReactNode | undefined;
  toolbar?: ReactNode | undefined;
  positionRail?: ReactNode | undefined;
  renderGrid: (items: T[], dense: boolean) => ReactNode;
  /** optional row renderer — when given, the header offers a grid/table toggle (master TODO 173) */
  renderTable?: ((items: T[]) => ReactNode) | undefined;
}) {
  const [density, setDensity] = useDensity(storageKey);
  const [view, setView] = useViewMode(storageKey);
  const dense = density === "compact";
  const sentinel = useLoadMoreSentinel(() => list.loadMore(), list.hasMore && !list.isLoadingMore);
  const q = withReadableQueryData(list.query);
  const accessRefused = q.isError && isReadAccessRefusal(q.error);

  // MA051: the last known whole-library total stands in the header until the first page lands
  const [lastTotal] = useState(() => readLastTotal(browserStorage(), storageKey));
  useEffect(() => {
    if (list.total !== undefined) writeLastTotal(browserStorage(), storageKey, list.total);
  }, [list.total, storageKey]);
  const shownTotal = headerTotal(list.total, lastTotal, q.isPending);
  let countLabel: string | undefined;
  if (list.total !== undefined) {
    countLabel =
      list.filteredTotal !== undefined && list.filteredTotal !== list.total
        ? t("library.count.filtered", {
            filtered: formatNumber(list.filteredTotal),
            total: formatNumber(list.total),
          })
        : formatNumber(list.total);
  } else if (shownTotal?.kind === "lastKnown") {
    countLabel = t("library.count.lastKnown", { total: formatNumber(shownTotal.total) });
  }

  return (
    <StackShell
      title={title}
      subtitle={subtitle}
      countLabel={accessRefused ? undefined : countLabel}
      storageKey={storageKey}
      density={density}
      onDensity={setDensity}
      {...(renderTable ? { view, onView: setView } : {})}
      actions={accessRefused ? undefined : actions}
      toolbar={accessRefused ? undefined : toolbar}
      positionRail={accessRefused ? undefined : positionRail}
    >
      {q.isError && q.data !== undefined && list.items.length > 0 && <QueryErrorState error={q.error} onRetry={() => void q.refetch()} />}
      {q.isPending ? (
        <PosterGridSkeleton dense={dense} />
      ) : q.data === undefined || (q.isError && list.items.length === 0) ? (
        <QueryErrorState error={q.error} onRetry={() => void q.refetch()} />
      ) : list.items.length === 0 ? (
        list.filteredTotal === 0 && list.total ? (
          <div className="py-8 text-center">
            <p className="text-sm text-ink-3">
              {clearFilters?.length
                ? t("mav.library.hiddenBy", { count: formatNumber(list.total) })
                : t("library.filter.none")}
            </p>
            {(clearFilters?.length || addFromSearch) && (
              <div className="mt-3 flex flex-wrap items-center justify-center gap-2">
                {clearFilters?.map((filter) => (
                  <Button key={filter.label} variant="secondary" onClick={filter.onClear}>
                    <UiIcon name="filter_alt_off" />
                    {filter.label}
                  </Button>
                ))}
                {addFromSearch}
              </div>
            )}
          </div>
        ) : (
          <p className="py-8 text-center text-sm text-ink-3">{emptyText}</p>
        )
      ) : (
        <>
          {list.hasEarlier && (
            <div className="mb-3 flex justify-center">
              <Button
                variant="secondary"
                disabled={list.isLoadingEarlier || list.isRefreshing}
                onClick={() => list.loadEarlier?.()}
              >
                {t(
                  list.isLoadingEarlier ? "videoPosition.loadingEarlier" : "videoPosition.earlier"
                )}
              </Button>
            </div>
          )}
          <div
            data-library-stack=""
            aria-busy={list.isRefreshing}
            className={
              list.isRefreshing
                ? "opacity-60 transition-opacity duration-150"
                : "transition-opacity duration-150"
            }
          >
            {renderTable && view === "table"
              ? renderTable(list.items)
              : renderGrid(list.items, dense)}
          </div>
          <div ref={sentinel} aria-hidden="true" className="h-px" />
          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            <span className="text-meta text-ink-3" role="status" aria-live="polite">
              {list.windowStart !== undefined
                ? t("videoPosition.window", {
                    start: formatNumber(list.windowStart),
                    end: formatNumber(list.windowEnd ?? 0),
                    total: formatNumber(list.filteredTotal ?? list.loaded),
                  })
                : t("library.count.loaded", {
                    loaded: formatNumber(list.loaded),
                    total: formatNumber(list.filteredTotal ?? list.loaded),
                  })}
            </span>
            {/* FS016: how much disk the current view holds */}
            {list.filteredSizeBytes !== undefined && list.filteredSizeBytes > 0 && (
              <span className="text-meta text-ink-3">
                {t("library.count.size", { size: formatBytes(list.filteredSizeBytes) })}
              </span>
            )}
            {list.hasMore && (
              <Button
                onClick={() => list.loadMore()}
                disabled={list.isLoadingMore}
                className="text-meta"
              >
                {list.isLoadingMore ? t("library.loadMore.loading") : t("library.loadMore")}
              </Button>
            )}
          </div>
        </>
      )}
    </StackShell>
  );
}

/** A quiet skeleton so a slow library page reads as loading art, not a blank void. */
function PosterGridSkeleton({ dense }: { dense: boolean }) {
  return (
    <PosterGrid dense={dense}>
      {Array.from({ length: dense ? 18 : 12 }).map((_, i) => (
        <div key={i} className="flex flex-col gap-1.5">
          <div className="aspect-[2/3] animate-pulse rounded-panel border border-rule bg-interactive motion-reduce:animate-none" />
          <div className="h-3 w-3/4 animate-pulse rounded-control bg-interactive motion-reduce:animate-none" />
        </div>
      ))}
    </PosterGrid>
  );
}

/** A section heading for an "All media" overview that groups several stacks on one page. */
export function StackSectionHeader({ label, count }: { label: string; count?: number }) {
  return (
    <SectionLabel trailing={count !== undefined ? String(count) : undefined}>{label}</SectionLabel>
  );
}
