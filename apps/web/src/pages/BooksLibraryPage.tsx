import { useEffect, useMemo, useRef, useState } from "react";
import { useWorkerOrder } from "../lib/use-worker-order.js";
import { bookSortKeys, bookSortSteps } from "../lib/book-library-order.js";
import { ScanIsbnButton } from "../components/ScanIsbnButton.js";
import { Link, useNavigate } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession, mixedReadScope } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { cardSize, formatBytes, formatNumber } from "../lib/format.js";
import {
  libraryLanguages,
  matchesLanguage,
  missesDesiredFormat,
  workLanguageLabel,
} from "../lib/book-library-filters.js";
import {
  isCurrentNewBookSearchChoice,
  resolveBookSearchIdentity,
} from "../lib/book-search-identity.js";
import { useDebouncedValue, LIST_STALE_TIME_MS } from "../lib/library-list.js";
import { useUrlParam } from "../lib/url-state.js";
import {
  availableBookQualityProfiles,
  BOOK_FORMATS,
  BOOK_QUALITY_PROFILES_QUERY_KEY,
  buildBookAddFormatTargets,
  parseBookQualityProfiles,
  type BookFormat,
} from "../lib/book-format-policy.js";
import { ActiveFilterChips, activeFilter } from "../components/ActiveFilterChips.js";
import { LibraryFilterBar, MediaLibraryStack } from "../components/MediaLibraryStack.js";
import { LibraryTable } from "../components/LibraryTable.js";
import { WorkspaceDialog } from "../components/WorkspaceDialog.js";
import { SearchArtwork } from "../components/SearchArtwork.js";
import {
  Button,
  ChoiceInput,
  PosterCard,
  PosterGrid,
  SelectInput,
  StateChip,
  TextInput,
} from "../components/ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import type { OpenLibraryWorkHit } from "../lib/response-types.js";
import { BookListImport } from "../components/BookListImport.js";
import { t } from "../i18n/messages.js";
import { bookAddInput } from "../lib/book-add-input.js";
import { itemsToChange, runTableBulk } from "../lib/table-bulk.js";
import { BulkAllCheckbox, BulkRowCheckbox, TableBulkBar } from "../components/TableBulkBar.js";
import { BookUpcoming } from "../components/BookUpcoming.js";

const ALL_FORMATS: BookFormat[] = [...BOOK_FORMATS];

interface FormatTarget {
  format: BookFormat;
  requirement: "required" | "optional";
  state: "wanted" | "fulfilled";
  monitored: boolean;
  editionId: string | null;
}
interface Work {
  sizeBytes: number | null;
  identityId: string;
  title: string;
  seriesName: string | null;
  seriesPosition: number | null;
  year: number | null;
  monitored: boolean;
  posterUrl: string | null;
  formats: FormatTarget[];
  /** OM032 — edition languages (optional for older servers). */
  languages?: string[];
}
interface Author {
  identityId: string;
  name: string;
  monitored: boolean;
  works: Work[];
}
interface WorkHit extends OpenLibraryWorkHit {
  identityState: unknown;
  workId: unknown;
}
interface WantedFormat {
  workIdentityId: string;
  workTitle: string;
  authorName: string | null;
  format: BookFormat;
  requirement: "required" | "optional";
  resourceRef: string;
}
/** A format target as the work detail returns it (OM123 bulk profile change). */
interface BulkFormatTarget {
  id: string;
  format: BookFormat;
  editionId: string | null;
  qualityProfileId: string | null;
  requirement: "required" | "optional";
  monitored: boolean;
}
interface LibraryRow {
  author: Author;
  work: Work;
}

const BOOK_SORTS = ["title", "author", "year", "wanted", "size-asc", "size-desc"] as const;
type BookSort = (typeof BOOK_SORTS)[number];
const BOOK_VIEWS = ["library", "upcoming"] as const;

function isRequiredFormatWanted(target: FormatTarget) {
  return target.requirement === "required" && target.state === "wanted";
}

function cardState(work: Work) {
  const wanted = work.formats.filter(isRequiredFormatWanted).length;
  if (wanted)
    return <StateChip tone="wanted">{t("booksLibraryPage.wanted", { wanted })}</StateChip>;
  if (work.formats.length)
    return <StateChip tone="success">{t("booksLibraryPage.complete")}</StateChip>;
  if (work.monitored)
    return <StateChip tone="warning">{t("booksLibraryPage.noFormats")}</StateChip>;
  return <StateChip tone="neutral">{t("booksLibraryPage.unmonitored")}</StateChip>;
}

const BOOK_FILTER_LABELS = {
  all: "booksLibraryPage.allStates",
  wanted: "booksLibraryPage.wanted2",
  missingFormat: "booksLibraryPage.missingFormat",
  complete: "booksLibraryPage.complete2",
  monitored: "booksLibraryPage.monitored",
  unmonitored: "booksLibraryPage.unmonitored2",
} as const;
type BookFilter = keyof typeof BOOK_FILTER_LABELS;
const BOOK_FILTERS = Object.keys(BOOK_FILTER_LABELS) as BookFilter[];

export function BooksLibraryPage() {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const observe = useObserveMode({ enabled: isAdmin });
  const observeValue: unknown = observe.data?.observe;
  const observeKnown = observe.isSuccess && typeof observeValue === "boolean";
  const effectsDisabled =
    !isAdmin ||
    !session.isSuccess ||
    session.isPending ||
    session.isError ||
    !observeKnown ||
    observe.isError ||
    observeValue !== false;
  const disabledReason = !isAdmin
    ? t("booksLibraryPage.administratorAccessIsRequiredTo")
    : observeValue === true
      ? t("booksLibraryPage.shadowObserveIsActiveLibrary")
      : !observeKnown || observe.isError
        ? t("booksLibraryPage.observeStateIsUnavailableBook")
        : t("booksLibraryPage.runtimeAuthorizationAndEffectState");

  const books = useQuery({
    queryKey: ["books", "authors"],
    queryFn: ({ signal }) => api<{ authors: Author[] }>("/books/authors", { signal }),
    staleTime: LIST_STALE_TIME_MS,
  });
  const wanted = useQuery({
    queryKey: ["books", "wanted"],
    queryFn: () => api<{ wanted: WantedFormat[] }>("/books/wanted"),
  });
  const [addOpen, setAddOpen] = useState(false);
  const [query, setQuery] = useUrlParam<string>("q", "");
  const [format] = useUrlParam<string>("format", "all", ["all", ...ALL_FORMATS]);
  const [filter] = useUrlParam<BookFilter>("filter", "all", BOOK_FILTERS);
  const [sort] = useUrlParam<BookSort>("sort", "title", BOOK_SORTS);
  const [tab] = useUrlParam<(typeof BOOK_VIEWS)[number]>("view", "library", BOOK_VIEWS);

  function setListParameter(key: string, value: string, fallback: string) {
    void navigate({
      to: ".",
      search: (previous: Record<string, unknown>) => {
        const next = { ...previous };
        if (value === fallback) delete next[key];
        else next[key] = value;
        return next;
      },
      resetScroll: false,
    });
  }
  const setFormat = (value: string) => setListParameter("format", value, "all");
  const setFilter = (value: BookFilter) => setListParameter("filter", value, "all");
  const setLanguage = (value: string) => setListParameter("language", value, "all");
  const setSort = (value: BookSort) => setListParameter("sort", value, "title");
  const setTab = (value: (typeof BOOK_VIEWS)[number]) => setListParameter("view", value, "library");
  const [notice, setNotice] = useState<string | null>(null);
  const [addedBookId, setAddedBookId] = useState<string | null>(null);

  const rows = useMemo<LibraryRow[]>(
    () =>
      (books.data?.authors ?? []).flatMap((author) =>
        author.works.map((work) => ({ author, work }))
      ),
    [books.data]
  );
  const wantedByWork = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of wanted.data?.wanted ?? [])
      map.set(item.workIdentityId, (map.get(item.workIdentityId) ?? 0) + 1);
    return map;
  }, [wanted.data]);
  const wantedAvailable = wanted.isSuccess;
  const languages = useMemo(() => libraryLanguages(rows.map(({ work }) => work)), [rows]);
  const [language] = useUrlParam<string>("language", "all", ["all", ...languages]);
  // MA047: the cheap filters run here; the text search and the sort run in a worker for large libraries
  const filtered = useMemo(() => {
    return rows
      .filter(({ work }) => {
        if (format !== "all" && !work.formats.some((target) => target.format === format))
          return false;
        if (!matchesLanguage(work, language)) return false;
        if (filter === "missingFormat" && !missesDesiredFormat(work)) return false;
        const wantedCount = wantedByWork.get(work.identityId) ?? 0;
        if (filter === "wanted" && wantedAvailable && wantedCount === 0) return false;
        if (
          filter === "complete" &&
          (work.formats.length === 0 || work.formats.some(isRequiredFormatWanted))
        )
          return false;
        if (filter === "monitored" && !work.monitored) return false;
        if (filter === "unmonitored" && work.monitored) return false;
        return true;
      });
  }, [filter, format, language, rows, wantedAvailable, wantedByWork]);
  const bookRecords = useMemo(
    () =>
      filtered.map(({ author, work }) => ({
        text: `${work.title} ${author.name} ${work.seriesName ?? ""}`.toLocaleLowerCase(),
        keys: bookSortKeys(sort, work, author.name, wantedAvailable ? (wantedByWork.get(work.identityId) ?? 0) : null),
      })),
    [filtered, sort, wantedAvailable, wantedByWork]
  );
  const bookOrder = useWorkerOrder(bookRecords, query, bookSortSteps(sort, wantedAvailable));
  const visible = useMemo(
    () => bookOrder.flatMap((index) => (filtered[index] ? [filtered[index]] : [])),
    [bookOrder, filtered]
  );
  const missingFormatCount = useMemo(
    () => rows.filter(({ work }) => missesDesiredFormat(work)).length,
    [rows]
  );
  // OM123: bulk selection in the table view, through the existing guarded per-work routes
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [bulkProfile, setBulkProfile] = useState("");
  const bulkProfiles = useQuery({
    queryKey: BOOK_QUALITY_PROFILES_QUERY_KEY,
    queryFn: async () => {
      const parsed = parseBookQualityProfiles(await api<unknown>("/policy/profiles"));
      if (!parsed) throw new Error(t("booksLibraryPage.qualityProfileDataIsInvalid"));
      return parsed;
    },
    enabled: isAdmin && selected.size > 0,
    retry: false,
  });
  const selectedRows = rows.filter(({ work }) => selected.has(work.identityId));
  const toggleRow = (id: string, checked: boolean) =>
    setSelected((current) => {
      const next = new Set(current);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  const bulkFollow = (monitored: boolean) =>
    runTableBulk(
      itemsToChange(selectedRows.map((row) => ({ ...row, monitored: row.work.monitored })), monitored),
      (row) =>
        api(`/books/works/${row.work.identityId}/monitoring`, {
          method: "PUT",
          body: JSON.stringify({
            expectedMonitored: row.work.monitored,
            expectedAuthorId: row.author.identityId,
            expectedAuthorMonitored: row.author.monitored,
            monitored,
          }),
        })
    ).finally(() => void qc.invalidateQueries({ queryKey: ["books"] }));
  const bulkSetProfile = () =>
    runTableBulk(selectedRows, async (row) => {
      const detail = await api<{ formats: BulkFormatTarget[] }>(`/books/works/${row.work.identityId}`);
      if (detail.formats.length === 0) return;
      await api(`/books/works/${row.work.identityId}/formats`, {
        method: "PUT",
        body: JSON.stringify({
          expectedTargets: detail.formats.map((target) => ({
            id: target.id,
            format: target.format,
            editionId: target.editionId,
            qualityProfileId: target.qualityProfileId,
            requirement: target.requirement,
            monitored: target.monitored,
          })),
          formats: detail.formats.map((target) => ({
            format: target.format,
            requirement: target.requirement,
            editionId: target.editionId,
            qualityProfileId: bulkProfile,
            monitored: target.monitored,
          })),
        }),
      });
    }).finally(() => void qc.invalidateQueries({ queryKey: ["books"] }));
  const tabs = (
    <div role="group" aria-label={t("bookUpcoming.tabs")} className="flex w-fit overflow-hidden rounded-control border border-rule">
      {(["library", "upcoming"] as const).map((value) => (
        <Button
          key={value}
          variant={tab === value ? "primary" : "ghost"}
          aria-pressed={tab === value}
          className="rounded-none"
          onClick={() => setTab(value)}
        >
          {value === "library" ? t("bookUpcoming.library") : t("bookUpcoming.tab")}
        </Button>
      ))}
    </div>
  );

  const libraryActions = (
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              variant="primary"
              disabled={effectsDisabled}
              title={effectsDisabled ? disabledReason : undefined}
              onClick={() => setAddOpen(true)}
            >
              {t("booksLibraryPage.addBook")}
            </Button>
            <Link
              to="/workbench"
              className="flex min-h-11 items-center rounded-control border border-rule-strong px-3 py-2 text-meta text-ink hover:bg-interactive md:min-h-8 md:py-1.5"
            >
              {t("booksLibraryPage.importExisting")}
            </Link>
            {isAdmin && (
              // OM039: match a Goodreads / Hardcover export against the library and follow the found works
              <BookListImport
                works={rows.map(({ author, work }) => ({
                  workId: work.identityId,
                  title: work.title,
                  authorName: author.name,
                  monitored: work.monitored,
                  authorId: author.identityId,
                  authorMonitored: author.monitored,
                }))}
              />
            )}
            <Link
              to="/wanted"
              search={{ domain: "book", state: "missing" }}
              className="flex min-h-11 items-center rounded-control border border-rule px-3 py-2 text-meta text-ink-2 hover:bg-interactive hover:text-ink md:min-h-8 md:py-1.5"
            >
              {t("booksLibraryPage.wanted2")}
            </Link>
            <Link
              to="/books/series"
              className="flex min-h-11 items-center rounded-control border border-rule px-3 py-2 text-meta text-ink-2 hover:bg-interactive hover:text-ink md:min-h-8 md:py-1.5"
            >
              {t("bookSeries.title")}
            </Link>
          </div>
  );

  return (
    <>
      {tab === "upcoming" ? (
        <BookUpcoming actions={libraryActions} tabs={tabs} />
      ) : (
      <MediaLibraryStack
        title={t("booksLibraryPage.books")}
        subtitle={t("booksLibraryPage.worksEditionsAndDesiredEbook")}
        storageKey="mediarr.books.density"
        query={books}
        count={rows.length}
        isEmpty={() => rows.length === 0}
        emptyText={t("booksLibraryPage.noBooksYetAddA")}
        actions={libraryActions}
        toolbar={
          <div className="grid gap-2">
            {tabs}
            <LibraryFilterBar>
              <TextInput
                type="search"
                aria-label={t("booksLibraryPage.searchBookLibrary")}
                maxLength={200}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("booksLibraryPage.titleAuthorOrSeries")}
                className="min-w-[min(100%,18rem)] flex-1 sm:max-w-sm"
              />
              <SelectInput
                aria-label={t("booksLibraryPage.bookFormat")}
                className="w-auto min-w-36"
                value={format}
                onChange={(event) => setFormat(event.target.value)}
              >
                <option value="all">{t("booksLibraryPage.allFormats")}</option>
                {ALL_FORMATS.map((item) => (
                  <option key={item} value={item}>
                    {item.toUpperCase()}
                  </option>
                ))}
              </SelectInput>
              <SelectInput
                aria-label={t("booksLibraryPage.bookState")}
                className="w-auto min-w-36"
                value={filter}
                onChange={(event) => setFilter(event.target.value as BookFilter)}
              >
                <option value="all">{t("booksLibraryPage.allStates")}</option>
                <option value="wanted">{t("booksLibraryPage.wanted2")}</option>
                <option value="missingFormat">{t("booksLibraryPage.missingFormat")}</option>
                <option value="complete">{t("booksLibraryPage.complete2")}</option>
                <option value="monitored">{t("booksLibraryPage.monitored")}</option>
                <option value="unmonitored">{t("booksLibraryPage.unmonitored2")}</option>
              </SelectInput>
              {languages.length > 0 ? (
                <SelectInput
                  aria-label={t("booksLibraryPage.language")}
                  className="w-auto min-w-28"
                  value={language}
                  onChange={(event) => setLanguage(event.target.value)}
                >
                  <option value="all">{t("booksLibraryPage.allLanguages")}</option>
                  {languages.map((code) => (
                    <option key={code} value={code}>
                      {code.toUpperCase()}
                    </option>
                  ))}
                </SelectInput>
              ) : null}
              {missingFormatCount > 0 ? (
                <Button
                  variant={filter === "missingFormat" ? "primary" : "ghost"}
                  aria-pressed={filter === "missingFormat"}
                  onClick={() => setFilter(filter === "missingFormat" ? "all" : "missingFormat")}
                >
                  {t("booksLibraryPage.missingFormat")}
                  <span className={filter === "missingFormat" ? "" : "text-ink-3"}>
                    {formatNumber(missingFormatCount)}
                  </span>
                </Button>
              ) : null}
              <SelectInput
                aria-label={t("booksLibraryPage.bookSort")}
                className="w-auto min-w-36"
                value={sort}
                onChange={(event) => setSort(event.target.value as BookSort)}
              >
                <option value="title">{t("booksLibraryPage.titleAZ")}</option>
                <option value="author">{t("booksLibraryPage.authorAZ")}</option>
                <option value="year">{t("booksLibraryPage.newestYear")}</option>
                <option value="wanted">{t("booksLibraryPage.wantedFirst")}</option>
                <option value="size-desc">{t("booksLibraryPage.sizeLargestFirst")}</option>
                <option value="size-asc">{t("booksLibraryPage.sizeSmallestFirst")}</option>
              </SelectInput>
              <span className="ml-auto text-meta text-ink-3" role="status">
                {t("booksLibraryPage.of", {
                  length: visible.length,
                  length2: rows.length,
                  value: wanted.isSuccess
                    ? t("residual.value0_wanted_formats_523d1d", {
                        value0: wanted.data.wanted.length,
                      })
                    : wanted.isError
                      ? t("residual.wanted_unavailable_d5875d")
                      : t("residual.wanted_loading_341885"),
                })}
              </span>
            </LibraryFilterBar>
            <ActiveFilterChips
              filters={[
                activeFilter(
                  "search",
                  query.trim() !== "",
                  t("library.filters.search", { value: query.trim() }),
                  () => setQuery("")
                ),
                activeFilter("format", format !== "all", format.toUpperCase(), () =>
                  setFormat("all")
                ),
                activeFilter("state", filter !== "all", t(BOOK_FILTER_LABELS[filter]), () =>
                  setFilter("all")
                ),
              ]}
            />
            {books.isPending && (
              <p role="status" className="text-meta text-ink-3">
                {t("booksLibraryPage.loadingBookLibrary")}
              </p>
            )}
            {wanted.isPending && (
              <p role="status" className="text-meta text-ink-3">
                {t("booksLibraryPage.loadingWantedFormats")}
              </p>
            )}
            {wanted.isError && (
              <p
                role="alert"
                className="border-l-2 border-danger bg-danger/5 px-3 py-2 text-meta text-danger"
              >
                {t("booksLibraryPage.wantedFormatStateIsUnavailable")}
                <Button onClick={() => void wanted.refetch()}>
                  {t("booksLibraryPage.retryWantedFormats")}
                </Button>
              </p>
            )}
            {isAdmin && !observeKnown && (
              <p
                role="alert"
                className="border-l-2 border-warning bg-warning/5 px-3 py-2 text-meta text-ink-2"
              >
                {t("booksLibraryPage.observeStateIsUnavailableAdding")}
              </p>
            )}
            {observeValue === true && (
              <p className="border-l-2 border-warning bg-warning/5 px-3 py-2 text-meta text-ink-2">
                {t("booksLibraryPage.shadowObserveIsActiveBrowse")}
              </p>
            )}
            {notice && (
              <p
                role="status"
                className="border-l-2 border-info bg-info/5 px-3 py-2 text-meta text-ink-2"
              >
                {notice}
                {addedBookId && (
                  <>
                    {" "}
                    <Link
                      to="/books/$id"
                      params={{ id: addedBookId }}
                      className="text-accent underline"
                    >
                      {t("booksLibraryPage.openBook")}
                    </Link>
                  </>
                )}
              </p>
            )}
          </div>
        }
        renderTable={() => (
          <div className="border-t border-rule">
            <TableBulkBar
              label={t("tableBulk.region", { domain: t("booksLibraryPage.books") })}
              isAdmin={isAdmin}
              selectedCount={selectedRows.length}
              onClear={() => setSelected(new Set())}
              actions={[
                { key: "follow", label: t("tableBulk.follow"), run: () => bulkFollow(true) },
                { key: "unfollow", label: t("tableBulk.unfollow"), run: () => bulkFollow(false) },
                {
                  key: "profile",
                  label: t("tableBulk.applyProfile"),
                  run: bulkSetProfile,
                  disabled: !bulkProfile,
                },
              ]}
              extra={
                <SelectInput
                  aria-label={t("tableBulk.profile")}
                  className="w-auto min-w-40"
                  value={bulkProfile}
                  disabled={!bulkProfiles.isSuccess}
                  onChange={(event) => setBulkProfile(event.target.value)}
                >
                  <option value="">{bulkProfiles.isError ? t("tableBulk.profilesUnavailable") : t("tableBulk.chooseProfile")}</option>
                  {availableBookQualityProfiles(bulkProfiles.data ?? []).map((profile) => (
                    <option key={profile.id} value={profile.id}>
                      {profile.name}
                    </option>
                  ))}
                </SelectInput>
              }
            />
            <LibraryTable minWidth={940}>
              <thead>
                <tr className="border-b border-rule text-left text-label uppercase tracking-label text-ink-3">
                  {isAdmin && (
                    <th className="w-10 py-2 pr-2 font-medium">
                      <BulkAllCheckbox
                        visibleIds={visible.map(({ work }) => work.identityId)}
                        selected={selected}
                        onChange={(ids) => setSelected(new Set(ids))}
                      />
                    </th>
                  )}
                  <th className="py-2 pr-3 font-medium">{t("booksLibraryPage.title")}</th>
                  <th className="w-48 py-2 pr-3 font-medium">{t("booksLibraryPage.author")}</th>
                  <th className="w-28 py-2 pr-3 text-right font-medium">
                    {t("booksLibraryPage.year")}
                  </th>
                  <th className="w-52 py-2 pr-3 font-medium">{t("booksLibraryPage.formats")}</th>
                  <th className="w-28 py-2 pr-3 text-right font-medium">
                    {t("booksLibraryPage.wanted2")}
                  </th>
                  <th className="w-28 py-2 pr-3 text-right font-medium">
                    {t("booksLibraryPage.sizeOnDisk")}
                  </th>
                  <th className="w-28 py-2 text-right font-medium">
                    {t("booksLibraryPage.state")}
                  </th>
                </tr>
              </thead>
              <tbody>
                {visible.map(({ author, work }) => (
                  <tr
                    key={work.identityId}
                    className="border-b border-rule align-middle hover:bg-interactive/30"
                  >
                    {isAdmin && (
                      <td className="py-2 pr-2">
                        <BulkRowCheckbox
                          checked={selected.has(work.identityId)}
                          label={t("tableBulk.selectRow", { title: work.title })}
                          onChange={(checked) => toggleRow(work.identityId, checked)}
                        />
                      </td>
                    )}
                    <td className="py-2 pr-3">
                      <Link
                        to="/books/$id"
                        params={{ id: work.identityId }}
                        className="font-medium text-ink outline-none hover:text-accent focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        {work.title}
                      </Link>
                      {work.seriesName && (
                        <Link
                          to="/books/series"
                          className="mt-0.5 block text-meta text-accent underline"
                        >
                          {work.seriesName}
                          {work.seriesPosition != null ? ` #${work.seriesPosition}` : ""}
                        </Link>
                      )}
                    </td>
                    <td className="py-2 pr-3 text-ink-2">
                      <Link to="/books/authors/$id" params={{ id: author.identityId }} className="hover:text-accent hover:underline">
                        {author.name}
                      </Link>
                    </td>
                    <td className="py-2 pr-3 text-right text-meta text-ink-2">
                      {work.year ?? "—"}
                      {workLanguageLabel(work) ? (
                        <span className="ml-2 text-ink-3">{workLanguageLabel(work)}</span>
                      ) : null}
                    </td>
                    <td className="py-2 pr-3">
                      <div className="flex flex-wrap gap-1">
                        {work.formats.map((target) => (
                          <StateChip
                            key={target.format}
                            tone={target.state === "fulfilled" ? "success" : "warning"}
                          >
                            {target.format.toUpperCase()}
                          </StateChip>
                        ))}
                        {work.formats.length === 0 && <span className="text-ink-3">—</span>}
                      </div>
                    </td>
                    <td className="py-2 pr-3 text-right text-meta text-ink-2">
                      {wanted.isSuccess ? (wantedByWork.get(work.identityId) ?? 0) : "—"}
                    </td>
                    <td className="py-2 pr-3 text-right text-meta text-ink-2">
                      {work.sizeBytes == null
                        ? t("booksLibraryPage.unknown")
                        : formatBytes(work.sizeBytes)}
                    </td>
                    <td className="py-2 text-right">{cardState(work)}</td>
                  </tr>
                ))}
              </tbody>
            </LibraryTable>
          </div>
        )}
        renderGrid={(_data, dense) => (
          <PosterGrid dense={dense}>
            {visible.map(({ author, work }) => (
              <Link
                key={work.identityId}
                to="/books/$id"
                params={{ id: work.identityId }}
                className="rounded-panel outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <PosterCard
                  title={work.title}
                  subtitle={[
                    author.name,
                    cardSize(work.sizeBytes, t("musicTrackFiles.sizeUnknown")),
                    work.seriesName
                      ? `Series: ${work.seriesName}${work.seriesPosition != null ? ` #${work.seriesPosition}` : ""}`
                      : null,
                    work.year ? String(work.year) : null,
                    workLanguageLabel(work) || null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  posterUrl={work.posterUrl}
                  state={cardState(work)}
                  spine
                />
              </Link>
            ))}
          </PosterGrid>
        )}
      />
      )}

      <AddBookDialog
        open={addOpen}
        onClose={() => setAddOpen(false)}
        disabled={effectsDisabled}
        disabledReason={disabledReason}
        onAdded={(id) => {
          setAddOpen(false);
          setAddedBookId(id);
          setNotice(t("residual.book_added_to_the_library_4c2e6b"));
          void qc.invalidateQueries({ queryKey: ["books"] });
        }}
      />
    </>
  );
}

export function BookSearchFailure({ onRetry, pending }: { onRetry: () => void; pending: boolean }) {
  return (
    <div role="alert" className="px-3 py-3 text-ui text-danger">
      <p>{t("booksLibraryPage.searchProviderUnavailable")}</p>
      <Button variant="secondary" onClick={onRetry} disabled={pending}>
        {t("booksLibraryPage.retrySearch")}
      </Button>
    </div>
  );
}

export function bookSearchQueryOptions(
  query: string,
  enabled: boolean,
  scope?: readonly [string, boolean]
) {
  return {
    queryKey: ["books", "search", query, ...(scope ?? [])],
    queryFn: ({ signal }: { signal: AbortSignal }) =>
      api<{ configured: boolean; results: WorkHit[] }>(
        `/books/search?q=${encodeURIComponent(query)}&limit=10`,
        { signal }
      ),
    retry: false,
    enabled,
  };
}

function AddBookDialog(props: {
  open: boolean;
  onClose: () => void;
  disabled: boolean;
  disabledReason: string;
  onAdded: (id: string) => void;
}) {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  return scope ? (
    <ScopedAddBookDialog key={`${scope[0]}:${scope[1]}:${session.data?.user.role}`} {...props} />
  ) : null;
}

function ScopedAddBookDialog({
  open,
  onClose,
  disabled,
  disabledReason,
  onAdded,
}: {
  open: boolean;
  onClose: () => void;
  disabled: boolean;
  disabledReason: string;
  onAdded: (id: string) => void;
}) {
  const [typed, setTyped] = useState("");
  const q = useDebouncedValue(typed.trim(), 350);
  const input = bookAddInput(typed);
  const [picked, setPicked] = useState<WorkHit | null>(null);
  const [selected, setSelected] = useState<Set<BookFormat>>(new Set(["epub"]));
  const [catalogueOnly, setCatalogueOnly] = useState(false);
  const [optional, setOptional] = useState<Set<BookFormat>>(new Set());
  const [qualityProfileIds, setQualityProfileIds] = useState<
    Partial<Record<BookFormat, string | null>>
  >({});
  const [error, setError] = useState<string | null>(null);
  const dialogGeneration = useRef(0);
  const pickedRef = useRef(picked);
  const profileSelectionsRef = useRef(qualityProfileIds);
  pickedRef.current = picked;
  profileSelectionsRef.current = qualityProfileIds;
  useEffect(() => {
    if (!open) return;
    dialogGeneration.current += 1;
    const generation = dialogGeneration.current;
    return () => {
      if (dialogGeneration.current === generation) dialogGeneration.current += 1;
    };
  }, [open]);
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  const observe = useObserveMode({ enabled: open });
  const qualityProfiles = useQuery({
    queryKey: BOOK_QUALITY_PROFILES_QUERY_KEY,
    queryFn: async () => {
      const parsed = parseBookQualityProfiles(await api<unknown>("/policy/profiles"));
      if (!parsed) throw new Error(t("booksLibraryPage.qualityProfileDataIsInvalid"));
      return parsed;
    },
    enabled: open,
    retry: false,
    staleTime: 0,
  });
  const search = useQuery(
    bookSearchQueryOptions(
      open && !picked ? (input.query ?? "") : "",
      scope !== null && open && typed.trim() === q && (input.query?.length ?? 0) >= 2 && !picked,
      scope ?? undefined
    )
  );
  const add = useMutation({
    mutationFn: (selection: {
      hit: WorkHit;
      formats: BookFormat[];
      catalogueOnly: boolean;
      optionalFormats: BookFormat[];
      qualityProfileIds: Partial<Record<BookFormat, string | null>>;
      generation: number;
    }) => {
      if (disabled) throw new Error(disabledReason);
      if (
        selection.generation !== dialogGeneration.current ||
        !isCurrentNewBookSearchChoice(selection.hit, pickedRef.current)
      ) {
        throw new Error(t("booksLibraryPage.theSelectedCatalogueIdentityChanged"));
      }
      const formatTargets = buildBookAddFormatTargets(
        selection.formats,
        selection.optionalFormats,
        selection.qualityProfileIds,
        selection.catalogueOnly
      );
      if (
        !formatTargets ||
        (selection.formats.length === 0 && !selection.catalogueOnly) ||
        JSON.stringify(selection.qualityProfileIds) !== JSON.stringify(profileSelectionsRef.current)
      ) {
        throw new Error(t("booksLibraryPage.reviewTheSelectedFormatsBefore"));
      }
      return Promise.all([session.refetch(), observe.refetch(), qualityProfiles.refetch()]).then(
        async ([freshSession, freshObserve, freshProfiles]) => {
          if (selection.generation !== dialogGeneration.current) {
            throw new Error(t("booksLibraryPage.theAddReviewClosedOr"));
          }
          if (
            !freshSession.isSuccess ||
            freshSession.data?.user.role !== "admin" ||
            !freshObserve.isSuccess ||
            freshObserve.data.observe !== false
          ) {
            throw new Error(t("booksLibraryPage.administratorPermissionAndAFresh"));
          }
          if (!freshProfiles.isSuccess || freshProfiles.isFetching) {
            throw new Error(t("booksLibraryPage.qualityProfilesCouldNotBe"));
          }
          const availableIds = new Set(
            availableBookQualityProfiles(freshProfiles.data).map((profile) => profile.id)
          );
          if (
            formatTargets.some(
              (target) =>
                target.qualityProfileId !== null && !availableIds.has(target.qualityProfileId)
            )
          ) {
            throw new Error(t("booksLibraryPage.aSelectedQualityProfileIs"));
          }
          if (!isCurrentNewBookSearchChoice(selection.hit, pickedRef.current)) {
            throw new Error(t("booksLibraryPage.theSelectedCatalogueIdentityChanged"));
          }
          return api<{ workId: string; existed: boolean }>("/books", {
            method: "POST",
            body: JSON.stringify({
              olid: selection.hit.olid,
              title: selection.hit.title,
              author: selection.hit.authors[0] ?? "Unknown author",
              firstPublishedYear: selection.hit.firstPublishYear,
              formats: formatTargets,
            }),
          });
        }
      );
    },
    onSuccess: (result, selection) => {
      if (selection.generation !== dialogGeneration.current) return;
      setTyped("");
      setPicked(null);
      setSelected(new Set(["epub"]));
      setCatalogueOnly(false);
      setOptional(new Set());
      setQualityProfileIds({});
      setError(null);
      onAdded(result.workId);
    },
    onError: (cause: unknown, selection) => {
      if (selection.generation !== dialogGeneration.current) return;
      setError(
        cause instanceof ApiRequestError
          ? cause.message
          : cause instanceof Error
            ? cause.message
            : t("residual.the_book_could_not_be_added_748de9")
      );
    },
  });
  const pending = add.isPending;
  const close = () => {
    if (!pending) onClose();
  };
  return (
    <WorkspaceDialog
      open={open}
      onClose={close}
      title={t("booksLibraryPage.addBook2")}
      description={t("booksLibraryPage.findAWorkInOpen")}
      width="3xl"
    >
      {!picked ? (
        <div className="grid gap-3">
          <TextInput
            autoFocus
            type="search"
            aria-label={t("booksLibraryPage.titleOrAuthor")}
            aria-describedby="book-add-search-help"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            placeholder={t("booksLibraryPage.duneFrankHerbert")}
          />
          <ScanIsbnButton onDetected={setTyped} />
          <p id="book-add-search-help" className="text-meta text-ink-3">
            {t("bookAddInput.help")}
          </p>
          {typed.trim() === q && input.kind === "invalid-isbn" && (
            <p role="alert" className="text-ui text-danger">
              {t("bookAddInput.invalidIsbn")}
            </p>
          )}
          {typed.trim() === q && input.kind === "unsupported-link" && (
            <p role="alert" className="text-ui text-danger">
              {t("bookAddInput.unsupportedLink")}
            </p>
          )}
          {input.kind === "isbn" && (
            <p role="status" className="text-meta text-ink-3">
              {t("bookAddInput.isbnWorks", { isbn: input.isbn })}
            </p>
          )}
          {(input.kind === "work-key" || input.kind === "edition-key" || input.kind === "goodreads") && (
            <p role="status" className="text-meta text-ink-3">
              {t(input.kind === "work-key" ? "om025.workKey" : input.kind === "edition-key" ? "om025.editionKey" : "om025.goodreads", { id: input.id })}
            </p>
          )}
          {(input.query?.length ?? 0) >= 2 && (
            <div className="overflow-hidden border-y border-rule">
              {typed.trim() !== q || search.isPending ? (
                <p className="px-3 py-3 text-ui text-ink-3">
                  {t("booksLibraryPage.searchingOpenLibrary")}
                </p>
              ) : search.isError ? (
                <BookSearchFailure
                  onRetry={() => void search.refetch()}
                  pending={search.isFetching}
                />
              ) : (search.data?.results ?? []).length === 0 ? (
                <p className="px-3 py-3 text-ui text-ink-3">
                  {t("booksLibraryPage.noMatchingWorks")}
                </p>
              ) : (
                <ul className="divide-y divide-rule">
                  {search.data!.results.map((hit) => (
                    <li key={hit.olid} className="flex items-center gap-3 px-2 py-2">
                      <SearchArtwork url={hit.coverUrl} className="h-16 w-11" />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-ui font-medium">
                          {hit.title}
                          {hit.firstPublishYear ? (
                            <span className="ml-1 text-ink-3">({hit.firstPublishYear})</span>
                          ) : null}
                        </p>
                        <p className="truncate text-meta text-ink-3">
                          {[
                            hit.authors.join(", "),
                            t("residual.value0_editions_476fcb", { value0: hit.editionCount }),
                            hit.languages.join("/"),
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </p>
                      </div>
                      {(() => {
                        const identity = resolveBookSearchIdentity(hit);
                        if (identity.kind === "existing") {
                          return (
                            <Link to="/books/$id" params={{ id: identity.workId }}>
                              <StateChip tone="success">
                                {t("booksLibraryPage.inLibrary")}
                              </StateChip>
                            </Link>
                          );
                        }
                        if (identity.kind === "new") {
                          return (
                            <Button
                              variant="secondary"
                              disabled={disabled || pending}
                              title={disabled ? disabledReason : undefined}
                              onClick={() => {
                                setError(null);
                                setPicked(hit);
                              }}
                            >
                              {t("booksLibraryPage.choose")}
                            </Button>
                          );
                        }
                        if (identity.kind === "conflict") {
                          return (
                            <div className="max-w-56 text-right">
                              <StateChip tone="neutral">
                                {t("booksLibraryPage.identityConflict")}
                              </StateChip>
                              <p role="status" className="mt-1 text-meta leading-4 text-ink-2">
                                {t("booksLibraryPage.reviewThisMatchWithAn")}
                              </p>
                            </div>
                          );
                        }
                        return (
                          <div className="max-w-56 text-right">
                            <StateChip tone="neutral">
                              {t("booksLibraryPage.identityUnavailable")}
                            </StateChip>
                            <p role="status" className="mt-1 text-meta leading-4 text-ink-2">
                              {t("booksLibraryPage.thisResultCannotBeOpened")}
                            </p>
                          </div>
                        );
                      })()}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="grid gap-4">
          <div className="flex gap-4">
            <SearchArtwork url={picked.coverUrl} className="h-28 w-20" />
            <div className="min-w-0">
              <h3 className="text-title font-semibold">{picked.title}</h3>
              <p className="mt-1 text-meta text-ink-3">
                {[
                  picked.authors.join(", "),
                  picked.firstPublishYear,
                  t("residual.value0_editions_476fcb", { value0: picked.editionCount }),
                ]
                  .filter(Boolean)
                  .join(" · ")}
              </p>
            </div>
          </div>
          <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-4">
            {ALL_FORMATS.map((item) => (
              <div
                key={item}
                className={`border p-3 ${selected.has(item) ? "border-accent bg-accent/5" : "border-rule"}`}
              >
                <span className="flex items-center gap-2 text-ui font-medium">
                  <ChoiceInput
                    id={`book-format-${item}`}
                    type="checkbox"
                    checked={selected.has(item)}
                    disabled={pending || disabled}
                    onChange={() =>
                      setSelected((current) => {
                        const next = new Set(current);
                        if (next.has(item)) next.delete(item);
                        else next.add(item);
                        return next;
                      })
                    }
                  />
                  <label htmlFor={`book-format-${item}`}>{item.toUpperCase()}</label>
                </span>
                {selected.has(item) && (
                  <label className="mt-2 flex items-center gap-2 text-meta text-ink-2">
                    <ChoiceInput
                      type="checkbox"
                      checked={optional.has(item)}
                      disabled={pending || disabled}
                      onChange={(event) =>
                        setOptional((current) => {
                          const next = new Set(current);
                          if (event.target.checked) next.add(item);
                          else next.delete(item);
                          return next;
                        })
                      }
                    />
                    {t("booksLibraryPage.optional")}
                  </label>
                )}
                {selected.has(item) && (
                  <label className="mt-2 grid gap-1 text-meta text-ink-2">
                    <span>{t("booksLibraryPage.qualityProfile")}</span>
                    <SelectInput
                      aria-label={t("booksLibraryPage.qualityProfileFor", {
                        toUpperCase: item.toUpperCase(),
                      })}
                      value={qualityProfileIds[item] ?? ""}
                      disabled={
                        pending ||
                        disabled ||
                        !qualityProfiles.isSuccess ||
                        qualityProfiles.isFetching
                      }
                      onChange={(event) =>
                        setQualityProfileIds((current) => ({
                          ...current,
                          [item]: event.target.value === "" ? null : event.target.value,
                        }))
                      }
                    >
                      <option value="">{t("booksLibraryPage.useDefault")}</option>
                      {qualityProfiles.data &&
                        availableBookQualityProfiles(qualityProfiles.data).map((profile) => (
                          <option key={profile.id} value={profile.id}>
                            {profile.name}
                            {profile.isDefault ? t("booksLibraryPage.installationDefault") : ""}
                          </option>
                        ))}
                    </SelectInput>
                  </label>
                )}
              </div>
            ))}
          </div>
          <label className="flex items-start gap-2 border border-rule p-3 text-meta text-ink-2">
            <ChoiceInput
              type="checkbox"
              checked={catalogueOnly}
              disabled={pending || disabled}
              onChange={(event) => setCatalogueOnly(event.target.checked)}
            />
            <span>
              <strong>{t("bookSeries.catalogueOnly")}</strong>
              <br />
              {t("bookSeries.catalogueOnlyHint")}
            </span>
          </label>
          <p className="text-meta text-ink-2">
            {t("booksLibraryPage.bookMatchingUsesProfileCustom")}
          </p>
          {qualityProfiles.isPending || qualityProfiles.isFetching ? (
            <p role="status" className="text-meta text-ink-2">
              {t("booksLibraryPage.loadingSharedQualityProfiles")}
            </p>
          ) : qualityProfiles.isError ? (
            <div className="flex flex-wrap items-center gap-2">
              <p role="alert" className="text-meta text-danger">
                {t("booksLibraryPage.qualityProfilesAreUnavailableOr")}
              </p>
              <Button
                type="button"
                variant="secondary"
                disabled={pending}
                onClick={() => void qualityProfiles.refetch()}
              >
                {t("booksLibraryPage.retryProfiles")}
              </Button>
            </div>
          ) : null}
          {disabled && <p className="text-meta text-ink-2">{disabledReason}</p>}
          {error && (
            <p role="alert" className="text-meta text-danger">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2 border-t border-rule pt-3">
            <Button variant="ghost" onClick={() => setPicked(null)} disabled={pending}>
              {t("booksLibraryPage.back")}
            </Button>
            <Button
              variant="primary"
              disabled={
                disabled ||
                !qualityProfiles.isSuccess ||
                qualityProfiles.isFetching ||
                (selected.size === 0 && !catalogueOnly) ||
                pending ||
                resolveBookSearchIdentity(picked).kind !== "new"
              }
              title={disabled ? disabledReason : undefined}
              onClick={() => {
                if (
                  !picked ||
                  disabled ||
                  !qualityProfiles.isSuccess ||
                  qualityProfiles.isFetching ||
                  pending ||
                  resolveBookSearchIdentity(picked).kind !== "new"
                )
                  return;
                const selection = {
                  hit: picked,
                  formats: [...selected],
                  catalogueOnly,
                  optionalFormats: [...optional],
                  qualityProfileIds,
                  generation: dialogGeneration.current,
                };
                setError(null);
                add.mutate(selection);
              }}
            >
              {pending ? t("booksLibraryPage.adding") : t("booksLibraryPage.addBook2")}
            </Button>
          </div>
        </div>
      )}
    </WorkspaceDialog>
  );
}
