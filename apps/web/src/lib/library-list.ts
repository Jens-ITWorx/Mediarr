import { useEffect, useMemo, useRef, useState } from "react";
import {
  keepPreviousData,
  useInfiniteQuery,
  useQueryClient,
  type UseInfiniteQueryResult,
} from "@tanstack/react-query";
import { api } from "./api.js";
import type { ListSearch } from "./library-list-search.js";
import { isCurrentMixedReadScope } from "../auth.js";
import { t } from "../i18n/messages.js";
import { useLibraryReturn } from "./use-library-return.js";
import {
  libraryListParams,
} from "./video-library-filters.js";
import {
  appendInitialVideoLibraryJumpHint,
  bindVideoLibraryJump,
  parseVideoLibraryJump,
  readVideoLibraryJumpIndex,
  serializeVideoLibraryJump,
  stripVideoLibraryJumpHints,
  type VideoLibraryJumpIndex,
  type VideoLibraryJumpResult,
} from "./video-library-jump.js";

/**
 * P0D — one paging contract for every library stack. The server narrows (search, filter, sort) and
 * pages; the browser accumulates pages through `useInfiniteQuery`, so a 1 500-movie or 40 000-track
 * library is never silently cut at a single response. Every request carries the query's abort signal
 * (a superseded search is cancelled, not raced), and the hook reports `loaded / filteredTotal` so the
 * page can always say how much of the view is on screen.
 */

export { LIST_FILTERS, LIST_SORTS, parseListSearch } from "./library-list-search.js";
export type { ListSearch, ListFilter, ListSort, ListOrder } from "./library-list-search.js";

export interface ListPage<T> {
  items: T[];
  total: number;
  filteredTotal: number;
  offset: number;
  limit: number;
  /** VI042: whole-library facets the server sends with the first page (e.g. `qualityBuckets`) */
  qualityBuckets?: Record<string, number> | undefined;
  /** VI118: hits per state filter within the current search, first page only */
  filterCounts?: Record<string, number> | undefined;
  /** FS016: disk size of the whole filtered set, first page only */
  filteredSizeBytes?: number | undefined;
  /** FS010/MA048: validated index/result retained with bounded query pages. */
  videoMetadata?: boolean | undefined;
  videoJumpIndex?: VideoLibraryJumpIndex | undefined;
  videoJumpResult?: VideoLibraryJumpResult | undefined;
}

export const LIST_PAGE_SIZE = 100;
/**
 * Audit W3: an infinite list refetches every loaded page on invalidation, focus or remount. The
 * freshness window keeps a return to the list from re-reading it, and the page cap bounds both the
 * refetch fan-out and the DOM (5 000 rows); older pages are re-read on demand from the top.
 */
export const LIST_STALE_TIME_MS = 60_000;
export const LIST_MAX_PAGES = 50;

export interface LibraryList<T> {
  query: UseInfiniteQueryResult<{ pages: ListPage<T>[]; pageParams: unknown[] }>;
  items: T[];
  /** total items in the whole library (unfiltered) */
  total: number | undefined;
  /** items matching the current search/filter */
  filteredTotal: number | undefined;
  loaded: number;
  hasMore: boolean;
  loadMore: () => void;
  isLoadingMore: boolean;
  /** MA026: the previous results stay on screen (dimmed) while a new sort or filter loads */
  isRefreshing: boolean;
  /** VI042: the first page's quality spread, when the server sends one */
  qualityBuckets: Record<string, number> | undefined;
  /** VI118: hits per state filter, when the server sends them */
  filterCounts: Record<string, number> | undefined;
  /** FS016: disk size of the filtered set, when the server sends it */
  filteredSizeBytes: number | undefined;
  videoJumpIndex: VideoLibraryJumpIndex | undefined;
  videoJumpResult: VideoLibraryJumpResult | undefined;
  windowStart: number | undefined;
  windowEnd: number | undefined;
  hasEarlier: boolean;
  loadEarlier: () => void;
  isLoadingEarlier: boolean;
}

/** VI118: a filter option names how many titles it would show ("Missing (12)"). */
export function filterOptionLabel(
  label: string,
  count: number | undefined,
  format: (n: number) => string = String
): string {
  return count === undefined ? label : `${label} (${format(count)})`;
}

function isCountRecord(value: unknown): value is Record<string, number> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.values(value).every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0)
  );
}

function rowId(row: unknown): string | null {
  return row && typeof row === "object" && typeof (row as { id?: unknown }).id === "string"
    ? ((row as { id: string }).id)
    : null;
}

/**
 * MA052: the id of the last card shown when `cursor` asks for the page right after the loaded ones
 * (an earlier page, or a page that does not follow on, carries no anchor).
 */
export function nextPageAnchor<T>(pages: readonly ListPage<T>[] | undefined, cursor: number): string | null {
  const last = pages?.[pages.length - 1];
  if (!last || last.items.length === 0 || cursor !== last.offset + last.items.length) return null;
  return rowId(last.items[last.items.length - 1]);
}

/** MA052: a card that moved between two pages while they loaded is shown once. */
export function uniqueById<T>(rows: readonly T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const row of rows) {
    const id = rowId(row);
    if (id !== null) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    out.push(row);
  }
  return out;
}

/**
 * @param path API path, e.g. `/movies`
 * @param key the response array key, e.g. `movies`
 */
export function useLibraryList<T>(
  path: string,
  key: string,
  search: ListSearch,
  options: {
    enabled?: boolean;
    scope?: readonly [string, boolean];
    role?: string;
    videoJump?: boolean;
  } = {}
): LibraryList<T> {
  const qc = useQueryClient();
  const current = () =>
    !options.scope ||
    (isCurrentMixedReadScope(qc, options.scope) &&
      qc.getQueryData<{ user: { role: string } }>(["session"])?.user.role === options.role);
  const assertCurrent = () => {
    if (!current()) throw new Error(t("videoLibrary.scopeChanged"));
  };
  const params = useMemo(() => {
    const p = libraryListParams(search);
    if (options.videoJump) {
      const selection = parseVideoLibraryJump({
        ...(search.jumpLetter !== undefined ? { jumpLetter: search.jumpLetter } : {}),
        ...(search.jumpDecade !== undefined ? { jumpDecade: search.jumpDecade } : {}),
      });
      for (const [name, value] of serializeVideoLibraryJump(selection)) p.set(name, value);
    }
    if (options.scope?.[1] === false) p.set("publicOnly", "1");
    if (options.videoJump) p.set("includeJumpIndex", "1");
    return p;
  }, [
    search.q,
    search.filter,
    search.sort,
    search.order,
    search.genre,
    search.decade,
    search.year,
    search.subtitle,
    search.rootFolderId,
    search.representationProfileId,
    search.jumpLetter,
    search.jumpDecade,
    options.scope?.[1],
    options.videoJump,
  ]);

  const queryKey = options.scope
    ? [key, "list", ...options.scope, options.role, params.toString()]
    : [key, "list", params.toString()];
  const query = useInfiniteQuery({
    queryKey,
    enabled: (options.enabled ?? true) && current(),
    initialPageParam: null as number | null,
    queryFn: async ({ pageParam, signal }) => {
      signal.throwIfAborted();
      assertCurrent();
      const cursor = pageParam as number | null;
      const selection = options.videoJump
        ? parseVideoLibraryJump({
            ...(search.jumpLetter !== undefined ? { jumpLetter: search.jumpLetter } : {}),
            ...(search.jumpDecade !== undefined ? { jumpDecade: search.jumpDecade } : {}),
          })
        : undefined;
      let p = new URLSearchParams(params);
      if (options.videoJump) p = appendInitialVideoLibraryJumpHint(p, selection, cursor);
      p.set("limit", String(LIST_PAGE_SIZE));
      p.set("offset", String(cursor ?? 0));
      // MA052: the next page continues after the last card already on screen
      const afterId = cursor === null ? null : nextPageAnchor(
        qc.getQueryData<{ pages?: ListPage<T>[] }>(
          options.scope
            ? [key, "list", ...options.scope, options.role, params.toString()]
            : [key, "list", params.toString()]
        )?.pages,
        cursor
      );
      if (afterId) p.set("afterId", afterId);
      if (cursor !== null) {
        p.delete("includeJumpIndex");
        p = stripVideoLibraryJumpHints(p);
      }
      const body = await api<Record<string, unknown>>(`${path}?${p.toString()}`, { signal });
      signal.throwIfAborted();
      assertCurrent();
      const offset = Number(body.offset ?? cursor ?? 0);
      const filteredTotal = Number(body.filteredTotal ?? body.total ?? 0);
      const limit = Number(body.limit ?? LIST_PAGE_SIZE);
      const prior = qc.getQueryData<{ pages?: ListPage<T>[] }>(
        options.scope
          ? [key, "list", ...options.scope, options.role, params.toString()]
          : [key, "list", params.toString()]
      );
      const inheritedPage =
        cursor === null ? undefined : prior?.pages?.find((page) => page.videoMetadata === true);
      const index =
        options.videoJump && cursor === null
          ? readVideoLibraryJumpIndex(
              body.jumpIndex,
              { sort: search.sort ?? "title", order: search.order ?? "asc", filteredTotal },
              selection?.kind
            )
          : undefined;
      const rows = (body[key] as T[]) ?? [];
      const locallyBound =
        options.videoJump && cursor === null && selection
          ? bindVideoLibraryJump(index, {
              selection,
              sort: search.sort ?? "title",
              order: search.order ?? "asc",
              filteredTotal,
              limit,
              returnedOffset: offset,
              returnedIds: rows.map((row) =>
                row && typeof row === "object" && typeof (row as { id?: unknown }).id === "string"
                  ? ((row as { id?: unknown }).id as string)
                  : ""
              ),
            })
          : undefined;
      const rawJump = body.jump;
      const serverMatches =
        locallyBound && rawJump && typeof rawJump === "object" && !Array.isArray(rawJump)
          ? (
              ["state", "kind", "token", "offset", "firstOffset", "targetId", "count"] as const
            ).every((field) => (rawJump as Record<string, unknown>)[field] === locallyBound[field])
          : false;
      const selectionResult = locallyBound
        ? serverMatches
          ? locallyBound
          : {
              state: "unavailable" as const,
              kind: locallyBound.kind,
              token: locallyBound.token,
              offset: 0,
              firstOffset: null,
              targetId: null,
              count: null,
            }
        : undefined;
      return {
        videoMetadata: options.videoJump
          ? cursor === null || inheritedPage?.videoMetadata === true
          : undefined,
        items: rows,
        total: Number(body.total ?? 0),
        filteredTotal,
        offset,
        limit,
        qualityBuckets: isCountRecord(body.qualityBuckets)
          ? body.qualityBuckets
          : inheritedPage?.qualityBuckets,
        filterCounts: isCountRecord(body.filterCounts)
          ? body.filterCounts
          : inheritedPage?.filterCounts,
        filteredSizeBytes:
          typeof body.filteredSizeBytes === "number" &&
          Number.isFinite(body.filteredSizeBytes) &&
          body.filteredSizeBytes >= 0
            ? body.filteredSizeBytes
            : inheritedPage?.filteredSizeBytes,
        videoJumpIndex: index ?? inheritedPage?.videoJumpIndex,
        videoJumpResult: selectionResult ?? inheritedPage?.videoJumpResult,
      } satisfies ListPage<T>;
    },
    getNextPageParam: (last) => {
      const next = last.offset + last.items.length;
      return last.items.length > 0 && next < last.filteredTotal ? next : undefined;
    },
    getPreviousPageParam: (first) =>
      first.offset > 0 ? Math.max(0, first.offset - LIST_PAGE_SIZE) : undefined,
    staleTime: LIST_STALE_TIME_MS,
    refetchOnWindowFocus: false,
    gcTime: 10 * 60_000,
    maxPages: LIST_MAX_PAGES,
    // MA026: a new sort, filter or search keeps the previous grid until its first page arrives.
    placeholderData: keepPreviousData,
  });

  useLibraryReturn(
    queryKey,
    Boolean(
      query.data && !query.isPlaceholderData && !query.isError && !query.isFetching && current()
    )
  );

  const visible = current() && (!options.scope || !query.isError);
  const items = useMemo(
    () => (visible ? uniqueById(query.data?.pages.flatMap((p) => p.items) ?? []) : []),
    [query.data, visible]
  );
  const first = visible ? query.data?.pages[0] : undefined;
  const metadataPage =
    options.videoJump && visible
      ? query.data?.pages.find((page) => page.videoMetadata === true)
      : first;
  const metadata =
    (options.scope && query.isPlaceholderData) || (options.videoJump && query.isError)
      ? undefined
      : options.videoJump
        ? metadataPage
        : first;
  const initialPage =
    options.videoJump && visible
      ? query.data?.pages.find((page) => page.videoMetadata === true)
      : undefined;
  const start = query.data?.pages[0]?.offset ?? 0;
  const endPage = query.data?.pages[query.data.pages.length - 1];
  const windowStart = visible && items.length ? start + 1 : 0;
  const windowEnd = visible && items.length && endPage ? endPage.offset + endPage.items.length : 0;
  return {
    query,
    items,
    total: metadata?.total,
    filteredTotal: metadata?.filteredTotal,
    loaded: items.length,
    // placeholder pages belong to the previous view: never page onward from them
    hasMore: query.hasNextPage && !query.isPlaceholderData && visible && !query.isError,
    loadMore: () => {
      if (
        current() &&
        query.hasNextPage &&
        !query.isFetchingNextPage &&
        !query.isPlaceholderData &&
        !query.isError
      )
        void query.fetchNextPage();
    },
    isLoadingMore: query.isFetchingNextPage,
    isRefreshing: query.isPlaceholderData,
    qualityBuckets: metadata?.qualityBuckets,
    filterCounts: metadata?.filterCounts,
    filteredSizeBytes: metadata?.filteredSizeBytes,
    videoJumpIndex:
      visible && !query.isError && !query.isPlaceholderData
        ? initialPage?.videoJumpIndex
        : undefined,
    videoJumpResult:
      visible && !query.isError && !query.isPlaceholderData
        ? initialPage?.videoJumpResult
        : undefined,
    windowStart: options.videoJump && visible && !query.isPlaceholderData ? windowStart : undefined,
    windowEnd: options.videoJump && visible && !query.isPlaceholderData ? windowEnd : undefined,
    hasEarlier: Boolean(
      options.videoJump && visible && !query.isPlaceholderData && !query.isError && start > 0
    ),
    loadEarlier: () => {
      if (
        options.videoJump &&
        current() &&
        query.hasPreviousPage &&
        !query.isFetchingPreviousPage &&
        !query.isPlaceholderData &&
        !query.isError
      )
        void query.fetchPreviousPage();
    },
    isLoadingEarlier: query.isFetchingPreviousPage,
  };
}

/** Debounces a text value so a search box narrows the server query without a request per keystroke. */
export function useDebouncedValue<T>(value: T, delayMs = 300): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const handle = setTimeout(() => setDebounced(value), delayMs);
    return () => clearTimeout(handle);
  }, [value, delayMs]);
  return debounced;
}

/**
 * Calls `onVisible` when the sentinel element scrolls into view — the "infinite loading" trigger.
 * The Load-more button stays as the keyboard/screen-reader path; this only saves a click for mouse
 * and touch users.
 */
export function useLoadMoreSentinel(onVisible: () => void, enabled: boolean) {
  const ref = useRef<HTMLDivElement | null>(null);
  const callback = useRef(onVisible);
  callback.current = onVisible;
  useEffect(() => {
    const el = ref.current;
    if (!el || !enabled || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) callback.current();
      },
      { rootMargin: "600px 0px" }
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [enabled]);
  return ref;
}
