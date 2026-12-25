import { useMemo, useState } from "react";
import { Link, useNavigate, useRouter } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import { compareSizes } from "../lib/size-sort.js";
import { compareNarrators, matchesNarrator, totalListeningHours } from "../lib/audiobook-narrator.js";
import { formatBytes, formatNumber } from "../lib/format.js";
import { useDebouncedValue, LIST_STALE_TIME_MS } from "../lib/library-list.js";
import { useUrlParam } from "../lib/url-state.js";
import { ActiveFilterChips, activeFilter } from "../components/ActiveFilterChips.js";
import { LibraryFilterBar, MediaLibraryStack } from "../components/MediaLibraryStack.js";
import { LibraryTable } from "../components/LibraryTable.js";
import { AudiobookEditionIdentityInputs } from "../components/AudiobookEditionIdentityInputs.js";
import {
  audiobookIdentityDraftChanges,
  emptyAudiobookIdentityDraft,
  type AudiobookIdentityDraft,
} from "../lib/audiobook-edition-identity.js";
import { WorkspaceDialog } from "../components/WorkspaceDialog.js";
import { SearchArtwork } from "../components/SearchArtwork.js";
import {
  Button,
  PosterCard,
  PosterGrid,
  SelectInput,
  StateChip,
  TextInput,
} from "../components/ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import type { OpenLibraryWorkHit } from "../lib/response-types.js";
import { versionAbridged } from "../lib/audiobook-versions.js";
import { t } from "../i18n/messages.js";
import {
  absPublicationState,
  groupAbsState,
  matchesAbsFilter,
  type AbsFilter,
  type AbsPublicationState,
} from "../lib/audiobook-abs-status.js";

interface AudiobookListRow {
  sizeBytes: number | null;
  workSizeBytes: number | null;
  id: string;
  workId?: string;
  subtitle?: string | null;
  narrators?: string[];
  abridged?: number | null;
  totalDurationSeconds?: number | null;
  title: string;
  author: string;
  series: string | null;
  language: string | null;
  monitored: number;
  posterUrl: string | null;
  /** OM048: latest Audiobookshelf publication; undefined when no integration is enabled */
  absPublication?: { state?: unknown; at?: string } | null;
}
interface WorkHit extends OpenLibraryWorkHit {
  editionId: string | null;
}
interface WorkGroup {
  key: string;
  editions: AudiobookListRow[];
  primary: AudiobookListRow;
}

const AUDIOBOOK_FILTERS = ["all", "monitored", "unmonitored", "multiple"] as const;
type AudiobookFilter = (typeof AUDIOBOOK_FILTERS)[number];
const AUDIOBOOK_SORTS = ["title", "author", "narrator", "duration", "editions", "size-asc", "size-desc"] as const;
type AudiobookSort = (typeof AUDIOBOOK_SORTS)[number];
const ABS_FILTERS: readonly AbsFilter[] = ["all", "published", "notPublished", "skipped"];

function workGroups(editions: AudiobookListRow[]): WorkGroup[] {
  const map = new Map<string, AudiobookListRow[]>();
  for (const edition of editions) {
    const key = edition.workId ?? edition.id;
    map.set(key, [...(map.get(key) ?? []), edition]);
  }
  return [...map.entries()].map(([key, items]) => ({ key, editions: items, primary: items[0]! }));
}
function durationLabel(seconds: number | null | undefined): string {
  if (!seconds) return "—";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return `${hours}h ${minutes}m`;
}
function workState(group: WorkGroup) {
  if (group.editions.some((edition) => edition.monitored === 1))
    return <StateChip tone="wanted">{t("audiobooksLib.monitored")}</StateChip>;
  return <StateChip tone="neutral">{t("audiobooksLib.unmonitored")}</StateChip>;
}
/** OM048: In Audiobookshelf / not published, from the latest recorded publication. */
function workAbsState(group: WorkGroup, absEnabled: boolean): AbsPublicationState | null {
  return groupAbsState(group.editions.map((edition) => absPublicationState(absEnabled, edition.absPublication)));
}
const ABS_TONE = { published: "success", skipped: "warning", notPublished: "neutral" } as const;
function AbsChip({ state }: { state: AbsPublicationState | null }) {
  if (!state) return null;
  return <StateChip tone={ABS_TONE[state]}>{t(`audiobooksLib.abs.${state}`)}</StateChip>;
}
function workStates(group: WorkGroup, absEnabled: boolean) {
  const abs = workAbsState(group, absEnabled);
  // OM050: an abridged copy is flagged on the card, so it is not mistaken for the full book
  const abridged = group.editions.length > 0 && group.editions.every((edition) => edition.abridged === 1);
  if (!abs && !abridged) return workState(group);
  return (
    <span className="inline-flex flex-wrap justify-end gap-1">
      {workState(group)}
      {abridged && <StateChip tone="warning">{versionAbridged(true)}</StateChip>}
      <AbsChip state={abs} />
    </span>
  );
}

export function AudiobooksLibraryPage() {
  // In-app navigation keeps the loaded app and its cached data; a full reload would not.
  const router = useRouter();
  const navigate = useNavigate();
  const qc = useQueryClient();
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const observe = useObserveMode({ enabled: isAdmin });
  const effectsDisabled = !isAdmin || !observe.isSuccess || observe.data.observe;
  const disabledReason = !isAdmin
    ? t("audiobooksLib.disabled.admin")
    : observe.data?.observe
      ? t("audiobooksLib.disabled.observe")
      : t("audiobooksLib.disabled.unknown");
  const list = useQuery({
    queryKey: ["audiobooks"],
    queryFn: ({ signal }) =>
      api<{ editions: AudiobookListRow[]; audiobookshelf?: { enabled?: unknown } }>("/audiobooks", { signal }),
    staleTime: LIST_STALE_TIME_MS,
  });
  const [query, setQuery] = useUrlParam<string>("q", "");
  const [filter] = useUrlParam<AudiobookFilter>("filter", "all", AUDIOBOOK_FILTERS);
  const absEnabled = list.data?.audiobookshelf?.enabled === true;
  const [absFilter] = useUrlParam<AbsFilter>("abs", "all", ABS_FILTERS);
  const [sort] = useUrlParam<AudiobookSort>("sort", "title", AUDIOBOOK_SORTS);
  const [narrator, setNarrator] = useUrlParam<string>("narrator", "");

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
  const setFilter = (value: AudiobookFilter) => setListParameter("filter", value, "all");
  const setAbsFilter = (value: AbsFilter) => setListParameter("abs", value, "all");
  const setSort = (value: AudiobookSort) => setListParameter("sort", value, "title");
  const [addOpen, setAddOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const groups = useMemo(() => workGroups(list.data?.editions ?? []), [list.data]);
  const listeningHours = useMemo(() => totalListeningHours(groups.map((group) => group.primary)), [groups]);
  const visible = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return groups
      .filter((group) => {
        const edition = group.primary;
        if (
          needle &&
          !`${edition.title} ${edition.author} ${edition.series ?? ""} ${(edition.narrators ?? []).join(" ")}`
            .toLocaleLowerCase()
            .includes(needle)
        )
          return false;
        if (filter === "monitored" && !group.editions.some((item) => item.monitored === 1))
          return false;
        if (filter === "unmonitored" && group.editions.some((item) => item.monitored === 1))
          return false;
        if (filter === "multiple" && group.editions.length < 2) return false;
        if (!matchesNarrator(group.editions, narrator)) return false;
        if (absEnabled && !matchesAbsFilter(workAbsState(group, absEnabled), absFilter)) return false;
        return true;
      })
      .sort((a, b) => {
        if (sort === "size-asc" || sort === "size-desc")
          return (
            compareSizes(
              a.primary.workSizeBytes,
              b.primary.workSizeBytes,
              sort === "size-asc" ? "asc" : "desc"
            ) || a.key.localeCompare(b.key)
          );
        if (sort === "author")
          return (
            a.primary.author.localeCompare(b.primary.author) ||
            a.primary.title.localeCompare(b.primary.title)
          );
        if (sort === "narrator")
          return compareNarrators(a.primary, b.primary) || a.primary.title.localeCompare(b.primary.title);
        if (sort === "duration")
          return (
            (b.primary.totalDurationSeconds ?? 0) - (a.primary.totalDurationSeconds ?? 0) ||
            a.primary.title.localeCompare(b.primary.title)
          );
        if (sort === "editions")
          return (
            b.editions.length - a.editions.length || a.primary.title.localeCompare(b.primary.title)
          );
        return a.primary.title.localeCompare(b.primary.title, undefined, {
          sensitivity: "base",
          numeric: true,
        });
      });
  }, [absEnabled, absFilter, filter, groups, narrator, query, sort]);

  return (
    <>
      <MediaLibraryStack
        title={t("audiobooksLib.title")}
        subtitle={t("audiobooksLib.subtitle")}
        storageKey="mediarr.audiobooks.density"
        query={list}
        count={groups.length}
        isEmpty={(data) => data.editions.length === 0}
        emptyText={t("audiobooksLib.empty")}
        actions={
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              variant="primary"
              disabled={effectsDisabled}
              title={effectsDisabled ? disabledReason : undefined}
              onClick={() => setAddOpen(true)}
            >
              {t("audiobooksLib.add")}
            </Button>
            <Link
              to="/workbench"
              className="flex min-h-11 items-center rounded-control border border-rule-strong px-3 py-2 text-meta text-ink hover:bg-interactive md:min-h-8 md:py-1.5"
            >
              {t("audiobooksLib.importExisting")}
            </Link>
            <Link
              to="/integrations"
              className="flex min-h-11 items-center rounded-control border border-rule px-3 py-2 text-meta text-ink-2 hover:bg-interactive hover:text-ink md:min-h-8 md:py-1.5"
            >{t("audiobooksLibraryPage.audiobookshelf")}</Link>
          </div>
        }
        toolbar={
          <div className="grid gap-2">
            <LibraryFilterBar>
              <TextInput
                type="search"
                aria-label={t("audiobooksLib.search")}
                maxLength={200}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("audiobooksLib.search.placeholder")}
                className="min-w-[min(100%,18rem)] flex-1 sm:max-w-sm"
              />
              <TextInput
                type="search"
                aria-label={t("audiobooksLib.narratorFilter")}
                maxLength={200}
                value={narrator}
                onChange={(event) => setNarrator(event.target.value)}
                placeholder={t("audiobooksLib.narratorFilter")}
                className="w-44"
              />
              <SelectInput
                aria-label={t("audiobooksLib.filter")}
                className="w-auto min-w-40"
                value={filter}
                onChange={(event) => setFilter(event.target.value as AudiobookFilter)}
              >
                <option value="all">{t("audiobooksLib.filter.all")}</option>
                <option value="monitored">{t("audiobooksLib.filter.monitored")}</option>
                <option value="unmonitored">{t("audiobooksLib.filter.unmonitored")}</option>
                <option value="multiple">{t("audiobooksLib.filter.multiple")}</option>
              </SelectInput>
              {absEnabled && (
                <SelectInput
                  aria-label={t("audiobooksLib.abs.filter")}
                  className="w-auto min-w-40"
                  value={absFilter}
                  onChange={(event) => setAbsFilter(event.target.value as AbsFilter)}
                >
                  <option value="all">{t("audiobooksLib.abs.all")}</option>
                  <option value="published">{t("audiobooksLib.abs.published")}</option>
                  <option value="notPublished">{t("audiobooksLib.abs.notPublished")}</option>
                  <option value="skipped">{t("audiobooksLib.abs.skipped")}</option>
                </SelectInput>
              )}
              <SelectInput
                aria-label={t("audiobooksLib.sort")}
                className="w-auto min-w-40"
                value={sort}
                onChange={(event) => setSort(event.target.value as AudiobookSort)}
              >
                <option value="title">{t("audiobooksLib.sort.title")}</option>
                <option value="author">{t("audiobooksLib.sort.author")}</option>
                <option value="narrator">{t("audiobooksLib.sort.narrator")}</option>
                <option value="duration">{t("audiobooksLib.sort.duration")}</option>
                <option value="editions">{t("audiobooksLib.sort.editions")}</option>
                <option value="size-desc">{t("audiobooksLib.sort.sizeDesc")}</option>
                <option value="size-asc">{t("audiobooksLib.sort.sizeAsc")}</option>
              </SelectInput>
              <span className="ml-auto text-meta text-ink-3" role="status">
                {t("audiobooksLib.visible", {
                  visible: visible.length,
                  total: groups.length,
                  editions: list.data?.editions.length ?? 0,
                })}
              </span>
              {listeningHours !== null && (
                // OM057: how much there is to listen to, across the whole library
                <span className="text-meta text-ink-3">
                  {t("audiobooksLib.listeningHours", { hours: formatNumber(listeningHours) })}
                </span>
              )}
            </LibraryFilterBar>
            <ActiveFilterChips
              filters={[
                activeFilter("search", query.trim() !== "", t("library.filters.search", { value: query.trim() }), () => setQuery("")),
                activeFilter("state", filter !== "all", t(`audiobooksLib.filter.${filter}`), () => setFilter("all")),
                activeFilter("narrator", narrator.trim() !== "", t("audiobooksLib.narratorChip", { value: narrator.trim() }), () => setNarrator("")),
                activeFilter("abs", absEnabled && absFilter !== "all", absFilter === "all" ? "" : t(`audiobooksLib.abs.${absFilter}`), () => setAbsFilter("all")),
              ]}
            />
            {observe.data?.observe && (
              <p className="border-l-2 border-warning bg-warning/5 px-3 py-2 text-meta text-ink-2">
                {t("audiobooksLib.observeNotice")}
              </p>
            )}
            {notice && (
              <p
                role="status"
                className="border-l-2 border-info bg-info/5 px-3 py-2 text-meta text-ink-2"
              >
                {notice}
              </p>
            )}
          </div>
        }
        renderTable={() => (
          <div className="border-t border-rule">
            <LibraryTable minWidth={960}>
              <thead>
                <tr className="border-b border-rule text-left text-label uppercase tracking-label text-ink-3">
                  <th className="py-2 pr-3 font-medium">{t("audiobooksLib.col.title")}</th>
                  <th className="w-48 py-2 pr-3 font-medium">{t("audiobooksLib.col.author")}</th>
                  <th className="w-48 py-2 pr-3 font-medium">{t("audiobooksLib.col.narrator")}</th>
                  <th className="w-24 py-2 pr-3 text-right font-medium">{t("audiobooksLib.col.editions")}</th>
                  <th className="w-28 py-2 pr-3 text-right font-medium">{t("audiobooksLib.col.duration")}</th>
                  <th className="w-28 py-2 pr-3 text-right font-medium">{t("audiobooksLib.col.size")}</th>
                  <th className="w-44 py-2 text-right font-medium">{t("audiobooksLib.col.state")}</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((group) => (
                  <tr
                    key={group.key}
                    className="border-b border-rule align-middle hover:bg-interactive/30"
                  >
                    <td className="py-2 pr-3">
                      <Link
                        to="/audiobooks/$id"
                        params={{ id: group.primary.id }}
                        className="font-medium text-ink outline-none hover:text-accent focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        {group.primary.title}
                      </Link>
                      {group.primary.series && (
                        <p className="mt-0.5 text-meta text-ink-3">{group.primary.series}</p>
                      )}
                    </td>
                    <td className="py-2 pr-3 text-ink-2">{group.primary.author}</td>
                    <td className="py-2 pr-3 text-ink-2">
                      {group.primary.narrators?.join(", ") || "—"}
                    </td>
                    <td className="py-2 pr-3 text-right text-meta text-ink-2">
                      {group.editions.length}
                    </td>
                    <td className="py-2 pr-3 text-right text-meta text-ink-2">
                      {durationLabel(group.primary.totalDurationSeconds)}
                    </td>
                    <td className="py-2 pr-3 text-right text-meta text-ink-2">
                      {group.primary.workSizeBytes == null
                        ? t("audiobooksLib.unknown")
                        : formatBytes(group.primary.workSizeBytes)}
                    </td>
                    <td className="py-2 text-right">{workStates(group, absEnabled)}</td>
                  </tr>
                ))}
              </tbody>
            </LibraryTable>
          </div>
        )}
        renderGrid={(_data, dense) => (
          <PosterGrid dense={dense} minCardWidth={170}>
            {visible.map((group) => (
              <Link
                key={group.key}
                to="/audiobooks/$id"
                params={{ id: group.primary.id }}
                className="rounded-panel outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <PosterCard
                  aspect="square"
                  title={group.primary.title}
                  subtitle={[
                    group.primary.author,
                    group.primary.workSizeBytes == null
                      ? t("audiobooksLib.sizeUnknown")
                      : formatBytes(group.primary.workSizeBytes),
                    group.primary.narrators?.join(", "),
                    group.editions.length > 1 ? t("audiobooksLib.editions", { count: group.editions.length }) : null,
                    durationLabel(group.primary.totalDurationSeconds),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  posterUrl={group.editions.find((item) => item.posterUrl)?.posterUrl ?? null}
                  state={workStates(group, absEnabled)}
                />
              </Link>
            ))}
          </PosterGrid>
        )}
      />
      <AddAudiobookDialog
        open={addOpen}
        onClose={() => setAddOpen(false)}
        disabled={effectsDisabled}
        disabledReason={disabledReason}
        onAdded={(id) => {
          setAddOpen(false);
          setNotice(t("audiobooksLib.added"));
          void qc.invalidateQueries({ queryKey: ["audiobooks"] });
          router.history.push(`/audiobooks/${id}`);
        }}
      />
    </>
  );
}

function AddAudiobookDialog({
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
  const typedQuery = typed.trim();
  const q = useDebouncedValue(typedQuery, 350);
  const searchSettling = typedQuery !== q;
  const [picked, setPicked] = useState<WorkHit | null>(null);
  const [manual, setManual] = useState(false);
  const [author, setAuthor] = useState("");
  const [title, setTitle] = useState("");
  const [identity, setIdentity] = useState<AudiobookIdentityDraft>(() => ({
    ...emptyAudiobookIdentityDraft(),
    abridged: "unabridged",
  }));
  const identityChanges = audiobookIdentityDraftChanges(identity);
  const [error, setError] = useState<string | null>(null);
  const search = useQuery({
    queryKey: ["audiobook-search", q],
    queryFn: ({ signal }) =>
      api<{ configured: boolean; results: WorkHit[] }>(
        `/audiobooks/search?q=${encodeURIComponent(q)}&limit=10`, { signal }
      ),
    enabled: open && !searchSettling && q.length >= 2 && !picked && !manual,
  });
  const create = useMutation({
    mutationFn: () => {
      if (!identityChanges) throw new Error(t("audiobooksLibraryPage.invalidEditionIdentityFields"));
      return api<{ editionId: string; duplicate: boolean }>("/audiobooks", {
        method: "POST",
        body: JSON.stringify({
          author: picked ? (picked.authors[0] ?? "Unknown author") : author.trim(),
          title: picked ? picked.title : title.trim(),
          ...(picked?.firstPublishYear ? { firstPublishedYear: picked.firstPublishYear } : {}),
          ...(picked?.isbns[0] ? { isbn: picked.isbns[0] } : {}),
          ...identityChanges,
          ...(picked
            ? {
                identifiers: [
                  { type: "openlibrary-work", value: picked.olid, provider: "openlibrary" },
                  ...picked.isbns
                    .slice(0, 1)
                    .map((isbn) => ({ type: "isbn", value: isbn, provider: "openlibrary" })),
                ],
              }
            : {}),
        }),
      });
    },
    onSuccess: (result) => {
      setTyped("");
      setPicked(null);
      setManual(false);
      setAuthor("");
      setTitle("");
      setIdentity({ ...emptyAudiobookIdentityDraft(), abridged: "unabridged" });
      setError(null);
      onAdded(result.editionId);
    },
    onError: (cause: unknown) =>
      setError(
        cause instanceof ApiRequestError
          ? cause.message
          : t("audiobooksLib.addFailed")
      ),
  });
  const confirming = picked != null || manual;
  return (
    <WorkspaceDialog
      open={open}
      onClose={onClose}
      title={t("audiobooksLib.dialog.title")}
      description={t("audiobooksLib.dialog.description")}
      width="3xl"
    >
      {!confirming ? (
        <div className="grid gap-3">
          <div className="flex flex-wrap items-center gap-2">
            <TextInput
              autoFocus
              type="search"
              value={typed}
              onChange={(event) => setTyped(event.target.value)}
              aria-label={t("audiobooksLib.dialog.search")} placeholder={t("audiobooksLib.dialog.search")}
              className="min-w-[min(100%,22rem)] flex-1"
            />
            <Button variant="ghost" onClick={() => setManual(true)}>
              {t("audiobooksLib.dialog.manual")}
            </Button>
          </div>
          {typedQuery.length >= 2 && (
            <div className="overflow-hidden border-y border-rule">
              {searchSettling || search.isPending || (search.isError && search.isFetching) ? (
                <p role="status" className="px-3 py-3 text-ui text-ink-3">{t("audiobooksLib.dialog.searching")}</p>
              ) : search.isError ? (
                <div className="flex flex-wrap items-center gap-2 px-3 py-3">
                  <p role="alert" className="text-ui text-danger">{t("audiobooksLib.dialog.unreachable")}</p>
                  <Button variant="secondary" onClick={() => void search.refetch()}>{t("common.retry")}</Button>
                </div>
              ) : search.data?.configured === false ? (
                <p role="status" className="px-3 py-3 text-ui text-ink-3">{t("audiobooksLib.dialog.notConfigured")}</p>
              ) : (search.data?.results ?? []).length === 0 ? (
                <p className="px-3 py-3 text-ui text-ink-3">{t("audiobooksLib.dialog.noMatches")}</p>
              ) : (
                <ul className="divide-y divide-rule">
                  {search.data!.results.map((hit) => (
                    <li key={hit.olid} className="flex items-center gap-3 px-2 py-2">
                      <SearchArtwork url={hit.coverUrl} className="h-16 w-11" />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-ui font-medium">{hit.title}</p>
                        <p className="truncate text-meta text-ink-3">
                          {[
                            hit.authors.join(", "),
                            hit.firstPublishYear,
                            t("audiobooksLib.editions", { count: hit.editionCount }),
                          ]
                            .filter(Boolean)
                            .join(" · ")}
                        </p>
                      </div>
                      {hit.editionId ? (
                        <Link to="/audiobooks/$id" params={{ id: hit.editionId }}>
                          <StateChip tone="success">{t("audiobooksLib.dialog.inLibrary")}</StateChip>
                        </Link>
                      ) : (
                        <Button variant="secondary" onClick={() => setPicked(hit)}>
                          {t("audiobooksLib.dialog.choose")}
                        </Button>
                      )}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="grid gap-4">
          {picked ? (
            <div className="flex gap-4">
              <SearchArtwork url={picked.coverUrl} className="h-24 w-16" />
              <div>
                <h3 className="text-title font-semibold">{picked.title}</h3>
                <p className="mt-1 text-meta text-ink-3">
                  {[
                    picked.authors.join(", "),
                    picked.firstPublishYear,
                    picked.isbns[0] ? `ISBN ${picked.isbns[0]}` : null,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </p>
              </div>
            </div>
          ) : (
            <div className="grid gap-3 sm:grid-cols-2">
              <label className="grid gap-1 text-meta text-ink-2">
                {t("audiobooksLib.dialog.author")}
                <TextInput value={author} onChange={(event) => setAuthor(event.target.value)} />
              </label>
              <label className="grid gap-1 text-meta text-ink-2">
                {t("audiobooksLib.dialog.titleField")}
                <TextInput value={title} onChange={(event) => setTitle(event.target.value)} />
              </label>
            </div>
          )}
          <AudiobookEditionIdentityInputs
            value={identity}
            onChange={setIdentity}
            disabled={disabled || create.isPending}
          />
          {!identityChanges && (
            <p role="alert" className="text-meta text-danger">
              {t("audiobooksLib.dialog.identityInvalid")}
            </p>
          )}
          {disabled && <p className="text-meta text-warning">{disabledReason}</p>}
          {error && (
            <p role="alert" className="text-meta text-danger">
              {error}
            </p>
          )}
          <div className="flex justify-end gap-2 border-t border-rule pt-3">
            <Button
              variant="ghost"
              onClick={() => {
                setPicked(null);
                setManual(false);
              }}
            >
              {t("audiobooksLib.dialog.back")}
            </Button>
            <Button
              variant="primary"
              disabled={
                disabled ||
                create.isPending ||
                !identityChanges ||
                (!picked && (!author.trim() || !title.trim()))
              }
              title={disabled ? disabledReason : undefined}
              onClick={() => create.mutate()}
            >
              {create.isPending ? t("audiobooksLib.dialog.adding") : t("audiobooksLib.dialog.submit")}
            </Button>
          </div>
        </div>
      )}
    </WorkspaceDialog>
  );
}
