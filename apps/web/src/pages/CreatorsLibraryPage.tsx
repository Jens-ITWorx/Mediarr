import { CreatorAddPreview } from "../components/CreatorAddPreview.js";
import { CreatorRecentTimeline } from "../components/CreatorRecentTimeline.js";
import { autoFocusWithFinePointer } from "../lib/pointer.js";
import type { CreatorRow as SharedCreatorRow, CreatorMediaRow } from "@mediarr/contracts/list-responses";
import {
  CREATOR_KIND_FILTERS,
  creatorKindCounts,
  matchesCreatorKind,
  type CreatorKindFilter,
} from "../lib/creator-kind-filter.js";
import { useMemo, useState, type FormEvent } from "react";
import { Link, useParams, useRouter } from "@tanstack/react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession } from "../auth.js";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { ActiveFilterChips, activeFilter } from "../components/ActiveFilterChips.js";
import { LibraryFilterBar, MediaLibraryStack } from "../components/MediaLibraryStack.js";
import { LibraryTable } from "../components/LibraryTable.js";
import { WorkspaceDialog } from "../components/WorkspaceDialog.js";
import { compareSizes, sortBySize } from "../lib/size-sort.js";
import { SizeSort, useSizeSort } from "../components/SizeSort.js";
import { formatBytes, formatNumber } from "../lib/format.js";
import { LIST_STALE_TIME_MS } from "../lib/library-list.js";
import {
  Breadcrumb,
  Button,
  DetailHero,
  EmptyState,
  PosterCard,
  PosterGrid,
  QueryErrorState,
  SelectInput,
  StateChip,
  TextInput,
} from "../components/ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { UploadRhythmChart } from "../components/UploadRhythmChart.js";

type CreatorRow = SharedCreatorRow & { sizeBytes: number | null };

interface CreatorSource {
  id: string;
  label: string;
  locator: string;
  paused: boolean;
  lastCheckAt: string | null;
  nextCheckAt: string;
  lastError: string | null;
  policy: { futureMode: string; initialHistory: { kind: string } };
}

type CreatorFilter = "all" | "monitored" | "unmonitored";
type CreatorSort = "name" | "provider" | "size-asc" | "size-desc";

const currentSize = (size: number | null | undefined) =>
  typeof size === "number" && Number.isSafeInteger(size) && size >= 0 ? size : null;
const diskSizeLabel = (size: number | null | undefined) =>
  currentSize(size) === null ? t("seriesPage.unknown") : formatBytes(size!);
type FutureMode = "discover" | "review" | "auto" | "auto-filtered" | "paused";
type HistoryMode = "future-only" | "review" | "newest" | "since" | "all";

function creatorState(creator: CreatorRow) {
  return creator.monitored === 1 ? (
    <StateChip tone="wanted">{t("creatorsLibraryPage.monitored")}</StateChip>
  ) : (
    <StateChip tone="neutral">{t("creatorsLibraryPage.off")}</StateChip>
  );
}
function mediaState(media: CreatorMediaRow) {
  if (media.file_asset_id) return <StateChip tone="success">{t("creatorsLibraryPage.onDisk")}</StateChip>;
  if (media.wanted === 1) return <StateChip tone="wanted">{t("creatorsLibraryPage.wanted")}</StateChip>;
  if (media.live_status === "is_live") return <StateChip tone="danger">{t("creatorsLibraryPage.live")}</StateChip>;
  if (media.live_status === "is_upcoming") return <StateChip tone="info">{t("creatorsLibraryPage.upcoming")}</StateChip>;
  return <StateChip tone="neutral">{t("creatorsLibraryPage.discovered")}</StateChip>;
}
function duration(seconds: number | null): string {
  if (seconds == null) return "—";
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = Math.floor(seconds % 60);
  return hours ? `${hours}h ${minutes}m` : minutes ? `${minutes}m ${rest}s` : `${rest}s`;
}

export function CreatorsLibraryPage() {
  // In-app navigation keeps the loaded app and its cached data; a full reload would not.
  const router = useRouter();
  const qc = useQueryClient();
  const creators = useQuery({
    queryKey: ["creators"],
    queryFn: ({ signal }) => api<{ creators: CreatorRow[] }>("/creators", { signal }),
    staleTime: LIST_STALE_TIME_MS,
    refetchInterval: 15_000,
  });
  const sources = useQuery({
    queryKey: ["creator-sources"],
    queryFn: () => api<{ sources: CreatorSource[] }>("/creators/sources"),
    refetchInterval: 15_000,
  });
  const extractor = useQuery({
    queryKey: ["creator-extractor"],
    queryFn: () =>
      api<{ reachable: boolean; version: string | null; detail?: string }>("/creators/extractor"),
    staleTime: 60_000,
  });
  const [tab, setTab] = useState<"creators" | "recent">("creators");
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<CreatorFilter>("all");
  const [sort, setSort] = useState<CreatorSort>(() => {
    try {
      const saved = localStorage.getItem("mediarr.creators.library-sort");
      return saved === "provider" || saved === "size-asc" || saved === "size-desc" ? saved : "name";
    } catch { return "name"; }
  });
  const [subscribeOpen, setSubscribeOpen] = useState(false);
  const [singleOpen, setSingleOpen] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const visible = useMemo(() => {
    const needle = query.trim().toLocaleLowerCase();
    return [...(creators.data?.creators ?? [])]
      .filter((creator) => {
        if (
          needle &&
          !`${creator.name} ${creator.handle ?? ""} ${creator.provider}`
            .toLocaleLowerCase()
            .includes(needle)
        )
          return false;
        if (filter === "monitored" && creator.monitored !== 1) return false;
        if (filter === "unmonitored" && creator.monitored === 1) return false;
        return true;
      })
      .sort((a, b) =>
        sort === "size-asc" || sort === "size-desc"
          ? compareSizes(currentSize(a.sizeBytes), currentSize(b.sizeBytes), sort === "size-asc" ? "asc" : "desc") || a.identity_id.localeCompare(b.identity_id)
          :
        sort === "provider"
          ? a.provider.localeCompare(b.provider) || a.name.localeCompare(b.name)
          : a.name.localeCompare(b.name, undefined, { sensitivity: "base", numeric: true })
      );
  }, [creators.data, filter, query, sort]);

  return (
    <>
      <div role="group" aria-label={t("creatorsLibraryPage.creatorsWebMedia")} className="mx-auto flex max-w-[1600px] flex-wrap gap-2 px-3 pt-4 md:px-4">
        <Button variant={tab === "creators" ? "primary" : "ghost"} aria-pressed={tab === "creators"} onClick={() => setTab("creators")}>{t("creatorRecent.creators")}</Button>
        <Button variant={tab === "recent" ? "primary" : "ghost"} aria-pressed={tab === "recent"} onClick={() => setTab("recent")}>{t("creatorRecent.title")}</Button>
      </div>
      {tab === "recent" ? <CreatorRecentTimeline /> : <MediaLibraryStack
        title={t("creatorsLibraryPage.creatorsWebMedia")}
        subtitle={t("creatorsLibraryPage.channelsCreatorsAndAcquiredWeb")}
        storageKey="mediarr.creators.density"
        query={creators}
        count={creators.data?.creators.length}
        isEmpty={(data) => data.creators.length === 0}
        emptyText={t("creatorsLibraryPage.noCreatorsDiscoveredYetSubscribe")}
        emptyState={
          <EmptyState
            title={t("creatorsLibraryPage.emptyTitle")}
            description={t("creatorsLibraryPage.emptyExplain")}
            action={<Button variant="primary" onClick={() => setSubscribeOpen(true)}>{t("creatorsLibraryPage.emptyAction")}</Button>}
          />
        }
        actions={
          <div className="flex flex-wrap items-center gap-1.5">
            <Button variant="primary" onClick={() => setSubscribeOpen(true)}>{t("creatorsLibraryPage.subscribe")}</Button>
            <Button variant="secondary" onClick={() => setSingleOpen(true)}>{t("creatorsLibraryPage.acquireUrl")}</Button>
            <Link
              to="/creator-subscriptions"
              className="flex min-h-11 items-center rounded-control border border-rule px-3 py-2 text-meta text-ink-2 hover:bg-interactive hover:text-ink md:min-h-8 md:py-1.5"
            >{t("creatorsLibraryPage.manageSubscriptions")}</Link>
          </div>
        }
        toolbar={
          <div className="grid gap-2">
            <LibraryFilterBar>
              <TextInput
                type="search"
                aria-label={t("creatorsLibraryPage.searchCreators")}
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("creatorsLibraryPage.creatorHandleOrProvider")}
                className="min-w-[min(100%,18rem)] flex-1 sm:max-w-sm"
              />
              <SelectInput
                aria-label={t("creatorsLibraryPage.creatorState")}
                className="w-auto min-w-40"
                value={filter}
                onChange={(event) => setFilter(event.target.value as CreatorFilter)}
              >
                <option value="all">{t("creatorsLibraryPage.allStates")}</option>
                <option value="monitored">{t("creatorsLibraryPage.monitored2")}</option>
                <option value="unmonitored">{t("creatorsLibraryPage.unmonitored")}</option>
              </SelectInput>
              <SelectInput
                aria-label={t("creatorsLibraryPage.creatorSort")}
                className="w-auto min-w-40"
                value={sort}
                onChange={(event) => {
                  const next = event.target.value as CreatorSort;
                  setSort(next);
                  try { localStorage.setItem("mediarr.creators.library-sort", next); } catch { /* Retain this visit's choice. */ }
                }}
              >
                <option value="name">{t("creatorsLibraryPage.nameAZ")}</option>
                <option value="provider">{t("creatorsLibraryPage.provider")}</option>
                <option value="size-desc">{t("creatorsLibraryPage.sizeLargestFirst")}</option>
                <option value="size-asc">{t("creatorsLibraryPage.sizeSmallestFirst")}</option>
              </SelectInput>
              <StateChip tone={extractor.data?.reachable ? "success" : "warning"}>
                {extractor.isPending
                  ? t("creatorsLibraryPage.checkingExtractor")
                  : extractor.data?.reachable
                    ? `yt-dlp ${extractor.data.version ?? "ready"}`
                    : t("creatorsLibraryPage.extractorUnavailable")}
              </StateChip>
              <span className="ml-auto text-meta text-ink-3">
                {t("creatorsLibraryPage.ofSubscriptions", { length: visible.length, length2: creators.data?.creators.length ?? 0, length3: sources.data?.sources.length ?? 0 })}</span>
            </LibraryFilterBar>
            <ActiveFilterChips
              filters={[
                activeFilter("search", query.trim() !== "", t("library.filters.search", { value: query.trim() }), () => setQuery("")),
                activeFilter(
                  "state",
                  filter !== "all",
                  t(filter === "monitored" ? "creatorsLibraryPage.monitored2" : "creatorsLibraryPage.unmonitored"),
                  () => setFilter("all"),
                ),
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
            {extractor.data?.reachable === false && extractor.data.detail && (
              <p className="border-l-2 border-warning bg-warning/5 px-3 py-2 text-meta text-ink-2">{t("creatorsLibraryPage.extractorUnavailable2", { detail: extractor.data.detail })}
              </p>
            )}
          </div>
        }
        renderTable={() => (
          <div className="border-t border-rule">
            <LibraryTable minWidth={820}>
              <thead>
                <tr className="border-b border-rule text-left text-label uppercase tracking-label text-ink-3">
                  <th className="py-2 pr-3 font-medium">{t("creatorsLibraryPage.creator")}</th>
                  <th className="w-44 py-2 pr-3 font-medium">{t("creatorsLibraryPage.handle")}</th>
                  <th className="w-32 py-2 pr-3 font-medium">{t("creatorsLibraryPage.provider")}</th>
                  <th className="w-28 py-2 pr-3 text-right font-medium">{t("creatorsLibraryPage.sizeOnDisk")}</th>
                  <th className="w-28 py-2 text-right font-medium">{t("creatorsLibraryPage.state")}</th>
                </tr>
              </thead>
              <tbody>
                {visible.map((creator) => (
                  <tr
                    key={creator.identity_id}
                    className="border-b border-rule align-middle hover:bg-interactive/30"
                  >
                    <td className="py-2 pr-3">
                      <Link
                        to="/creators/$id"
                        params={{ id: creator.identity_id }}
                        className="font-medium text-ink outline-none hover:text-accent focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        {creator.name}
                      </Link>
                    </td>
                    <td className="py-2 pr-3 text-ink-2">{creator.handle ?? "—"}</td>
                    <td className="py-2 pr-3 text-ink-2">{creator.provider}</td>
                    <td className="py-2 pr-3 text-right text-meta text-ink-2">{diskSizeLabel(creator.sizeBytes)}</td>
                    <td className="py-2 text-right">{creatorState(creator)}</td>
                  </tr>
                ))}
              </tbody>
            </LibraryTable>
          </div>
        )}
        renderGrid={(_data, dense) => (
          <PosterGrid dense={dense} minCardWidth={190}>
            {visible.map((creator) => (
              <Link
                key={creator.identity_id}
                to="/creators/$id"
                params={{ id: creator.identity_id }}
                className="rounded-panel outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <PosterCard
                  title={creator.name}
                  subtitle={[t("residual.total_size_value0_8ed7ce", { value0: diskSizeLabel(creator.sizeBytes) }), creator.handle, creator.provider].filter(Boolean).join(" · ")}
                  posterUrl={null}
                  state={creatorState(creator)}
                />
              </Link>
            ))}
          </PosterGrid>
        )}
      />}
      <SubscribeCreatorDialog
        open={subscribeOpen}
        onClose={() => setSubscribeOpen(false)}
        onDone={() => {
          setSubscribeOpen(false);
          setNotice(t("residual.subscription_created_discovery_will_begin_on_the_sha_26e46e"));
          void qc.invalidateQueries({ queryKey: ["creator-sources"] });
          void qc.invalidateQueries({ queryKey: ["creators"] });
        }}
      />
      <AcquireCreatorMediaDialog
        open={singleOpen}
        onClose={() => setSingleOpen(false)}
        onDone={(mediaId) => {
          setSingleOpen(false);
          setNotice(t("residual.media_accepted_and_acquisition_queued_opening_its_de_ae4927"));
          void qc.invalidateQueries({ queryKey: ["creators"] });
          router.history.push(`/creator-media/${mediaId}`);
        }}
      />
    </>
  );
}

function useCreatorGate(open: boolean) {
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  const observe = useObserveMode({ enabled: open && isAdmin });
  return {
    disabled: !isAdmin || !observe.isSuccess || observe.data.observe,
    reason: !isAdmin
      ? t("settingsPage.administratorAccessIsRequired")
      : observe.data?.observe
        ? t("residual.shadow_observe_is_active_acquisition_subscription_ef_99b772")
        : t("gameDetailPage.runtimeStateMustBeKnown"),
  };
}

function SubscribeCreatorDialog({
  open,
  onClose,
  onDone,
}: {
  open: boolean;
  onClose: () => void;
  onDone: () => void;
}) {
  const gate = useCreatorGate(open);
  const [futureMode, setFutureMode] = useState<FutureMode>("review");
  const [historyMode, setHistoryMode] = useState<HistoryMode>("future-only");
  const [historyCount, setHistoryCount] = useState("10");
  const [historySince, setHistorySince] = useState("");
  const [representation, setRepresentation] = useState("archive");
  const [sourceUrl, setSourceUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const subscribe = useMutation({
    mutationFn: (body: Record<string, unknown>) =>
      api("/creators/subscribe", { method: "POST", body: JSON.stringify(body) }),
    onSuccess: () => {
      setError(null);
      onDone();
    },
    onError: (cause: Error) => setError(cause.message),
  });
  return (
    <WorkspaceDialog
      open={open}
      onClose={onClose}
      title={t("creatorsLibraryPage.subscribeToCreatorOrPlaylist")}
      description={t("creatorsLibraryPage.defineFutureHistoryBehaviorNow")}
      width="2xl"
    >
      <form
        className="grid gap-3"
        onSubmit={(event: FormEvent<HTMLFormElement>) => {
          event.preventDefault();
          if (gate.disabled) return;
          const url = String(new FormData(event.currentTarget).get("url") ?? "").trim();
          if (!url) return;
          const initialHistory =
            historyMode === "newest"
              ? { kind: "newest", count: Math.max(1, Math.min(10_000, Number(historyCount) || 10)) }
              : historyMode === "since"
                ? { kind: "since", sinceDate: historySince }
                : { kind: historyMode };
          if (historyMode === "since" && !historySince) {
            setError(t("residual.choose_a_start_date_for_historical_discovery_0f8b59"));
            return;
          }
          subscribe.mutate({ url, futureMode, initialHistory, representation });
        }}
      >
        <label className="grid gap-1 text-meta text-ink-2">{t("creatorsLibraryPage.channelHandlePlaylistUrl")}<TextInput
            name="url"
            autoFocus={autoFocusWithFinePointer()}
            placeholder={t("creators.channelPlaceholder")}
            aria-describedby="subscribe-url-hint"
            value={sourceUrl}
            onChange={(event) => setSourceUrl(event.target.value)}
          />
          <span id="subscribe-url-hint" className="text-meta text-ink-3">{t("creatorsLibraryPage.aYoutubeChannelHandleOr")}</span>
        </label>
        <div className="grid gap-3 sm:grid-cols-3">
          <label className="grid gap-1 text-meta text-ink-2">{t("creatorsLibraryPage.futureItems")}<SelectInput
              value={futureMode}
              onChange={(event) => setFutureMode(event.target.value as FutureMode)}
            >
              <option value="discover">{t("creatorsLibraryPage.discoverOnly")}</option>
              <option value="review">{t("creatorsLibraryPage.reviewBeforeAcquire")}</option>
              <option value="auto">{t("creatorsLibraryPage.autoAcquire")}</option>
              <option value="auto-filtered">{t("creatorsLibraryPage.autoFiltered")}</option>
              <option value="paused">{t("creatorsLibraryPage.paused")}</option>
            </SelectInput>
          </label>
          <label className="grid gap-1 text-meta text-ink-2">{t("creatorsLibraryPage.existingHistory")}<SelectInput
              value={historyMode}
              onChange={(event) => setHistoryMode(event.target.value as HistoryMode)}
            >
              <option value="future-only">{t("creatorsLibraryPage.futureOnly")}</option>
              <option value="review">{t("creatorsLibraryPage.reviewHistory")}</option>
              <option value="newest">{t("creatorsLibraryPage.newestN")}</option>
              <option value="since">{t("creatorsLibraryPage.sinceDate")}</option>
              <option value="all">{t("creatorsLibraryPage.fullHistory")}</option>
            </SelectInput>
          </label>
          <label className="grid gap-1 text-meta text-ink-2">{t("creatorsLibraryPage.representation")}<SelectInput value={representation} onChange={(event) => setRepresentation(event.target.value)}>
              <option value="archive">{t("creatorsLibraryPage.archive")}</option>
              <option value="compat">{t("creatorsLibraryPage.compatibility")}</option>
              <option value="audio">{t("creatorsLibraryPage.audioOnly")}</option>
            </SelectInput>
          </label>
        </div>
        {historyMode === "newest" && (
          <label className="grid gap-1 text-meta text-ink-2 sm:max-w-48">{t("creatorsLibraryPage.newestItems")}<TextInput
              type="number"
              min={1}
              max={10000}
              value={historyCount}
              onChange={(event) => setHistoryCount(event.target.value)}
            />
          </label>
        )}
        {historyMode === "since" && (
          <label className="grid gap-1 text-meta text-ink-2 sm:max-w-56">{t("creatorsLibraryPage.discoverSince")}<TextInput
              type="date"
              value={historySince}
              onChange={(event) => setHistorySince(event.target.value)}
            />
          </label>
        )}
        {/* OM118: latest videos and a measured space estimate before subscribing */}
        <CreatorAddPreview url={sourceUrl} />
        <p className="text-meta text-ink-3">{t("creatorsLibraryPage.advancedTitleTypeDurationFilters")}</p>
        {gate.disabled && <p className="text-meta text-warning">{gate.reason}</p>}
        {error && <p role="alert" className="text-meta text-danger">{error}</p>}
        <div className="flex justify-end gap-2 border-t border-rule pt-3">
          <Button variant="ghost" onClick={onClose}>{t("creatorsLibraryPage.cancel")}</Button>
          <Button type="submit" variant="primary" disabled={gate.disabled || subscribe.isPending}>
            {subscribe.isPending ? t("creatorsLibraryPage.subscribing") : t("creatorsLibraryPage.createSubscription")}
          </Button>
        </div>
      </form>
    </WorkspaceDialog>
  );
}

function AcquireCreatorMediaDialog({
  open,
  onClose,
  onDone,
}: {
  open: boolean;
  onClose: () => void;
  onDone: (mediaId: string) => void;
}) {
  const gate = useCreatorGate(open);
  const [representation, setRepresentation] = useState("archive");
  const [error, setError] = useState<string | null>(null);
  const acquire = useMutation({
    mutationFn: (url: string) =>
      api<{ mediaId: string }>("/creator-media", {
        method: "POST",
        body: JSON.stringify({ url, representation }),
      }),
    onSuccess: (result) => {
      setError(null);
      onDone(result.mediaId);
    },
    onError: (cause: Error) => setError(cause.message),
  });
  return (
    <WorkspaceDialog
      open={open}
      onClose={onClose}
      title={t("creatorsLibraryPage.acquireOneMediaUrl")}
      description={t("creatorsLibraryPage.runOneUrlThroughThe")}
      width="xl"
    >
      <form
        className="grid gap-3"
        onSubmit={(event: FormEvent<HTMLFormElement>) => {
          event.preventDefault();
          if (gate.disabled) return;
          const url = String(new FormData(event.currentTarget).get("url") ?? "").trim();
          if (url) acquire.mutate(url);
        }}
      >
        <label className="grid gap-1 text-meta text-ink-2">{t("creatorsLibraryPage.mediaUrl")}<TextInput
            name="url"
            type="url"
            autoFocus
            placeholder="https://www.youtube.com/watch?v=…"
            aria-describedby="acquire-url-hint"
          />
          <span id="acquire-url-hint" className="text-meta text-ink-3">{t("creatorsLibraryPage.aYoutubeVimeoTwitchDailymotion")}</span>
        </label>
        <label className="grid gap-1 text-meta text-ink-2">{t("creatorsLibraryPage.representation")}<SelectInput value={representation} onChange={(event) => setRepresentation(event.target.value)}>
            <option value="archive">{t("creatorsLibraryPage.archive")}</option>
            <option value="compat">{t("creatorsLibraryPage.compatibility")}</option>
            <option value="audio">{t("creatorsLibraryPage.audioOnly")}</option>
          </SelectInput>
        </label>
        {gate.disabled && <p className="text-meta text-warning">{gate.reason}</p>}
        {error && <p role="alert" className="text-meta text-danger">{error}</p>}
        <div className="flex justify-end gap-2 border-t border-rule pt-3">
          <Button variant="ghost" onClick={onClose}>{t("creatorsLibraryPage.cancel")}</Button>
          <Button type="submit" variant="primary" disabled={gate.disabled || acquire.isPending}>
            {acquire.isPending ? t("creatorsLibraryPage.inspecting") : t("creatorsLibraryPage.acquireMedia")}
          </Button>
        </div>
      </form>
    </WorkspaceDialog>
  );
}

export function CreatorDetailConformPage() {
  const { id } = useParams({ from: "/creators/$id" });
  const [sizeSort, setSizeSort] = useSizeSort("mediarr.creators.media.size-sort");
  const [kind, setKind] = useState<CreatorKindFilter>("all");
  const detail = useQuery({
    queryKey: ["creator", id],
    queryFn: () => api<{ creator: CreatorRow; media: CreatorMediaRow[] }>(`/creators/${id}`),
  });
  if (detail.isPending)
    return <div className="mx-auto px-4 py-10 text-ink-3 md:px-5">{t("creatorsLibraryPage.loadingCreator")}</div>;
  if (detail.isError)
    return (
      <div className="mx-auto px-4 py-8 md:px-5">
        <QueryErrorState error={detail.error} onRetry={() => void detail.refetch()} />
      </div>
    );
  const creator = detail.data.creator;
  const kindCounts = creatorKindCounts(detail.data.media);
  const mediaRows = sortBySize(
    detail.data.media.filter((row) => matchesCreatorKind(row, kind)),
    sizeSort,
    (row) => currentSize(row.sizeBytes),
    (row) => row.identity_id
  );
  return (
    <div className="px-4 pb-16 md:px-5">
      <Breadcrumb
        items={[{ label: t("creatorsLibraryPage.creatorsWebMedia"), href: "/creators" }, { label: creator.name }]}
      />
      <DetailHero
        gutter="standard"
        title={creator.name}
        overview={creator.description}
        meta={
          <span className="flex flex-col gap-1.5">
            <span className="text-xs text-ink-3">
              {[creator.handle, creator.provider, t("residual.value0_media_items_372b32", { value0: detail.data.media.length }), t("residual.total_size_value0_8ed7ce", { value0: diskSizeLabel(creator.sizeBytes) })]
                .filter(Boolean)
                .join(" · ")}
            </span>
            {/* OM122: uploads per week over the last three months */}
            <UploadRhythmChart publishedAt={detail.data.media.map((media) => media.published_at)} />
          </span>
        }
        state={creatorState(creator)}
        actions={
          <Link
            to="/creator-subscriptions"
            className="flex min-h-11 items-center rounded-control border border-rule px-3 py-2 text-meta text-ink-2 hover:bg-interactive hover:text-ink md:min-h-8 md:py-1.5"
          >{t("creatorsLibraryPage.sourcePolicy")}</Link>
        }
      />
      <section className="mt-5">
        <div className="mb-2 flex flex-wrap items-center justify-between gap-2 border-b border-rule pb-2">
          <h2 className="text-title font-semibold">{t("creatorsLibraryPage.media")}</h2>
          <span className="text-meta text-ink-3">{t("creatorsLibraryPage.items", { length: detail.data.media.length })}</span>
          <SizeSort label={t("creatorsLibraryPage.mediaSort")} defaultLabel={t("residual.newest_media_a0fb4b")} value={sizeSort} onChange={setSizeSort} />
          {kindCounts.shorts + kindCounts.livestreams > 0 ? (
            <div role="group" aria-label={t("creatorKind.label")} className="flex basis-full flex-wrap gap-1">
              {CREATOR_KIND_FILTERS.map((value) => (
                <Button
                  key={value}
                  variant={kind === value ? "primary" : "ghost"}
                  aria-pressed={kind === value}
                  onClick={() => setKind(value)}
                >
                  {t(`creatorKind.${value}`)}
                  <span className={kind === value ? "" : "text-ink-3"}>{formatNumber(kindCounts[value])}</span>
                </Button>
              ))}
            </div>
          ) : null}
        </div>
        {detail.data.media.length === 0 ? (
          <EmptyState
            title={t("creatorsLibraryPage.nothingDiscoveredYet")}
            description={t("creatorsLibraryPage.theCreatorExistsButNo")}
          />
        ) : (
          <>
            <div className="hidden overflow-x-auto border-t border-rule outline-none focus-visible:ring-2 focus-visible:ring-accent md:block" role="region" aria-label={t("creatorsLibraryPage.creatorMedia")} tabIndex={0}>
              <table className="w-full min-w-[980px] border-collapse text-meta">
                <thead>
                  <tr className="border-b border-rule text-label uppercase tracking-label text-ink-3">
                    <th className="py-1.5 pr-3 text-left font-medium">{t("creatorsLibraryPage.title")}</th>
                    <th className="w-28 py-1.5 pr-3 text-left font-medium">{t("creatorsLibraryPage.type")}</th>
                    <th className="w-28 py-1.5 pr-3 text-right font-medium">{t("creatorsLibraryPage.duration")}</th>
                    <th className="w-36 py-1.5 pr-3 text-left font-medium">{t("creatorsLibraryPage.published")}</th>
                    <th className="w-28 py-1.5 pr-3 text-right font-medium">{t("creatorsLibraryPage.totalSize")}</th>
                    <th className="w-28 py-1.5 pr-3 text-left font-medium">{t("creatorsLibraryPage.state")}</th>
                    <th className="w-20 py-1.5 text-right font-medium">{t("creatorsLibraryPage.open")}</th>
                  </tr>
                </thead>
                <tbody>
                  {mediaRows.map((media) => (
                    <tr
                      key={media.identity_id}
                      className="border-b border-rule align-middle hover:bg-interactive/30"
                    >
                      <td className="py-2 pr-3">
                        <Link
                          to="/creator-media/$id"
                          params={{ id: media.identity_id }}
                          className="font-medium text-ink outline-none hover:text-accent focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          {media.title}
                        </Link>
                      </td>
                      <td className="py-2 pr-3 text-ink-2">{media.content_kind}</td>
                      <td className="py-2 pr-3 text-right text-meta text-ink-2">
                        {duration(media.duration_seconds)}
                      </td>
                      <td className="py-2 pr-3 text-meta text-ink-3">
                        {media.published_at ? formatDateTime(media.published_at) : "—"}
                      </td>
                      <td className="py-2 pr-3 text-right text-meta text-ink-2">{diskSizeLabel(media.sizeBytes)}</td>
                      <td className="py-2 pr-3">{mediaState(media)}</td>
                      <td className="py-2 text-right">
                        <Link
                          to="/creator-media/$id"
                          params={{ id: media.identity_id }}
                          className="text-accent hover:underline"
                        >{t("creatorsLibraryPage.open")}</Link>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
            <div className="divide-y divide-rule border-y border-rule md:hidden">
              {mediaRows.map((media) => (
                <div key={media.identity_id} className="py-3">
                  <div className="flex items-start justify-between gap-2">
                    <div className="min-w-0 flex-1">
                      <Link
                        to="/creator-media/$id"
                        params={{ id: media.identity_id }}
                        className="block truncate text-ui font-medium hover:text-accent"
                      >
                        {media.title}
                      </Link>
                      <p className="mt-0.5 text-meta text-ink-3">
                        {[media.content_kind, duration(media.duration_seconds), media.published_at ? formatDateTime(media.published_at) : null]
                          .filter(Boolean)
                          .join(" · ")}
                      </p>
                      <p data-field="size" className="mt-1 text-meta text-ink-2">{t("creatorsLibraryPage.totalSize2", { diskSizeLabel: diskSizeLabel(media.sizeBytes) })}</p>
                    </div>
                    {mediaState(media)}
                  </div>
                </div>
              ))}
            </div>
          </>
        )}
      </section>
    </div>
  );
}
