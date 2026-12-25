import { WantedTraktSourceChip } from "../components/WantedTraktSourceChip.js";
import type { WantedSource } from "@mediarr/contracts/requests/wanted";
import { useEffect, useRef, useState } from "react";
import { useNavigate, useSearch } from "@tanstack/react-router";
import type { WantedSearch } from "../lib/wanted-search.js";
import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { canOperate, isCurrentMixedReadScope, mixedReadScope, useSession } from "../auth.js";
import type { SessionResponse } from "@mediarr/contracts";
import { MAX_BULK_SEARCH, runWantedBulkSearch, type WantedBulkResult, type WantedSearchTarget } from "../lib/wanted-bulk-search.js";
import { MAX_ALL_SEARCH, collectWantedTargets, runWantedSearchInBatches } from "../lib/wanted-all-search.js";
import { confirmAction } from "../components/ConfirmHost.js";
import { formatClockTime, formatDate, formatDateTime, formatRecent, formatRelative } from "../lib/format.js";
import { nextSearchRound } from "../lib/home-signals.js";
import { api } from "../lib/api.js";
import { MediaSearchActions } from "../components/MediaSearchActions.js";
import { MovieSearchWindowStatus } from "../components/MovieSearchWindowStatus.js";
import { VideoUpgradeBudget } from "../components/VideoUpgradeBudget.js";
import { VideoUpgradeBudgetHold } from "../components/VideoUpgradeBudgetHold.js";
import { WantedUnfollow } from "../components/WantedUnfollow.js";
import { VideoSearchTitlesAction } from "../components/VideoSearchTitlesAction.js";
import { Tooltip } from "../components/ui/Tooltip.js";
import {
  ActionMenu,
  Button,
  ExactTime,
  PageHeader,
  PosterThumb,
  QueryErrorState,
  SelectInput,
  StateChip,
  TextInput,
} from "../components/ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t, type MessageKey } from "../i18n/messages.js";
import { wantedReasonParts } from "../lib/operator-copy.js";
import { UiIcon } from "../components/UiIcon.js";
import { wantedAge } from "../lib/wanted-age.js";
import { transferLabel } from "../lib/active-transfer.js";
import { focusNextWantedRow, wantedRowTransfer } from "../lib/wanted-row-state.js";
import type { AcquisitionSearchOutcome } from "../lib/acquisition-search.js";

const DOMAINS = [
  ["movie", "wanted.domain.movie"],
  ["series", "wanted.domain.series"],
  ["music", "wanted.domain.music"],
  ["book", "wanted.domain.book"],
  ["audiobook", "wanted.domain.audiobook"],
  ["comic", "wanted.domain.comic"],
  ["podcast", "wanted.domain.podcast"],
  ["creator", "wanted.domain.creator"],
  ["game", "wanted.domain.game"],
] as const satisfies readonly (readonly [string, MessageKey])[];

interface WantedItem {
  sources?: WantedSource[];
  id: string;
  domain: string;
  title: string;
  href: string;
  resourceRef: string | null;
  searchTitlesTarget?: { kind: "movie" | "series"; id: string };
  reasons: string[];
  lastSearch?: { at: string; results: number; outcome: string } | null;
  /** FS119 — a grab for this item is already on its way (optional for older servers). */
  activeTransfer?: { status: string; progress: number | null } | null;
  /** VI083 — current quality and cutoff per slot below its cutoff (optional for older servers). */
  upgrades?: { slot: string; current: string; target: string; currentScore?: number; targetScore?: number | null }[];
  /** MA121 — the title's poster; absent on older servers, null without stored artwork. */
  posterUrl?: string | null;
  /** VI081 — first recorded search; absent on older servers, null when never searched. */
  firstSearchAt?: string | null;
  /** FS117 — the derived missing-since date the longest-missing order sorts on (only with that order). */
  missingSince?: string | null;
  /** AU-F02: a film's year; absent on older servers. */
  year?: number | null;
  gameRelease?: { date: string | null; status: "upcoming" | "released" | "unknown" };
  searchWindow?: unknown;
  upgradeBudgetHold?: unknown;
}

function WantedGameRelease({ item }: { item: WantedItem }) {
  if (item.domain !== "game") return null;
  const evidence = item.gameRelease;
  return <p className="mt-1 text-meta text-ink-3">{t(evidence?.status === "upcoming" ? "gameWishlist.upcoming" : evidence?.status === "released" ? "gameWishlist.released" : "gameWishlist.releaseUnknown")}{evidence?.date ? ` · ${formatDate(evidence.date)}` : ""}{" · "}{t("gameWishlist.noAcquisition")}</p>;
}

/** FS117: "Ontbreekt sinds 3 mrt 2021" — the exact date the longest-missing order compares. */
function MissingSince({ item }: { item: WantedItem }) {
  if (!item.missingSince || !/^\d{4}-\d{2}-\d{2}$/.test(item.missingSince)) return null;
  return <span className="mt-1 block text-meta text-ink-3">{t("wanted.missingSince", { date: formatDate(item.missingSince) })}</span>;
}

/** VI081: "Searched for 41 days" with a thin bar that grows the longer a title stays missing. */
function WantedAge({ item }: { item: WantedItem }) {
  const age = wantedAge(item.firstSearchAt, Date.now());
  if (!age) return null;
  return (
    <span className="mt-1 block text-meta text-ink-3">
      <ExactTime at={item.firstSearchAt ?? undefined}>{t("wanted.searchedFor", { days: age.days })}</ExactTime>
      <span aria-hidden="true" className="mt-0.5 block h-1 w-24 overflow-hidden rounded-full bg-rule">
        <span className="block h-full rounded-full bg-ink-3" style={{ width: `${Math.round(age.fraction * 100)}%` }} />
      </span>
    </span>
  );
}

/** VI083: "WEBDL-720p → Bluray-1080p" chips for an upgrade, the plain sentence for other reasons. */
function WantedReasons({ item }: { item: WantedItem }) {
  const parts = wantedReasonParts(item);
  return (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-1">
      {parts.map((part, index) =>
        part.kind === "text" ? (
          <span key={index}>{part.text}</span>
        ) : (
          <span
            key={index}
            className="inline-flex flex-wrap items-center gap-1"
          >
            <span className="sr-only">{t("wanted.upgradeFromTo", { current: part.current, target: part.target })}</span>
            {part.slot !== "default" && <span className="text-ink-3">{part.slot}</span>}
            <span aria-hidden="true" className="rounded-control border border-rule bg-raised px-1.5 py-0.5 text-ink-2">{part.current}</span>
            <UiIcon name="arrow_forward" className="text-meta text-ink-3" />
            <span aria-hidden="true" className="rounded-control border border-accent/40 bg-accent-muted/20 px-1.5 py-0.5 text-ink">{part.target}</span>
            {/* FS122: how far the custom-format score is from the profile's score cutoff */}
            {part.score && <span className="text-ink-3">{part.score}</span>}
          </span>
        )
      )}
    </span>
  );
}

/** "Nog nooit gezocht" or "Laatst gezocht 2 uur geleden · 14 resultaten": the first thing to know. */
function lastSearchLabel(item: WantedItem): string | null {
  if (item.lastSearch === undefined) return null;
  if (item.lastSearch === null) return t("wanted.lastSearch.never");
  const when = formatRecent(item.lastSearch.at);
  if (item.lastSearch.outcome === "failed") return t("wanted.lastSearch.failed", { when });
  return item.lastSearch.results === 0
    ? t("wanted.lastSearch.none", { when })
    : t("wanted.lastSearch.results", { when, count: item.lastSearch.results });
}

interface WantedResult {
  items: WantedItem[];
  nextCursor: string | null;
  scanned: number;
  limitations: string[];
  /** VI082: the automatic search round; absent on older servers, null when not scheduled */
  searchRound?: {
    nextAt: string | null;
    lastAt: string | null;
    /** FS124: the campaign the next round serves; absent on older servers, null without an active one */
    campaign?: { name: string; type: string; batchSize: number } | null;
  } | null;
}

/** VI082: "Next automatic round at 22:15 · previous 8 minutes ago". */
function SearchRoundLine({ round }: { round: WantedResult["searchRound"] }) {
  if (!round) return null;
  const next = nextSearchRound(round.nextAt);
  if (!next && !round.lastAt) return null;
  return (
    <p className="mb-2 flex flex-wrap items-center gap-x-2 text-meta text-ink-3">
      <UiIcon name="schedule" className="text-meta" />
      {next ? (
        <span>
          {next.kind === "at"
            ? t("wanted.round.nextAt", { time: formatClockTime(next.at) })
            : t("wanted.round.soon")}
        </span>
      ) : (
        <span>{t("wanted.round.off")}</span>
      )}
      {next && round.campaign && (
        // FS124: which campaign runs and how many titles it searches at most
        <span className="text-ink-2">
          {t(round.campaign.batchSize === 1 ? "wantedRound.campaignOne" : "wantedRound.campaign", {
            name: round.campaign.name,
            count: round.campaign.batchSize,
          })}
        </span>
      )}
      {next && round.campaign === null && <span>{t("wantedRound.noCampaign")}</span>}
      {round.lastAt && <ExactTime at={round.lastAt}>{t("wanted.round.last", { ago: formatRelative(round.lastAt) })}</ExactTime>}
    </p>
  );
}

function domainLabel(domain: string): string {
  const key = DOMAINS.find(([value]) => value === domain)?.[1];
  return key ? t(key) : domain;
}

function selectionKey(item: WantedItem): string | null {
  return item.resourceRef;
}

export function WantedPage() {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  if (!scope) return <p role="status">{t("common.loading")}</p>;
  return <WantedContent key={JSON.stringify([...scope, session.data?.user.role])} scope={scope} />;
}

function WantedContent({ scope }: { scope: readonly [string, boolean] }) {
  const filters = useSearch({ from: "/wanted" });
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const individualSearches = useIsMutating({ mutationKey: ["automatic-acquisition"] });
  const session = useSession();
  const sourceAdmin = session.isSuccess && !session.isFetching && session.data?.user.role === "admin" && !queryClient.getQueryState(["session"])?.isInvalidated;
  const state = filters.state ?? "missing";
  const domain = filters.domain ?? "";
  const q = filters.q ?? "";
  const cursor = filters.cursor;
  // FS117: longest-missing order only applies to the Missing list
  const sort = state === "missing" ? filters.sortBy : undefined;
  const [typed, setTyped] = useState(q);
  const [previous, setPrevious] = useState<Map<string, string | undefined>>(() => new Map());
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [bulkStatus, setBulkStatus] = useState<WantedBulkResult | null>(null);
  const [progress, setProgress] = useState<WantedBulkResult | null>(null);
  const [stopping, setStopping] = useState(false);
  // FS118 — rows grabbed from this page, shown as queued until the next refresh catches up
  const [grabbedHere, setGrabbedHere] = useState<Set<string>>(() => new Set());
  const run = useRef<{ stop: boolean; view: string; abandoned: boolean } | null>(null);
  const view = JSON.stringify([state, domain, q, sort, cursor]);
  const currentView = useRef(view);
  currentView.current = view;
  useEffect(() => () => { if (run.current) { run.current.stop = true; run.current.abandoned = true; } }, []);
  useEffect(() => {
    if (run.current && run.current.view !== view) { run.current.stop = true; run.current.abandoned = true; }
    setSelected(new Set()); setBulkStatus(null); setProgress(null);
  }, [view]);
  const stopUnsent = (abandon = false) => { if (run.current) { run.current.stop = true; run.current.abandoned ||= abandon; } };
  const heading = useRef<HTMLHeadingElement>(null);
  const focusAfterLoad = useRef(false);
  useEffect(() => setTyped(q), [q]);
  const update = (patch: WantedSearch) => {
    stopUnsent(true);
    setPrevious(new Map());
    setSelected(new Set());
    setBulkStatus(null);
    focusAfterLoad.current = true;
    void navigate({ to: "/wanted", search: { ...filters, ...patch, cursor: undefined } });
  };
  const wanted = useQuery({
    queryKey: ["wanted", state, domain, q, sort, cursor, ...scope],
    gcTime: 30_000,
    queryFn: ({ signal }) => {
      const params = new URLSearchParams({
        state,
        limit: "50",
        ...(domain ? { domain } : {}),
        ...(q ? { q } : {}),
        ...(sort ? { sort } : {}),
        ...(cursor ? { cursor } : {}),
      });
      return api<WantedResult>(`/wanted?${params}`, { signal });
    },
  });
  const observe = useObserveMode({ enabled: Boolean(session.data) });
  const items = wanted.data?.items ?? [];
  // MA121: the phone card names the next automatic round; a past or unknown time is not shown
  const nextRound = nextSearchRound(wanted.data?.searchRound?.nextAt);
  const nextRoundAt = nextRound?.kind === "at" ? nextRound.at : null;
  const limitations = wanted.data?.limitations ?? [];
  const hasNextPage = Boolean(wanted.data?.nextCursor);
  // an item that is already on its way is never searched again in bulk (FS119)
  const searchableItems = items.filter(
    (item): item is WantedItem & { resourceRef: string } =>
      Boolean(item.resourceRef) && !wantedRowTransfer(item, grabbedHere)
  );
  const rowOutcome = (item: WantedItem) => (outcome: AcquisitionSearchOutcome) => {
    if (!item.resourceRef) return;
    if (outcome.status !== "grabbed" && !("grabbed" in outcome && outcome.grabbed)) return;
    const ref = item.resourceRef;
    setGrabbedHere((current) => new Set(current).add(ref));
    setSelected((current) => {
      if (!current.has(ref)) return current;
      const next = new Set(current);
      next.delete(ref);
      return next;
    });
    focusNextWantedRow(
      items.map((row) => row.resourceRef),
      ref
    );
  };
  const selectedItems = searchableItems.filter((item) => selected.has(item.resourceRef));
  const canMutate =
    canOperate(session.data?.user.role) && observe.mutationsAllowed && !wanted.isError;
  const permitted = useRef(canMutate);
  permitted.current = canMutate;

  useEffect(() => {
    const visible = new Set(searchableItems.map((item) => item.resourceRef));
    setSelected((current) => {
      const next = new Set([...current].filter((resourceRef) => visible.has(resourceRef)));
      if (next.size === current.size && [...next].every((resourceRef) => current.has(resourceRef))) {
        return current;
      }
      return next;
    });
  }, [wanted.dataUpdatedAt]);

  // One run at a time, for the visible view only; stopping leaves unsent titles unsent.
  const startRun = () => {
    const token = { stop: false, view, abandoned: false };
    run.current = token; setStopping(false); setProgress(null); setBulkStatus(null);
    const activeView = () => !token.abandoned && currentView.current === token.view && isCurrentMixedReadScope(queryClient, scope);
    const canContinue = () => {
      const currentSession = queryClient.getQueryData<SessionResponse | null>(["session"]);
      return queryClient.isMutating({ mutationKey: ["automatic-acquisition"] }) === 0 && !token.stop && activeView() && canOperate(currentSession?.user.role) && permitted.current;
    };
    return { activeView, canContinue };
  };
  const sendSearch = async (target: WantedSearchTarget) => {
    try {
      return await api<unknown>("/search/acquire", { method: "POST", body: JSON.stringify({ resourceRef: target.resourceRef }) });
    } finally {
      void queryClient.invalidateQueries({ queryKey: ["attempts", target.resourceRef] });
      void queryClient.invalidateQueries({ queryKey: ["decisions", target.resourceRef] });
    }
  };
  const finishRun = (result: WantedBulkResult) => {
    if (run.current?.abandoned || run.current?.view !== currentView.current || !isCurrentMixedReadScope(queryClient, scope)) return;
    setBulkStatus(result); setProgress(null);
    setSelected(new Set([...result.retryable, ...result.remaining].map(item => item.resourceRef).filter(ref => searchableItems.some(item => item.resourceRef === ref)).slice(0, MAX_BULK_SEARCH)));
    void queryClient.invalidateQueries({ queryKey: ["wanted", state, domain, q, sort, cursor, ...scope], exact: true });
  };
  const bulkSearch = useMutation({
    mutationFn: async (targets: (WantedItem & { resourceRef: string })[]) => {
      const { activeView, canContinue } = startRun();
      return runWantedBulkSearch(targets, sendSearch, canContinue, (value) => { if (activeView()) setProgress(value); });
    },
    onSuccess: finishRun,
  });
  // FS: past the 25 selectable rows, "Search all" walks every page of this list (up to MAX_ALL_SEARCH)
  const allSearch = useMutation({
    mutationFn: async () => {
      const { activeView, canContinue } = startRun();
      const { targets } = await collectWantedTargets(
        (pageCursor) => {
          const params = new URLSearchParams({
            state,
            limit: "50",
            ...(domain ? { domain } : {}),
            ...(q ? { q } : {}),
            ...(sort ? { sort } : {}),
            ...(pageCursor ? { cursor: pageCursor } : {}),
          });
          return api<WantedResult>(`/wanted?${params}`);
        },
        (item) => (item.resourceRef && !wantedRowTransfer(item, grabbedHere) ? { resourceRef: item.resourceRef, title: item.title } : null),
        canContinue
      );
      return runWantedSearchInBatches(
        targets,
        (batch, report) => runWantedBulkSearch(batch, sendSearch, canContinue, (value) => { if (activeView()) setProgress(report(value)); }),
        canContinue
      );
    },
    onSuccess: finishRun,
  });
  const searchAll = async () => {
    if (!(await confirmAction(t("wanted.all.question", { max: MAX_ALL_SEARCH }), { confirmLabel: t("wanted.all.run") }))) return;
    allSearch.mutate();
  };
  const running = bulkSearch.isPending || allSearch.isPending;

  const toggleSelection = (resourceRef: string): void => {
    setBulkStatus(null);
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(resourceRef)) next.delete(resourceRef);
      else if (next.size < MAX_BULK_SEARCH) next.add(resourceRef);
      return next;
    });
  };
  const selectSearchable = (): void => {
    setBulkStatus(null);
    setSelected(new Set(searchableItems.slice(0, MAX_BULK_SEARCH).map((item) => item.resourceRef)));
  };
  const clearSelection = (): void => {
    setSelected(new Set());
    setBulkStatus(null);
  };

  useEffect(() => {
    if (focusAfterLoad.current && !wanted.isPending) {
      heading.current?.focus();
      focusAfterLoad.current = false;
    }
  }, [wanted.isPending, wanted.dataUpdatedAt]);
  const nextPage = () => {
    if (!wanted.data?.nextCursor) return;
    stopUnsent(true);
    setPrevious(
      (pages) =>
        new Map([...pages.entries()].slice(-99).concat([[wanted.data!.nextCursor!, cursor]]))
    );
    setSelected(new Set());
    setBulkStatus(null);
    focusAfterLoad.current = true;
    void navigate({ to: "/wanted", search: { ...filters, cursor: wanted.data.nextCursor } });
  };
  const previousPage = () => {
    stopUnsent(true);
    const prior = cursor ? previous.get(cursor) : undefined;
    setSelected(new Set());
    setBulkStatus(null);
    focusAfterLoad.current = true;
    void navigate({ to: "/wanted", search: { ...filters, cursor: prior } });
  };
  const bulkDisabledReason =
    !canOperate(session.data?.user.role)
      ? t("wanted.disabled.admin")
      : observe.data?.observe
        ? t("wanted.disabled.observe")
        : !observe.isSuccess
          ? t("wanted.disabled.unknown")
          : selectedItems.length === 0
            ? t("wanted.disabled.none")
            : undefined;

  return (
    <div className="mx-auto max-w-[1400px] px-4 pb-12 md:px-6">
      <PageHeader
        title={t("wanted.title")}
        subtitle={t("wanted.subtitle")}
        actions={
          <Button
            variant="secondary"
            onClick={() => void wanted.refetch()}
            disabled={wanted.isFetching}
          >
            {t("wanted.refresh")}
          </Button>
        }
      />
      <div className="my-3 flex flex-wrap items-center justify-between gap-2 border-y border-rule py-2">
        <div role="group" aria-label={t("wanted.status")} className="flex gap-1">
          <Button
            aria-pressed={state === "missing"}
            variant={state === "missing" ? "primary" : "ghost"}
            onClick={() => update({ state: "missing" })}
          >
            {t("wanted.missing")}
          </Button>
          <Button
            aria-pressed={state === "cutoff"}
            variant={state === "cutoff" ? "primary" : "ghost"}
            onClick={() => update({ state: "cutoff", sortBy: undefined })}
          >
            {t("wanted.cutoff")}
          </Button>
        </div>
        <div className="flex w-full min-w-0 basis-full flex-wrap items-center justify-end gap-2 sm:w-auto sm:flex-1 sm:basis-auto">
          <label className="flex items-center gap-1.5 text-meta text-ink-3">
            <span className="hidden uppercase tracking-label lg:inline">{t("wanted.category")}</span>
            <SelectInput
              className="w-auto min-w-36"
              aria-label={t("wanted.category.label")}
              value={domain}
              onChange={(event) => update({ domain: event.target.value || undefined })}
            >
              <option value="">{t("wanted.category.all")}</option>
              {DOMAINS.map(([value, label]) => (
                <option key={value} value={value}>
                  {t(label)}
                </option>
              ))}
            </SelectInput>
          </label>
          {state === "missing" && (
            <label className="flex items-center gap-1.5 text-meta text-ink-3">
              <span className="hidden uppercase tracking-label lg:inline">{t("wanted.sort.label")}</span>
              <SelectInput
                className="w-auto min-w-36"
                aria-label={t("wanted.sort.label")}
                value={sort ?? ""}
                onChange={(event) => update({ sortBy: event.target.value === "missingSince" ? "missingSince" : undefined })}
              >
                <option value="">{t("wanted.sort.domain")}</option>
                <option value="missingSince">{t("wanted.sort.missingSince")}</option>
              </SelectInput>
            </label>
          )}
          <form
            onSubmit={(event) => {
              event.preventDefault();
              update({ q: typed.trim() || undefined });
            }}
            className="flex w-full min-w-0 items-center gap-1.5 sm:w-auto sm:min-w-80"
          >
            <TextInput
              aria-label={t("wanted.filter.label")}
              className="min-w-0 flex-1"
              type="search"
              value={typed}
              maxLength={200}
              onChange={(event) => setTyped(event.target.value)}
              placeholder={t("wanted.filter.placeholder")}
            />
            <Button type="submit" variant="secondary">
              {t("wanted.filter.submit")}
            </Button>
          </form>
        </div>
      </div>
      {sort === "missingSince" && (
        <p className="mb-3 text-meta text-ink-3">{t("wanted.sort.missingSinceHint")}</p>
      )}
      {state === "cutoff" && (
        <p className="mb-3 border-l-2 border-info bg-info/5 px-3 py-2 text-ui text-ink-2">
          {t("wanted.cutoff.note")}
        </p>
      )}
      {state === "cutoff" && <VideoUpgradeBudget />}
      <SearchRoundLine round={wanted.data?.searchRound} />
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <h2 ref={heading} tabIndex={-1} className="text-title font-medium outline-none">
          {state === "missing" ? t("wanted.heading.missing") : t("wanted.cutoff")}
        </h2>
        {!wanted.isPending && wanted.data ? (
          <p role="status" className="text-meta text-ink-3">
            {t("wanted.summary", { count: items.length, scanned: wanted.data.scanned })}
            {hasNextPage ? t("wanted.summary.more") : t("wanted.summary.end")}
          </p>
        ) : null}
      </div>
      {items.length > 0 && (
        <div className="mb-2 flex flex-wrap items-center gap-1.5 border-y border-rule bg-shell/40 py-1.5">
          <Button variant="ghost" onClick={selectSearchable} disabled={searchableItems.length === 0 || running}>
            {t("wanted.selectSearchable")}
          </Button>
          <Button variant="ghost" onClick={clearSelection} disabled={selected.size === 0 || running}>
            {t("wanted.clear")}
          </Button>
          <span className="text-meta text-ink-3" role="status">
            {t("wanted.selected", { count: selected.size, max: MAX_BULK_SEARCH })}
            {searchableItems.length > MAX_BULK_SEARCH
              ? t("wanted.selected.cap", { max: MAX_BULK_SEARCH })
              : ""}
          </span>
          <Tooltip content={bulkDisabledReason}><Button
            variant="primary"
            disabled={!canMutate || selectedItems.length === 0 || running || individualSearches > 0}
            onClick={() => bulkSearch.mutate(selectedItems)}
          >
            {bulkSearch.isPending
              ? t("wanted.bulk.searching", { count: selectedItems.length })
              : selectedItems.length
                ? t("wanted.bulk.runCount", { count: selectedItems.length })
                : t("wanted.bulk.run")}
          </Button></Tooltip>
          {(hasNextPage || searchableItems.length > MAX_BULK_SEARCH) && (
            <Tooltip content={bulkDisabledReason}><Button
              variant="secondary"
              disabled={!canMutate || running || individualSearches > 0}
              onClick={() => void searchAll()}
            >
              {allSearch.isPending ? t("wanted.all.searching") : t("wanted.all.run")}
            </Button></Tooltip>
          )}
          <span className="text-meta text-ink-3">
            {t("wanted.bulk.hint")}
          </span>
        </div>
      )}
      {running && (
        <div className="mb-3 flex flex-wrap items-center gap-2">
          {/* MA085: the count updates silently; only the start and the stop request are announced. */}
          <p role="status" className="sr-only">{stopping ? t("mav.bulk.stopRequested") : t("mav.bulk.started")}</p>
          <p className="text-sm text-ink-2">{stopping ? t("wanted.bulk.stopping") : t("wanted.bulk.progress", { completed: progress?.completed ?? 0, total: progress?.requested ?? selectedItems.length })}</p>
          <Button variant="secondary" disabled={stopping} onClick={() => { stopUnsent(); setStopping(true); }}>{t("wanted.bulk.stop")}</Button>
          <p className="w-full text-xs text-ink-3">{t("wanted.bulk.stopHint")}</p>
        </div>
      )}
      {wanted.isError && wanted.data && <QueryErrorState error={wanted.error} onRetry={() => void wanted.refetch()} />}
      {bulkStatus && (
        <div
          role="status"
          className={`mb-3 border-l-2 px-3 py-2 text-meta ${bulkStatus.failed ? "border-warning bg-warning/5 text-ink-2" : "border-success bg-success/5 text-ink-2"}`}
        >
          {t("wanted.bulk.result", {
            grabbed: bulkStatus.grabbed,
            noMatch: bulkStatus.noMatch,
            failed: bulkStatus.failed,
            deferred: bulkStatus.deferred,
            remaining: bulkStatus.remaining.length,
          })}
          {bulkStatus.outcomes.length > 0 && (
            <details className="mt-1">
              <summary className="cursor-pointer">{t("wanted.bulk.failedRetry")}</summary>
              <ul className="mt-1 list-disc space-y-1 pl-5 text-ink-3">
                {bulkStatus.outcomes.map(({ resourceRef, title, outcome }) => (
                  <li key={resourceRef}>
                    {title}: {outcome.status === "failed" ? outcome.message : t(`wanted.bulk.outcome.${outcome.status}`)}
                    {(outcome.status === "grabbed" || ("grabbed" in outcome && outcome.grabbed)) && outcome.status !== "grabbed" ? ` · ${t("wanted.bulk.outcome.grabbed")}` : ""}
                    {"pendingUntil" in outcome && outcome.pendingUntil ? ` · ${t("wanted.bulk.until", { date: formatDateTime(outcome.pendingUntil) })}` : ""}
                  </li>
                ))}
              </ul>
            </details>
          )}
        </div>
      )}
      {wanted.isPending ? (
        <p role="status">{t("wanted.checking")}</p>
      ) : wanted.isError && !wanted.data ? (
        <QueryErrorState error={wanted.error} onRetry={() => void wanted.refetch()} />
      ) : (
        <>
          {!items.length ? (
            <div className="border-y border-rule p-8 text-center text-ink-2">
              {/* VI084: an unfiltered, fully scanned empty list is good news, shown as such */}
              {!hasNextPage && !q && !domain && (
                <div className="mb-2 grid justify-items-center gap-1">
                  <UiIcon name="task_alt" className="text-heading text-success" />
                  <p className="text-title font-medium text-ink">
                    {state === "missing" ? t("wanted.allIn") : t("wanted.allAtCutoff")}
                  </p>
                  {/* FS125: when this was last checked, so "nothing missing" is a fact with a time */}
                  {wanted.dataUpdatedAt > 0 && (
                    <p className="text-meta text-ink-3">
                      {t("wanted.lastChecked", { time: formatClockTime(wanted.dataUpdatedAt) })}
                    </p>
                  )}
                </div>
              )}
              {hasNextPage
                ? t("wanted.empty.batch")
                : state === "cutoff" && ["music", "audiobook"].includes(domain ?? "")
                  ? t("wanted.empty.audioCutoff")
                : state === "cutoff" && domain && !["movie", "series", "music", "audiobook"].includes(domain)
                  ? t("wanted.empty.cutoffUnsupported")
                  : t("wanted.empty.none")}
            </div>
          ) : (
            <>
              <div className="hidden overflow-x-auto border-t border-rule md:block xl:overflow-visible">
                <table className="w-full min-w-[920px] border-collapse text-ui">
                  <thead>
                    <tr className="border-b border-rule text-left text-label uppercase tracking-label text-ink-3">
                      <th className="w-10 py-2 pr-2 font-medium">
                        <span className="sr-only">{t("wanted.col.select")}</span>
                      </th>
                      <th className="w-28 py-2 pr-3 font-medium">{t("wanted.col.media")}</th>
                      <th className="py-2 pr-3 font-medium">{t("wanted.col.title")}</th>
                      <th className="py-2 pr-3 font-medium">{t("wanted.col.reason")}</th>
                      <th className="w-72 py-2 text-right font-medium">{t("wanted.col.search")}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {items.map((item) => {
                      const key = selectionKey(item);
                      const checked = key ? selected.has(key) : false;
                      const transfer = wantedRowTransfer(item, grabbedHere);
                      const selectionDisabled = !key || Boolean(transfer) || (!checked && selected.size >= MAX_BULK_SEARCH) || running;
                      return (
                        <tr
                          key={`${item.domain}:${item.id}`}
                          data-wanted-ref={item.resourceRef ?? undefined}
                          className={`border-b border-rule align-middle hover:bg-interactive/30 ${checked ? "bg-accent-muted/20" : ""}`}
                        >
                          <td className="py-2 pr-2">
                            <input
                              type="checkbox"
                              checked={checked}
                              disabled={selectionDisabled}
                              aria-label={t("wanted.selectItem", { title: item.title })}
                              title={!key ? t("wanted.noTarget.title") : undefined}
                              onChange={() => key && toggleSelection(key)}
                              className="h-4 w-4 accent-[var(--color-accent)]"
                            />
                          </td>
                          <td className="py-2 pr-3 text-label uppercase tracking-label text-ink-3">
                            {domainLabel(item.domain)}
                          </td>
                          <td className="py-2 pr-3">
                            {/* AU-F02: poster and year make a row recognisable (remakes share titles) */}
                            <span className="flex min-w-0 items-center gap-2.5">
                              <PosterThumb posterUrl={item.posterUrl} resourceRef={item.resourceRef} />
                              <a
                                href={item.href}
                                className="font-medium text-ink underline-offset-2 outline-none hover:text-accent hover:underline focus-visible:ring-2 focus-visible:ring-accent"
                              >
                                {item.title}
                              </a>
                              {item.year ? <span className="shrink-0 text-meta text-ink-3">{item.year}</span> : null}
                            </span>
                            <WantedTraktSourceChip sources={item.sources} admin={sourceAdmin} />
                          </td>
                          <td className="py-2 pr-3 text-meta text-ink-2">
                            {transfer ? (
                              <span className="whitespace-nowrap"><StateChip tone="downloading">{transferLabel(transfer)}</StateChip></span>
                            ) : (
                              <WantedReasons item={item} />
                            )}
                            {lastSearchLabel(item) && (
                              <ExactTime at={item.lastSearch?.at} className="block text-ink-3">{lastSearchLabel(item)}</ExactTime>
                            )}
                            <MissingSince item={item} />
                            <WantedGameRelease item={item} />
                            {item.domain === "movie" && <MovieSearchWindowStatus window={item.searchWindow} />}
                            {["movie", "series"].includes(item.domain) && <VideoUpgradeBudgetHold value={item.upgradeBudgetHold} />}
                            <WantedAge item={item} />
                          </td>
                          <td className="py-1.5">
                            {item.resourceRef ? (
                              <fieldset disabled={running} className="flex min-w-0 items-center justify-end gap-1">
                                {/* AU-F01: two searches side by side; the rest waits behind one menu */}
                                <legend className="sr-only">{t("wanted.col.search")}: {item.title}</legend>
                                <MediaSearchActions compact resourceRef={item.resourceRef} label={item.title} onOutcome={rowOutcome(item)} />
                                <ActionMenu accessibleLabel={t("wanted.moreFor", { title: item.title })}>
                                  {item.searchTitlesTarget && <VideoSearchTitlesAction target={item.searchTitlesTarget} />}
                                  <WantedUnfollow item={item} />
                                </ActionMenu>
                              </fieldset>
                            ) : (
                              <span className="text-meta text-ink-3">{t("wanted.noTarget")}</span>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
              <ul className="divide-y divide-rule border-y border-rule md:hidden">
                {items.map((item) => {
                  const key = selectionKey(item);
                  const checked = key ? selected.has(key) : false;
                  const transfer = wantedRowTransfer(item, grabbedHere);
                      const selectionDisabled = !key || Boolean(transfer) || (!checked && selected.size >= MAX_BULK_SEARCH) || running;
                  return (
                    <li key={`${item.domain}:${item.id}`} data-wanted-ref={item.resourceRef ?? undefined} className={`py-3 ${checked ? "bg-accent-muted/20" : ""}`}>
                      <div className="flex items-start gap-2">
                        <input
                          type="checkbox"
                          checked={checked}
                          disabled={selectionDisabled}
                          aria-label={t("wanted.selectItem", { title: item.title })}
                          onChange={() => key && toggleSelection(key)}
                          className="mt-1 h-4 w-4 shrink-0 accent-[var(--color-accent)]"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex items-start gap-2.5">
                            {/* MA121: a small poster makes the card recognisable at a glance */}
                            <PosterThumb posterUrl={item.posterUrl} resourceRef={item.resourceRef} />
                            <div className="min-w-0 flex-1">
                              <p className="text-label uppercase tracking-label text-ink-3">
                                {domainLabel(item.domain)}
                              </p>
                              <a
                                href={item.href}
                                className="mt-0.5 block break-words text-sm font-medium text-ink outline-none hover:text-accent focus-visible:ring-2 focus-visible:ring-accent"
                              >
                                {item.title}
                              </a>
                              {item.year ? <span className="text-meta text-ink-3">{item.year}</span> : null}
                              <WantedTraktSourceChip sources={item.sources} admin={sourceAdmin} />
                              {transfer ? (
                                <p className="mt-1">
                                  <StateChip tone="downloading">{transferLabel(transfer)}</StateChip>
                                </p>
                              ) : (
                                <p className="mt-1 text-meta text-ink-3"><WantedReasons item={item} /></p>
                              )}
                              {lastSearchLabel(item) && <p className="text-xs text-ink-3">{lastSearchLabel(item)}</p>}
                              <MissingSince item={item} />
                              <WantedGameRelease item={item} />
                          {item.domain === "movie" && <MovieSearchWindowStatus window={item.searchWindow} />}
                          {["movie", "series"].includes(item.domain) && <VideoUpgradeBudgetHold value={item.upgradeBudgetHold} />}
                            <WantedAge item={item} />
                              {!transfer && item.resourceRef && nextRoundAt && (
                                <p className="text-meta text-ink-3">{t("wanted.card.nextRound", { time: formatClockTime(nextRoundAt) })}</p>
                              )}
                            </div>
                          </div>
                          {item.resourceRef && (
                            <fieldset disabled={running} className="mt-2 min-w-0">
                              <legend className="sr-only">{t("wanted.col.search")}: {item.title}</legend>
                              <MediaSearchActions compact resourceRef={item.resourceRef} label={item.title} onOutcome={rowOutcome(item)} />
                              {item.searchTitlesTarget && <VideoSearchTitlesAction target={item.searchTitlesTarget} />}
                                <WantedUnfollow item={item} />
                            </fieldset>
                          )}
                        </div>
                      </div>
                    </li>
                  );
                })}
              </ul>
            </>
          )}
          {limitations.length > 0 && (
            <details className="mt-4 border-y border-rule py-2 text-xs text-ink-3">
              <summary className="cursor-pointer font-medium">
                {t("wanted.coverage")}
              </summary>
              <ul className="mt-2 list-disc space-y-2 pl-5">
                {limitations.map((message) => (
                  <li key={message}>{message}</li>
                ))}
              </ul>
            </details>
          )}
        </>
      )}
      <nav aria-label={t("wanted.pagination")} className="mt-3 flex flex-wrap gap-2">
        <Button variant="secondary" disabled={!cursor || wanted.isFetching} onClick={previousPage}>
          {cursor && previous.has(cursor) ? t("wanted.page.previous") : t("wanted.page.first")}
        </Button>
        <Button variant="secondary" disabled={!hasNextPage || wanted.isFetching} onClick={nextPage}>
          {t("wanted.page.next")}
        </Button>
      </nav>
    </div>
  );
}
