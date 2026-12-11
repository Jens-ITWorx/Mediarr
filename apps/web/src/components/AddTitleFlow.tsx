import { ReviewCheckbox } from "./ReviewCheckbox.js";
import { useSessionDraft } from "../lib/form-draft.js";
import { createRequestId } from "../lib/request-id.js";
import type { NamedProfilesResponse, RootFoldersResponse } from "@mediarr/contracts/list-responses";
import { fromSettingsDefaults, readAddDefaults, writeAddDefaults } from "../lib/add-defaults.js";
import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useReplaceUrl } from "../lib/replace-url.js";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useRouter } from "@tanstack/react-router";
import { toast } from "./ToastHost.js";
import { useSession, mixedReadScope, isCurrentMixedReadScope } from "../auth.js";
import { markPushOffered, pushOfferSignals, shouldOfferPush } from "../lib/push-offer.js";
import { langAttribute } from "../lib/lang-attribute.js";
import type { LibraryTagCatalog } from "@mediarr/contracts";
import { api, ApiRequestError } from "../lib/api.js";
import { runAddTitleFollowUp, type AddTitleSearchOutcome } from "../lib/add-title-search.js";
import {
  buildAddRepresentationSelection,
  isAddRepresentationSelectionReady,
  isAddSetupSelectionFailure,
  summarizeAddRepresentationProfile,
  type AddProfileReferences,
  type AddRepresentationProfile,
  type AddRepresentationProfileSummary,
} from "../lib/add-representation-profile.js";
import {
  classifyAddLibraryTagsOutcome,
  buildAddLibraryTagFields,
  compareLibraryTagCatalog,
  isAddLibraryTagCatalogConflict,
  isLibraryTagCatalog,
  refreshAddedLibraryQueries,
  type AddLibraryTagsOutcome,
} from "../lib/add-library-tags.js";
import { useDebouncedValue } from "../lib/library-list.js";
import { formatDate, formatDateTime } from "../lib/format.js";
import { t } from "../i18n/messages.js";
import { SearchArtwork } from "./SearchArtwork.js";
import { UiIcon } from "./UiIcon.js";
import { librarySearchSummary } from "../lib/library-search-state.js";
import { Button, DiskSpaceBar, SelectInput, StateChip, TextInput, Toggle } from "./ui/index.js";
import { useObserveMode, useRuntimeMode } from "../lib/observe-mode.js";
import {
  addAvailabilityHint,
  MINIMUM_AVAILABILITY_OPTIONS,
  type MinimumAvailability,
} from "../lib/movie-availability.js";
import { suggestSeriesType } from "../lib/series-type-suggestion.js";
import {
  lowSpaceBanner,
  profileSuggestionBasis,
  profileSuggestionQuery,
  shouldPreselectProfile,
  type ProfileSuggestion,
} from "../lib/library-insights.js";
import { plainSlotLine, plainSpaceEstimate, targetRoot, type PlainQualityProfile, type PlainSubtitleProfile } from "../lib/add-profile-plain.js";
import { titleFolderPreview } from "../lib/disk-space.js";
import { isProvisionalTitle, namesakeContext } from "../lib/add-title-context.js";
import {
  isSeasonPreviewCurrent,
  validSeasonPreview,
  type SeriesSeasonPreview,
} from "../lib/season-selection.js";
import {
  createAddFolderHandoff,
  isAddFolderHandoffCurrent,
  type AddFolderHandoff,
} from "../lib/add-folder-handoff.js";

interface Hit {
  tmdbId: string;
  title: string;
  originalTitle: string | null;
  year: number | null;
  overview: string | null;
  posterUrl: string | null;
  voteAverage: number | null;
  language: string | null;
  libraryId: string | null;
  /** FS055 / VI063: follow state and what is on disk, for a hit already in the library (optional) */
  libraryState?: unknown;
  /** TMDB release / first-air date (YYYY-MM-DD), when known. */
  date?: string | null;
  /** TV search only (FS050). */
  genreIds?: number[];
  originCountry?: string[];
}

interface SearchResponse {
  configured: boolean;
  provider: string;
  results: Hit[];
  hint?: string;
  /** FS054: the search was a pasted IMDb/TMDB/TVDB link or id (absent on older servers) */
  matchedBy?: "imdb" | "tmdb" | "tvdb";
}

const MATCHED_BY = { imdb: "IMDb", tmdb: "TMDB", tvdb: "TVDB" } as const;
// VI060: the extra fields are optional so an older server still renders the named profiles.
type QualityProfilesResponse = { profiles: Array<NamedProfilesResponse["profiles"][number] & PlainQualityProfile>;
};

type SubtitleProfilesResponse = { profiles: Array<NamedProfilesResponse["profiles"][number] & PlainSubtitleProfile>;
};
type MonitorMode =
  "all" | "future" | "missing" | "recent" | "pilot" | "firstSeason" | "lastSeason" | "none";
const MONITOR_MODES: MonitorMode[] = [
  "all",
  "future",
  "missing",
  // "existing" is not offered: a new series has no files yet (reapply it after importing).
  "recent",
  "pilot",
  "firstSeason",
  "lastSeason",
  "none",
];
const ADD_DIALOG_FOCUSABLE_SELECTOR =
  'a[href], button, input, select, textarea, [tabindex], [contenteditable="true"]';

function addDialogFocusableElements(dialog: HTMLElement): HTMLElement[] {
  return Array.from(dialog.querySelectorAll<HTMLElement>(ADD_DIALOG_FOCUSABLE_SELECTOR)).filter(
    (element) =>
      element.tabIndex >= 0 &&
      !element.matches(":disabled, [aria-disabled='true']") &&
      !element.closest('[aria-hidden="true"], [hidden], [inert]') &&
      getComputedStyle(element).visibility === "visible" &&
      element.getClientRects().length > 0
  );
}

type AddResult = {
  id: string;
  existed?: boolean;
  tagsApplied?: boolean;
  enrichmentStatus?: "queued" | "reused" | "skipped" | "failed";
  episodeSyncStatus?: "queued" | "reused" | "skipped" | "failed";
  episodeSync?: boolean;
  seriesSearch?: unknown;
};
type AddRequest = {
  title: string;
  year?: number;
  tmdbId?: string;
  monitored: boolean;
  monitorMode?: MonitorMode;
  monitorSpecials?: boolean;
  seasonNumbers?: number[];
  seriesType?: "standard" | "daily" | "anime";
  minimumAvailability?: MinimumAvailability;
  representationProfileId: string | null;
  expectedRepresentationProfileUpdatedAt?: string;
  tagIds?: number[];
  expectedTagCatalogRevision?: string;
  searchRequestId?: string;
};
type AddMutationInput = {
  request: AddRequest;
  searchAfterAdd: boolean;
};
type PendingAddRefresh = {
  result: AddResult;
  request: AddRequest;
  tagsOutcome: AddLibraryTagsOutcome;
  searchAfterAdd: boolean;
  searchOutcome: AddTitleSearchOutcome | null;
  importHandoff?: AddFolderHandoff;
};

function searchOutcomeText(outcome: AddTitleSearchOutcome): string | null {
  switch (outcome.status) {
    case "not_requested":
      return null;
    case "unsupported":
      return t("library.add.searchUnsupportedAfterAdd");
    case "series_registered":
      return t(
        outcome.state === "completed"
          ? "library.add.seriesJobsRegistered"
          : "library.add.seriesSearchScheduled"
      );
    case "grabbed":
      return t("library.add.searchGrabbed");
    case "no_match":
      return t("library.add.searchNoMatch");
    case "deferred":
      return `${outcome.grabbed ? `${t("library.add.searchGrabbed")} ` : ""}${t("library.add.searchDeferred", { until: formatDateTime(outcome.pendingUntil) })}`;
    case "failed":
      return `${outcome.grabbed ? `${t("library.add.searchGrabbed")} ` : ""}${t(outcome.pendingUntil ? "library.add.searchPartiallyFailedAfterAdd" : "library.add.searchFailedAfterAdd")} ${outcome.message}${outcome.pendingUntil ? ` ${t("library.add.searchDeferred", { until: formatDateTime(outcome.pendingUntil) })}` : ""}`;
  }
}

/**
 * Search-driven Add Movie / Add Series. The library exposes one compact launcher while the focused
 * dialog keeps metadata matching, monitoring and initial representation policy together.
 */
/** FS060: a release date in the future means there is nothing to search for yet. */
function notOutYet(date: string | null | undefined): boolean {
  if (!date) return false;
  const at = Date.parse(date);
  return Number.isFinite(at) && at > Date.now();
}

export function AddTitleFlow({
  domain,
  onAdded,
  openRequest = null,
}: {
  domain: "movie" | "series";
  onAdded: () => void;
  /** VI044: "search <term> to add" from an empty library search opens this dialog with the term */
  openRequest?: { term: string; nonce: number } | null;
}) {
  const qc = useQueryClient();
  const router = useRouter();
  const session = useSession();
  const readScope = mixedReadScope(session.data),
    readRole = session.data?.user.role;
  const readCurrent = () =>
    Boolean(
      readScope &&
      session.isSuccess &&
      isCurrentMixedReadScope(qc, readScope) &&
      qc.getQueryData<typeof session.data>(["session"])?.user.role === readRole &&
      readRole === "admin"
    );
  const [open, setOpen] = useState(false);
  // MA019: a half-typed search survives the phone discarding the app until the next open
  const [query, setQuery] = useSessionDraft(`add-title:${domain}`, () => ({ typed: "", year: "" }));
  const { typed, year } = query;
  const setTyped = (value: string) => setQuery((current) => ({ ...current, typed: value }));
  const setYear = (value: string) => setQuery((current) => ({ ...current, year: value }));
  const q = useDebouncedValue(typed.trim(), 200);
  const [picked, setPicked] = useState<Hit | null>(null);
  const [manualEntry, setManualEntry] = useState<{ title: string; year?: number } | null>(null);
  // FS048: start from the last successful add's choices for this domain
  const [remembered] = useState(() => readAddDefaults(domain, MONITOR_MODES));
  const [monitored, setMonitored] = useState(remembered.monitored ?? true);
  const [monitorMode, setMonitorMode] = useState<MonitorMode>(
    (remembered.monitorMode as MonitorMode | undefined) ?? "all"
  );
  const [monitorSpecials, setMonitorSpecials] = useState(false);
  const [seasonSelectionEnabled, setSeasonSelectionEnabled] = useState(false);
  const [selectedSeasonNumbers, setSelectedSeasonNumbers] = useState<number[]>([]);
  const [seriesType, setSeriesType] = useState<"standard" | "daily" | "anime">(
    remembered.seriesType ?? "standard"
  );
  const [seriesTypeSuggestion, setSeriesTypeSuggestion] = useState<ReturnType<
    typeof suggestSeriesType
  >>(null);
  // FS046 — new movies default to the Radarr "released" rule on the server as well
  const [minimumAvailability, setMinimumAvailability] = useState<MinimumAvailability>(
    remembered.minimumAvailability ?? "released"
  );
  const [selectedProfileId, setSelectedProfileId] = useState(remembered.profileId ?? "");
  const rememberedProfilePending = useRef(Boolean(remembered.profileId));
  const [profileTouched, setProfileTouched] = useState(false);
  const [profilePreselected, setProfilePreselected] = useState(false);
  const [selectedTagIds, setSelectedTagIds] = useState<number[]>([]);
  const [retainedTagLabels, setRetainedTagLabels] = useState<Map<number, string>>(new Map());
  const [tagSearch, setTagSearch] = useState("");
  // FS047: tags sit behind "More options"; they open by themselves when they need attention.
  const [tagsOpen, setTagsOpen] = useState(false);
  const [reviewedTagCatalog, setReviewedTagCatalog] = useState<LibraryTagCatalog | null>(null);
  const [tagCatalogReviewRequired, setTagCatalogReviewRequired] = useState(false);
  const [tagCatalogReloaded, setTagCatalogReloaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [requiresSetupReload, setRequiresSetupReload] = useState(false);
  const [reviewAfterReload, setReviewAfterReload] = useState(false);
  const [reviewedSetup, setReviewedSetup] = useState(false);
  const [pendingAddRefresh, setPendingAddRefresh] = useState<PendingAddRefresh | null>(null);
  const importHandoffIntent = useRef<{
    handoff: AddFolderHandoff;
    identity: { domain: "movie" | "series"; tmdbId: string; title: string; year: number | null };
    rootId: string;
    relativeFolder: string;
  } | null>(null);
  const [addRefreshFailed, setAddRefreshFailed] = useState(false);
  const [refreshingAdd, setRefreshingAdd] = useState(false);
  const [done, setDone] = useState<{
    id: string;
    title: string;
    existed: boolean;
    tagsOutcome: AddLibraryTagsOutcome;
    admissionFailed: boolean;
    searchOutcome: AddTitleSearchOutcome;
  } | null>(null);
  const pendingLock = useRef(false);
  const addRefreshLock = useRef(false);
  const seriesSearchIntent = useRef<{ key: string; id: string } | null>(null);
  const focusReturnRef = useRef<HTMLButtonElement | null>(null);
  const dialogRef = useRef<HTMLElement | null>(null);
  const confirmationHeadingRef = useRef<HTMLHeadingElement | null>(null);
  const previousConfirmationTitleRef = useRef<string | null>(null);

  const mode = useRuntimeMode({ enabled: open });
  const observe = useObserveMode({ enabled: open });
  const representationProfiles = useQuery({
    queryKey: ["representation-profiles", domain, "add-title"],
    queryFn: () =>
      api<{ profiles: AddRepresentationProfile[]; addDefaults?: unknown }>(`/representation-profiles?domain=${domain}`),
    enabled: open,
    retry: false,
  });
  // ST019: the defaults managed in Settings fill the form once, before the operator changes it.
  const settingsDefaultsApplied = useRef(false);
  useEffect(() => {
    if (settingsDefaultsApplied.current || !representationProfiles.data) return;
    settingsDefaultsApplied.current = true;
    const configured = fromSettingsDefaults(representationProfiles.data.addDefaults, MONITOR_MODES);
    if (configured.monitored !== undefined) setMonitored(configured.monitored);
    if (configured.monitorMode !== undefined) setMonitorMode(configured.monitorMode as MonitorMode);
    if (configured.seriesType !== undefined) setSeriesType(configured.seriesType);
    if (configured.minimumAvailability !== undefined) setMinimumAvailability(configured.minimumAvailability);
    if (configured.profileId && !profileTouched) {
      setSelectedProfileId(configured.profileId);
      rememberedProfilePending.current = true;
    }
  }, [representationProfiles.data, profileTouched]);
  const qualityProfiles = useQuery({
    queryKey: ["add-title-quality-profiles", domain],
    queryFn: () => api<QualityProfilesResponse>("/policy/profiles"),
    enabled: open,
    retry: false,
  });
  const rootFolders = useQuery({
    queryKey: ["add-title-root-folders", domain],
    queryFn: () => api<RootFoldersResponse>(`/root-folders?domain=${domain}`),
    enabled: open,
    retry: false,
  });
  const subtitleProfiles = useQuery({
    queryKey: ["add-title-subtitle-profiles"],
    queryFn: () => api<SubtitleProfilesResponse>("/subtitles/profiles"),
    enabled: open,
    retry: false,
  });
  const tagCatalogQuery = useQuery<LibraryTagCatalog>({
    queryKey: ["library-tag-catalog"],
    queryFn: async () => {
      const result = await api<unknown>("/library/tag-catalog");
      if (!isLibraryTagCatalog(result)) throw new Error(t("addTitle.tags.invalidCatalog"));
      return result;
    },
    enabled: false,
    retry: false,
    staleTime: 0,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });

  const isAdmin = session.isSuccess && session.data?.user.role === "admin";
  const runtimeKnown = mode.isSuccess && observe.isSuccess;
  const runtimeNormal =
    runtimeKnown && mode.data.semantics.mode === "normal" && observe.data.observe === false;
  const canMutate = isAdmin && runtimeNormal;
  const permissionMessage =
    !session.isSuccess || session.isPending || !runtimeKnown
      ? t("library.add.permissionChecking")
      : !isAdmin
        ? t("library.add.permissionAdmin")
        : observe.data?.observe === true
          ? t("library.add.permissionObserve")
          : !runtimeNormal
            ? t("library.add.permissionRuntime")
            : null;

  const freshTagCatalog =
    tagCatalogQuery.isSuccess && !tagCatalogQuery.isFetching ? tagCatalogQuery.data : null;
  const tagCatalogChanged = Boolean(
    reviewedTagCatalog &&
    freshTagCatalog &&
    freshTagCatalog.revision !== reviewedTagCatalog.revision
  );
  const tagCatalogNeedsReview = tagCatalogReviewRequired || tagCatalogChanged;
  const tagCatalogDiff =
    reviewedTagCatalog && freshTagCatalog && tagCatalogNeedsReview
      ? compareLibraryTagCatalog(reviewedTagCatalog, freshTagCatalog)
      : null;
  const tagCatalogReadyForReview =
    Boolean(freshTagCatalog) && (tagCatalogChanged || tagCatalogReloaded);
  const catalogForControls = tagCatalogNeedsReview
    ? (freshTagCatalog ?? reviewedTagCatalog)
    : reviewedTagCatalog;
  const knownTagIds = new Set(catalogForControls?.catalog.map((tag) => tag.id) ?? []);
  const missingSelectedTagIds = selectedTagIds.filter((id) => !knownTagIds.has(id));
  const selectedTagsAreKnown = missingSelectedTagIds.length === 0;
  const tagCatalogReady =
    Boolean(reviewedTagCatalog && freshTagCatalog) &&
    !tagCatalogNeedsReview &&
    !tagCatalogQuery.isError &&
    selectedTagsAreKnown;
  const tagsNeedAttention =
    tagCatalogQuery.isError || tagCatalogNeedsReview || missingSelectedTagIds.length > 0;
  useEffect(() => {
    if (tagsNeedAttention) setTagsOpen(true);
  }, [tagsNeedAttention]);
  const filteredTags = (catalogForControls?.catalog ?? []).filter((tag) =>
    tag.label.toLocaleLowerCase().includes(tagSearch.trim().toLocaleLowerCase())
  );
  const tagLabels = new Map<number, string>([
    ...retainedTagLabels,
    ...(reviewedTagCatalog?.catalog ?? []).map((tag) => [tag.id, tag.label] as const),
    ...(freshTagCatalog?.catalog ?? []).map((tag) => [tag.id, tag.label] as const),
  ]);

  // MA001: the home-screen shortcut "Add movie" lands on /movies#add and opens this dialog once.
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const replaceUrl = useReplaceUrl();
  useEffect(() => {
    if (window.location.hash !== "#add") return;
    replaceUrl(window.location.pathname + window.location.search);
    triggerRef.current?.click();
    // SN107: a link that names the missing title ("?q=Dune#add") opens the flow with it filled in
    const term = new URLSearchParams(window.location.search).get("q")?.trim();
    if (term) setTyped(term.slice(0, 200));
  }, []);
  useEffect(() => {
    if (!openRequest) return;
    if (!open) triggerRef.current?.click();
    setPicked(null);
    setManualEntry(null);
    setTyped(openRequest.term);
  }, [openRequest?.nonce]);

  useEffect(() => {
    if (!open || reviewedTagCatalog || !freshTagCatalog) return;
    setReviewedTagCatalog(freshTagCatalog);
  }, [freshTagCatalog, open, reviewedTagCatalog]);

  const search = useQuery({
    queryKey: ["library-search", domain, q, year],
    // MA028: a superseded term's request is aborted, so only the latest input counts.
    queryFn: ({ signal }) =>
      api<SearchResponse>(
        `/library/search?domain=${domain}&q=${encodeURIComponent(q)}${year ? `&year=${year}` : ""}`,
        { signal }
      ),
    enabled: open && q.length >= 2 && !picked && !manualEntry,
  });
  const configured = search.data?.configured ?? true;
  const namesakes = useMemo(() => namesakeContext(search.data?.results ?? [], domain), [search.data, domain]);

  const seasonPreview = useQuery({
    queryKey: ["add-series-season-preview", ...(readScope ?? []), readRole, picked?.tmdbId],
    queryFn: async ({ signal }) => {
      if (!readCurrent()) throw new Error(t("videoLibrary.scopeChanged"));
      const result = await api<SeriesSeasonPreview>(
        `/library/series-season-preview/${picked!.tmdbId}`,
        { signal }
      );
      if (!readCurrent()) throw new Error(t("videoLibrary.scopeChanged"));
      if (result.configured && !validSeasonPreview(result))
        throw new Error(t("addTitleFlow.seasonMetadataUnavailable"));
      return result;
    },
    enabled: readCurrent() && open && domain === "series" && Boolean(picked),
    retry: false,
  });
  // FS056: episodes this add will want — the chosen seasons, else every regular season the provider lists
  const wantedEpisodeCount =
    domain === "series" && isSeasonPreviewCurrent(seasonPreview.data, picked?.tmdbId)
      ? seasonPreview.data.seasons
          .filter((season) =>
            seasonSelectionEnabled ? selectedSeasonNumbers.includes(season.seasonNumber) : season.seasonNumber > 0
          )
          .reduce((sum, season) => sum + season.episodeCount, 0) || null
      : null;
  const referencesReady =
    representationProfiles.isSuccess &&
    qualityProfiles.isSuccess &&
    rootFolders.isSuccess &&
    subtitleProfiles.isSuccess;
  const summaries = useMemo<AddRepresentationProfileSummary[]>(() => {
    if (!referencesReady) return [];
    const references: AddProfileReferences = {
      qualityProfiles: qualityProfiles.data.profiles,
      rootFolders: rootFolders.data.rootFolders,
      subtitleProfiles: subtitleProfiles.data.profiles,
    };
    return representationProfiles.data.profiles.map((profile) =>
      summarizeAddRepresentationProfile(profile, domain, references)
    );
  }, [
    domain,
    qualityProfiles.data,
    referencesReady,
    representationProfiles.data,
    rootFolders.data,
    subtitleProfiles.data,
  ]);
  const defaultSummary = summaries.find(
    (summary) => summary.profile.isDefault && summary.profile.domain === domain
  );
  const selectedSummary = summaries.find((summary) => summary.profile.id === selectedProfileId);
  const placementSummary = selectedSummary ?? defaultSummary;
  const placementSlot = placementSummary?.profile.slots[0];
  const placementRoot = targetRoot(
    rootFolders.data?.rootFolders ?? [],
    placementSlot?.rootFolderId ?? null,
    domain
  );
  const folderEvidence = useQuery({
    queryKey: [
      "add-folder-evidence",
      ...(readScope ?? []),
      readRole,
      domain,
      picked?.tmdbId,
      picked?.title,
      picked?.year,
      placementRoot?.id,
      placementSummary?.profile.id,
    ],
    queryFn: async ({ signal }) => {
      if (!readCurrent()) throw new Error(t("videoLibrary.scopeChanged"));
      const result = await api<Record<string, unknown>>(
        `/library/add-folder-evidence?${new URLSearchParams({ domain, tmdbId: picked!.tmdbId, title: picked!.title, ...(picked!.year !== null ? { year: String(picked!.year) } : {}), rootFolderId: placementRoot!.id, ...(placementSummary?.profile.id ? { representationProfileId: placementSummary.profile.id } : {}) })}`,
        { signal }
      );
      if (!readCurrent()) throw new Error(t("videoLibrary.scopeChanged"));
      return result;
    },
    enabled:
      readCurrent() &&
      open &&
      Boolean(picked?.tmdbId && placementRoot && placementSummary?.selectable),
    retry: false,
  });
  // FE019: the profile chosen most often for similar titles in the library (genre and decade)
  const suggestionPath = picked ? profileSuggestionQuery(domain, picked) : null;
  const profileSuggestion = useQuery({
    queryKey: ["add-title-profile-suggestion", readRole, suggestionPath],
    queryFn: ({ signal }) => api<ProfileSuggestion>(suggestionPath!, { signal }),
    enabled: open && suggestionPath !== null && readRole === "admin",
    retry: false,
    staleTime: 5 * 60_000,
  });
  const suggested = profileSuggestion.data?.suggestion ?? null;
  useEffect(() => {
    if (
      !shouldPreselectProfile({
        suggestedId: suggested?.profileId ?? null,
        selectedId: selectedProfileId,
        touched: profileTouched,
        selectable: (candidate) =>
          referencesReady && summaries.some((summary) => summary.profile.id === candidate && summary.selectable),
      })
    )
      return;
    setSelectedProfileId(suggested!.profileId);
    setProfilePreselected(true);
    setReviewedSetup(false);
  }, [suggested, selectedProfileId, profileTouched, referencesReady, summaries]);
  // FS048: a remembered setup that no longer exists falls back to the default instead of warning
  useEffect(() => {
    if (!rememberedProfilePending.current || !referencesReady) return;
    rememberedProfilePending.current = false;
    if (selectedProfileId && !summaries.some((summary) => summary.profile.id === selectedProfileId))
      setSelectedProfileId("");
  }, [referencesReady, summaries, selectedProfileId]);
  const setupQueriesPending =
    representationProfiles.isPending ||
    qualityProfiles.isPending ||
    rootFolders.isPending ||
    subtitleProfiles.isPending;
  const setupQueriesFailed =
    representationProfiles.isError ||
    qualityProfiles.isError ||
    rootFolders.isError ||
    subtitleProfiles.isError;
  const defaultSetupBroken =
    referencesReady && Boolean(defaultSummary && !defaultSummary.selectable);
  const selectionReady = isAddRepresentationSelectionReady({
    referencesReady,
    queriesPending: setupQueriesPending,
    queriesFailed: setupQueriesFailed,
    selectedProfileId,
    selectedProfileSelectable: Boolean(selectedSummary?.selectable),
    inheritedDefaultSelectable: !defaultSetupBroken,
  });
  const confirmation = picked
    ? {
        title: picked.title,
        year: picked.year ?? undefined,
        overview: picked.overview,
        posterUrl: picked.posterUrl,
      }
    : manualEntry
      ? { title: manualEntry.title, year: manualEntry.year, overview: null, posterUrl: null }
      : null;
  const confirmationTitle = confirmation?.title ?? null;

  const finalizeSuccessfulAdd = (pending: PendingAddRefresh): void => {
    seriesSearchIntent.current = null;
    setDone({
      id: pending.result.id,
      title: pending.request.title,
      existed: Boolean(pending.result.existed),
      tagsOutcome: pending.tagsOutcome,
      admissionFailed:
        pending.result.enrichmentStatus === "failed" ||
        pending.result.episodeSyncStatus === "failed",
      searchOutcome: pending.searchOutcome ?? { status: "not_requested" },
    });
    setPicked(null);
    setManualEntry(null);
    setTyped("");
    setYear("");
    setError(null);
    setRequiresSetupReload(false);
    setReviewAfterReload(false);
    setReviewedSetup(false);
    setSelectedTagIds([]);
    setRetainedTagLabels(new Map());
    setTagSearch("");
    setTagCatalogReviewRequired(false);
    setTagCatalogReloaded(false);
    setPendingAddRefresh(null);
    setAddRefreshFailed(false);
  };

  const refreshConfirmedAdd = async (pending: PendingAddRefresh): Promise<void> => {
    if (addRefreshLock.current) return;
    addRefreshLock.current = true;
    setRefreshingAdd(true);
    setError(null);
    let current = pending;
    try {
      if (current.searchOutcome === null) {
        const searchOutcome = await runAddTitleFollowUp({
          searchAfterAdd: current.searchAfterAdd,
          domain,
          id: current.result.id,
          seriesSearch: current.result.seriesSearch,
          request: (resourceRef) =>
            api<unknown>("/search/acquire", {
              method: "POST",
              body: JSON.stringify({ resourceRef }),
            }),
        });
        current = { ...current, searchOutcome };
        setPendingAddRefresh(current);
        if (searchOutcome.status !== "not_requested" && searchOutcome.status !== "unsupported") {
          const resourceRef = `${domain}:${current.result.id}`;
          void Promise.all([
            qc.invalidateQueries({ queryKey: ["attempts", resourceRef] }),
            qc.invalidateQueries({ queryKey: ["decisions", resourceRef] }),
            qc.invalidateQueries({ queryKey: ["downloads", resourceRef] }),
          ]);
        }
      }
      await refreshAddedLibraryQueries(qc, domain, current.result.id);
      if (!readCurrent()) throw new Error(t("videoLibrary.scopeChanged"));
      finalizeSuccessfulAdd(current);
      if (current.importHandoff) {
        const intent = importHandoffIntent.current;
        if (!intent || !isAddFolderHandoffCurrent(current.importHandoff, intent)) {
          setError(t("addTitleFlow.importScopeChanged"));
          return;
        }
        setOpen(false);
        importHandoffIntent.current = null;
        await router.navigate({
          to: "/workbench",
          search: { ...current.importHandoff, importIdentity: current.result.id },
        });
      }
    } catch {
      setPendingAddRefresh(current);
      setAddRefreshFailed(true);
      setError(t("addTitle.tags.refreshFailed"));
    } finally {
      addRefreshLock.current = false;
      setRefreshingAdd(false);
    }
  };

  const add = useMutation({
    mutationFn: ({ request }: AddMutationInput) =>
      api<AddResult>(domain === "movie" ? "/movies" : "/series", {
        method: "POST",
        body: JSON.stringify(request),
      }),
    onSuccess: async (result, { request, searchAfterAdd }) => {
      if (!readCurrent()) return;
      if (typeof result.id !== "string" || !result.id || result.id.length > 200) {setError(t("mutationIntent.unknown")); return;}
      const intent = importHandoffIntent.current;
      const pending: PendingAddRefresh = {
        result,
        request,
        tagsOutcome: classifyAddLibraryTagsOutcome(
          request.tagIds !== undefined,
          Boolean(result.existed),
          result.tagsApplied
        ),
        searchAfterAdd,
        searchOutcome: null,
        ...(intent ? { importHandoff: intent.handoff } : {}),
      };
      setDone(null);
      if (!result.existed && !intent)
        writeAddDefaults(domain, {
          monitored,
          monitorMode,
          seriesType,
          minimumAvailability,
          ...(selectedProfileId ? { profileId: selectedProfileId } : {}),
        });
      setPendingAddRefresh(pending);
      setAddRefreshFailed(false);
      setError(null);
      onAdded();
      if (!result.existed) {
        const href = domain === "movie" ? `/movie/${result.id}` : `/series/${result.id}`;
        toast({
          title: t("toast.added", { title: request.title }),
          // VI115: the confirmation says what happens next, not only that it worked
          detail: searchAfterAdd
            ? t("toast.addedSearching")
            : request.monitored
              ? t("toast.addedNextRound")
              : t("toast.addedNotFollowed"),
          action: { label: t("toast.open"), run: () => router.history.push(href) },
        });
        // MA010: right after a first add is when "tell me when it is in" makes sense
        if (shouldOfferPush(pushOfferSignals(session.data?.user.role === "admin"))) {
          markPushOffered();
          toast({
            title: t("pushOffer.title"),
            detail: t("pushOffer.detail"),
            tone: "info",
            action: { label: t("pushOffer.action"), run: () => router.history.push("/integrations#web-push") },
          });
        }
      }
      await refreshConfirmedAdd(pending);
    },
    onError: (cause: unknown) => {
      const message = cause instanceof ApiRequestError ? cause.message : t("common.error");
      setError(message);
      if (
        cause instanceof ApiRequestError &&
        isAddLibraryTagCatalogConflict(cause.status, message)
      ) {
        setTagCatalogReviewRequired(true);
        setTagCatalogReloaded(false);
      }
      if (cause instanceof ApiRequestError && isAddSetupSelectionFailure(cause.status, message))
        setRequiresSetupReload(true);
    },
    onSettled: () => {
      pendingLock.current = false;
    },
  });

  const canSubmit =
    canMutate &&
    !add.isPending &&
    !pendingLock.current &&
    !pendingAddRefresh &&
    !requiresSetupReload &&
    (!reviewAfterReload || reviewedSetup) &&
    tagCatalogReady &&
    selectionReady &&
    (!seasonSelectionEnabled ||
      (seasonPreview.isSuccess && isSeasonPreviewCurrent(seasonPreview.data, picked?.tmdbId)));
  const addControlsLocked = add.isPending || pendingAddRefresh !== null;

  const submitTitle = (
    input: { title: string; year?: number; tmdbId?: string },
    searchAfterAdd = false,
    importHandoff?: {
      handoff: AddFolderHandoff;
      identity: { domain: "movie" | "series"; tmdbId: string; title: string; year: number | null };
      rootId: string;
      relativeFolder: string;
    }
  ): void => {
    if (!canSubmit || pendingLock.current || pendingAddRefresh) return;
    let selection: ReturnType<typeof buildAddRepresentationSelection>;
    try {
      selection = buildAddRepresentationSelection(selectedProfileId, summaries);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("common.error"));
      return;
    }
    if (!reviewedTagCatalog || !tagCatalogReady) return;
    let tagFields: ReturnType<typeof buildAddLibraryTagFields>;
    try {
      tagFields = buildAddLibraryTagFields(reviewedTagCatalog, selectedTagIds);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("common.error"));
      return;
    }
    pendingLock.current = true;
    importHandoffIntent.current = importHandoff ?? null;
    setError(null);
    if (domain === "series" && searchAfterAdd) {
      const key = JSON.stringify(input);
      if (seriesSearchIntent.current?.key !== key)
        seriesSearchIntent.current = { key, id: createRequestId() };
    }
    add.mutate({
      request: {
        ...input,
        monitored: importHandoff ? false : monitored,
        ...(domain === "series"
          ? {
              monitorMode: importHandoff ? "none" : monitorMode,
              seriesType,
              ...(!importHandoff && monitorSpecials ? { monitorSpecials: true } : {}),
              ...(!importHandoff && seasonSelectionEnabled
                ? { seasonNumbers: selectedSeasonNumbers } : {}) }
          : minimumAvailability !== "released"
            ? { minimumAvailability }
            : {}),
        ...(domain === "series" && searchAfterAdd
          ? { searchRequestId: seriesSearchIntent.current!.id }
          : {}),
        ...selection,
        ...tagFields,
      },
      searchAfterAdd,
    });
  };

  const reloadTagCatalog = async (): Promise<void> => {
    try {
      const result = await tagCatalogQuery.refetch({ throwOnError: true });
      if (!result.isSuccess || !isLibraryTagCatalog(result.data)) return;
      setTagCatalogReloaded(true);
    } catch {
      setTagCatalogReloaded(false);
    }
  };

  const reviewTagCatalog = (): void => {
    if (!freshTagCatalog || !tagCatalogNeedsReview || !tagCatalogReadyForReview) return;
    // Keep the operator's selected labels when a reviewed catalog no longer contains those IDs.
    setRetainedTagLabels(new Map(selectedTagIds.map((id) => [id, tagLabels.get(id) ?? `#${id}`])));
    setReviewedTagCatalog(freshTagCatalog);
    setTagCatalogReviewRequired(false);
    setTagCatalogReloaded(false);
    setError(null);
  };

  const plainAdd = (event: FormEvent): void => {
    event.preventDefault();
    if (!typed.trim()) return;
    setDone(null);
    setError(null);
    setManualEntry({ title: typed.trim(), ...(year ? { year: Number(year) } : {}) });
  };

  const closeDialog = (): void => {
    if (pendingLock.current || add.isPending) return;
    setOpen(false);
  };

  useEffect(() => {
    if (!open) return;
    const dialog = dialogRef.current;
    if (!dialog) return;
    const returnFocus = focusReturnRef.current;
    const initialFocus =
      confirmationHeadingRef.current ??
      dialog.querySelector<HTMLInputElement>('input[type="search"]');
    initialFocus?.focus();
    return () => {
      if (!pendingLock.current && returnFocus?.isConnected) returnFocus.focus();
    };
  }, [open]);

  useEffect(() => {
    if (!open) {
      previousConfirmationTitleRef.current = null;
      return;
    }
    if (previousConfirmationTitleRef.current === confirmationTitle) return;
    previousConfirmationTitleRef.current = confirmationTitle;
    if (confirmationTitle) confirmationHeadingRef.current?.focus();
    else dialogRef.current?.querySelector<HTMLInputElement>('input[type="search"]')?.focus();
  }, [open, confirmationTitle]);

  useEffect(() => {
    if (!open || !add.isPending) return;
    const dialog = dialogRef.current;
    const active = document.activeElement;
    if (
      dialog &&
      (!(active instanceof HTMLElement) ||
        !dialog.contains(active) ||
        (active !== dialog && !addDialogFocusableElements(dialog).includes(active)))
    )
      dialog.focus();
  }, [open, add.isPending]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        if (!pendingLock.current && !add.isPending) setOpen(false);
        return;
      }
      if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;

      const dialog = dialogRef.current;
      if (!dialog) return;
      const focusable = addDialogFocusableElements(dialog);
      if (focusable.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }

      const active = document.activeElement;
      const activeIndex = active instanceof HTMLElement ? focusable.indexOf(active) : -1;
      const first = focusable[0]!;
      const last = focusable[focusable.length - 1]!;
      if (event.shiftKey && activeIndex <= 0) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && activeIndex === -1) {
        event.preventDefault();
        first.focus();
      } else if (!event.shiftKey && activeIndex === focusable.length - 1) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, add.isPending]);

  const reloadSetups = async (): Promise<void> => {
    const results = await Promise.all([
      representationProfiles.refetch(),
      qualityProfiles.refetch(),
      rootFolders.refetch(),
      subtitleProfiles.refetch(),
    ]);
    if (results.every((result) => result.isSuccess)) {
      setError(null);
      setRequiresSetupReload(false);
      if (requiresSetupReload) {
        setReviewAfterReload(true);
        setReviewedSetup(false);
      }
    }
  };

  const detailTo = domain === "movie" ? "/movie/$id" : "/series/$id";
  const title = domain === "movie" ? t("addTitleFlow.addMovie") : t("addTitleFlow.addSeries");
  const retryLabel = requiresSetupReload
    ? t("library.add.profile.review")
    : t("library.add.profile.retry");

  return (
    <>
      <Button
        variant="primary"
        aria-haspopup="dialog"
        aria-expanded={open}
        ref={triggerRef}
        // MA056: on a phone the main action floats bottom right, within reach of the thumb.
        className="max-sm:fixed max-sm:bottom-[calc(1rem+env(safe-area-inset-bottom))] max-sm:right-4 max-sm:z-30 max-sm:rounded-full max-sm:px-5 max-sm:shadow-e3"
        onClick={(event) => {
          focusReturnRef.current = event.currentTarget;
          setDone(null);
          setError(null);
          if (!picked && !manualEntry) {
            setReviewedTagCatalog(null);
            setSelectedTagIds([]);
            setRetainedTagLabels(new Map());
            setTagSearch("");
            setTagCatalogReviewRequired(false);
            setTagCatalogReloaded(false);
          }
          setOpen(true);
          void reloadTagCatalog();
        }}
      >
        + {title}
      </Button>
      {open && (
        <div
          className="fixed inset-0 z-[80] grid place-items-start overflow-y-auto bg-black/65 p-3 pt-[8vh] backdrop-blur-[2px] sm:p-6"
          onMouseDown={(event) => {
            if (event.currentTarget === event.target) closeDialog();
          }}
        >
          <section
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-labelledby={`add-${domain}-title`}
            tabIndex={-1}
            className="mx-auto w-full max-w-3xl overflow-hidden rounded-panel border border-rule-strong bg-canvas shadow-e4"
          >
            <header className="flex items-center justify-between gap-3 border-b border-rule bg-shell px-4 py-3">
              <div>
                <h2 id={`add-${domain}-title`} className="text-title font-semibold">
                  {title}
                </h2>
                <p className="mt-0.5 text-meta text-ink-3">
                  {t("addTitleFlow.searchMetadataVerifyTheMatch")}
                </p>
              </div>
              <Button
                variant="ghost"
                aria-label={t("addTitleFlow.closeAddDialog")}
                onClick={closeDialog}
                disabled={add.isPending}
              >
                {t("addTitleFlow.close")}
              </Button>
            </header>
            <div className="max-h-[78vh] overflow-y-auto p-4">
              <div className="grid w-full grid-cols-1 gap-3">
                {!confirmation && (
                  <form onSubmit={plainAdd} className="flex flex-wrap items-center gap-2">
                    <TextInput
                      autoFocus
                      type="search"
                      aria-label={t("library.add.title")}
                      value={typed}
                      onChange={(event) => setTyped(event.target.value)}
                      placeholder={
                        domain === "movie"
                          ? t("movies.add.placeholder")
                          : t("series.add.placeholder")
                      }
                      autoComplete="off"
                      className="min-w-[min(100%,20rem)] flex-1"
                    />
                    <TextInput
                      aria-label={t("library.add.year")}
                      value={year}
                      onChange={(event) =>
                        setYear(event.target.value.replace(/\D/g, "").slice(0, 4))
                      }
                      placeholder={t("library.add.year")}
                      className="w-24"
                    />
                    {!configured && (
                      <Button type="submit" variant="primary" disabled={!typed.trim()}>
                        {domain === "movie" ? t("movies.add.submit") : t("series.add.submit")}
                      </Button>
                    )}
                  </form>
                )}
                {done && !confirmation && (
                  <p
                    role="status"
                    className="border-l-4 border-info bg-info/10 px-3 py-2 text-ui"
                  >
                    {done.admissionFailed
                      ? t("library.add.admissionFailed", { title: done.title })
                      : done.existed
                        ? t("library.add.existed", { title: done.title })
                        : t("library.add.done", { title: done.title })}{" "}
                    {done.tagsOutcome === "notApplied"
                      ? `${t("addTitle.tags.notApplied")} `
                      : done.tagsOutcome === "unknown"
                        ? `${t("addTitle.tags.outcomeUnknown")} `
                        : null}
                    {searchOutcomeText(done.searchOutcome)}{" "}
                    <Link to={detailTo} params={{ id: done.id }} className="text-accent underline">
                      {t("library.add.open")}
                    </Link>
                    <Button
                      variant="ghost"
                      className="ml-2"
                      onClick={() => {
                        setDone(null);
                        setSeriesTypeSuggestion(null);
                        dialogRef.current
                          ?.querySelector<HTMLInputElement>('input[type="search"]')
                          ?.focus();
                      }}
                    >
                      {t("library.add.addAnother")}
                    </Button>
                  </p>
                )}
                {!confirmation && q.length >= 2 && (
                  <div className="border-y border-rule">
                    {search.isPending ? (
                      <p className="px-3 py-3 text-ui text-ink-3">
                        {t("library.add.searching")}
                      </p>
                    ) : search.isError ? (
                      <p className="px-3 py-3 text-ui text-danger">
                        {t("library.add.searchFailed")}
                      </p>
                    ) : !search.data?.configured ? (
                      <p className="px-3 py-3 text-ui text-ink-2">
                        {t("library.add.notConfigured")}{" "}
                        <Link
                          to="/integrations"
                          hash="metadata-providers"
                          className="text-accent underline"
                        >
                          {t("library.add.configure")}
                        </Link>
                      </p>
                    ) : search.data.results.length === 0 ? (
                      <p className="px-3 py-3 text-ui text-ink-3">
                        {search.data.matchedBy && MATCHED_BY[search.data.matchedBy]
                          ? t("fs054.noExternalMatch", { provider: MATCHED_BY[search.data.matchedBy] })
                          : t("library.add.noMatch", { q })}
                      </p>
                    ) : (
                      <>
                      {search.data.matchedBy && MATCHED_BY[search.data.matchedBy] && (
                        <p className="flex items-center gap-1 px-3 pt-2 text-meta text-ink-2">
                          <UiIcon name="link" className="text-meta" />
                          {t("fs054.matchedBy", { provider: MATCHED_BY[search.data.matchedBy] })}
                        </p>
                      )}
                      <ul aria-label={t("library.add.results")} className="divide-y divide-rule">
                        {search.data.results.map((hit) => (
                          <li key={hit.tmdbId} className="flex items-center gap-3 px-2 py-2">
                            {/* VI125: a 64 px poster on the phone, where the title has the least room */}
                            <SearchArtwork url={hit.posterUrl} className="h-24 w-16 shrink-0 sm:h-20 sm:w-14" />
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-ui font-medium">
                                {hit.title}
                                {hit.year ? (
                                  <span className="ml-1 font-normal text-ink-3">({hit.year})</span>
                                ) : null}
                                {hit.originalTitle && hit.originalTitle !== hit.title ? (
                                  // MA090: a screen reader speaks the original title in its own language
                                  <span className="ml-2 text-meta font-normal text-ink-3" lang={langAttribute(hit.language)}>
                                    {hit.originalTitle}
                                  </span>
                                ) : null}
                              </p>
                              {/* FS053: namesakes get the facts that tell them apart */}
                              {namesakes.get(hit.tmdbId) && (
                                <p className="mt-0.5 text-meta text-ink-2">{namesakes.get(hit.tmdbId)}</p>
                              )}
                              {/* FS059: a working title will probably change */}
                              {isProvisionalTitle(hit.title) && (
                                <p className="mt-0.5 text-meta text-warning">{t("addContext.provisional")}</p>
                              )}
                              {/* FS058: a title that is not out yet says so, with its date */}
                              {notOutYet(hit.date) && (
                                <p className="mt-0.5 text-meta text-info">
                                  {t("library.add.notOutYet", { date: formatDate(hit.date!.slice(0, 10)) })}
                                </p>
                              )}
                              {hit.overview && (
                                <p className="mt-0.5 line-clamp-2 text-meta text-ink-3">
                                  {hit.overview}
                                </p>
                              )}
                            </div>
                            {hit.libraryId ? (
                              <Link
                                to={detailTo}
                                params={{ id: hit.libraryId }}
                                className="shrink-0"
                              >
                                <StateChip tone="success">{t("library.add.inLibrary")}</StateChip>
                              </Link>
                            ) : null}
                            {hit.libraryId && librarySearchSummary(hit.libraryState) ? (
                              <span className="shrink-0 text-meta text-ink-2">{librarySearchSummary(hit.libraryState)}</span>
                            ) : null}
                            {hit.libraryId ? null : (
                              <Button
                                variant="secondary"
                                onClick={() => {
                                  setPicked(hit);
                                  setSeasonSelectionEnabled(false);
                                  setSelectedSeasonNumbers([]);
                                  if (domain === "series") {
                                    const suggestion = suggestSeriesType(hit);
                                    setSeriesTypeSuggestion(suggestion);
                                    setSeriesType(suggestion?.type ?? "standard");
                                  }
                                  setManualEntry(null);
                                  setDone(null);
                                  setError(null);
                                }}
                              >
                                {t("library.add.choose")}
                              </Button>
                            )}
                          </li>
                        ))}
                      </ul>
                      </>
                    )}
                  </div>
                )}
                {confirmation && (
                  <section
                    aria-label={t("library.add.confirmTitle", { title: confirmation.title })}
                    className="border-y border-rule-strong bg-raised/50 p-3"
                  >
                    <div className="flex flex-col gap-4 sm:flex-row">
                      {picked && (
                        <SearchArtwork url={picked.posterUrl} className="h-32 w-24 shrink-0" />
                      )}
                      <div className="min-w-0 flex-1">
                        <h3
                          ref={confirmationHeadingRef}
                          tabIndex={-1}
                          className="text-body font-semibold"
                        >
                          {confirmation.title}
                          {confirmation.year ? (
                            <span className="ml-1 font-normal text-ink-3">
                              ({confirmation.year})
                            </span>
                          ) : null}
                        </h3>
                        {confirmation.overview && (
                          <p className="mt-1 line-clamp-4 text-ui text-ink-2">
                            {confirmation.overview}
                          </p>
                        )}
                        <div className="mt-3 flex flex-wrap items-end gap-4">
                          <Toggle
                            id={`add-${domain}-monitored`}
                            label={t("library.add.monitored")}
                            checked={monitored}
                            disabled={addControlsLocked}
                            onChange={setMonitored}
                          />
                          {/* FS061: the switch says what it does; one sentence says how */}
                          <p className="basis-full text-meta text-ink-3">
                            {monitored ? t("library.add.monitoredHint") : t("library.add.unmonitoredHint")}
                          </p>
                          {domain === "series" && (
                            <>
                              <label className="grid gap-1 text-meta">
                                <span className="text-ink-3">{t("library.add.monitorMode")}</span>
                                <SelectInput
                                  value={monitorMode}
                                  disabled={addControlsLocked || seasonSelectionEnabled}
                                  onChange={(event) =>
                                    setMonitorMode(event.target.value as MonitorMode)
                                  }
                                >
                                  {MONITOR_MODES.map((value) => (
                                    <option key={value} value={value}>
                                      {t(`library.add.monitorMode.${value}` as never)}
                                    </option>
                                  ))}
                                </SelectInput>
                              </label>
                              <fieldset className="basis-full grid gap-2 rounded-control border border-rule p-3">
                                <legend className="px-1 text-meta text-ink-3">
                                  {t("addTitleFlow.chooseExactSeasons")}
                                </legend>
                                <ReviewCheckbox className="text-meta" label={t("addTitleFlow.selectSeasonsExplicitly")}
                                  checked={seasonSelectionEnabled} disabled={addControlsLocked || !picked}
                                  onChange={(checked) => { setSeasonSelectionEnabled(checked); if (checked) setMonitorMode("none"); }} />
                                {seasonSelectionEnabled &&
                                (seasonPreview.isPending || seasonPreview.isFetching) ? (
                                  <p role="status">{t("addTitleFlow.loadingSeasonMetadata")}</p>
                                ) : null}
                                {seasonSelectionEnabled && seasonPreview.isError ? (
                                  <div role="alert">
                                    {t("addTitleFlow.seasonMetadataUnavailable")}{" "}
                                    <Button
                                      type="button"
                                      variant="secondary"
                                      onClick={() => void seasonPreview.refetch()}
                                    >
                                      {t("common.retry")}
                                    </Button>
                                  </div>
                                ) : null}
                                {seasonSelectionEnabled &&
                                seasonPreview.isSuccess &&
                                seasonPreview.data.configured
                                  ? seasonPreview.data.seasons.map((season) => (
                                      <ReviewCheckbox key={season.seasonNumber} className="text-meta"
                                        disabled={addControlsLocked}
                                        checked={selectedSeasonNumbers.includes(season.seasonNumber)}
                                        onChange={(checked) => setSelectedSeasonNumbers(current => checked
                                          ? [...current, season.seasonNumber].sort((a,b)=>a-b)
                                          : current.filter(n=>n!==season.seasonNumber))}
                                        label={t("addTitleFlow.seasonAndEpisodeCount", {season:season.name ?? String(season.seasonNumber), count:season.episodeCount})} />
                                    ))
                                  : null}
                                {seasonSelectionEnabled &&
                                seasonPreview.isSuccess &&
                                !seasonPreview.data.configured ? (
                                  <p role="alert">
                                    {t("addTitleFlow.seasonMetadataNotConfigured")}
                                  </p>
                                ) : null}
                              </fieldset>
                              <Toggle
                                id="add-monitor-specials"
                                label={t("library.add.monitorSpecials")}
                                checked={monitorSpecials}
                                disabled={addControlsLocked || seasonSelectionEnabled}
                                onChange={setMonitorSpecials}
                              />
                              <label className="grid gap-1 text-meta">
                                <span className="text-ink-3">{t("library.add.seriesType")}</span>
                                <SelectInput
                                  value={seriesType}
                                  disabled={addControlsLocked}
                                  onChange={(event) =>
                                    setSeriesType(
                                      event.target.value as "standard" | "daily" | "anime"
                                    )
                                  }
                                >
                                  <option value="standard">
                                    {t("library.add.seriesType.standard")}
                                  </option>
                                  <option value="daily">{t("library.add.seriesType.daily")}</option>
                                  <option value="anime">{t("library.add.seriesType.anime")}</option>
                                </SelectInput>
                              </label>
                              {seriesTypeSuggestion && seriesType === seriesTypeSuggestion.type ? (
                                <p className="basis-full text-meta text-ink-3">
                                  {t(`library.add.seriesType.suggested.${seriesTypeSuggestion.reason}`)}
                                </p>
                              ) : null}
                            </>
                          )}
                          {domain === "movie" && (
                            <>
                              <label className="grid gap-1 text-meta">
                                <span className="text-ink-3">
                                  {t("movieAvailabilityControl.minimumAvailability")}
                                </span>
                                <SelectInput
                                  value={minimumAvailability}
                                  disabled={addControlsLocked}
                                  onChange={(event) =>
                                    setMinimumAvailability(event.target.value as MinimumAvailability)
                                  }
                                >
                                  {MINIMUM_AVAILABILITY_OPTIONS.map((option) => (
                                    <option key={option.value} value={option.value}>
                                      {option.label}
                                    </option>
                                  ))}
                                </SelectInput>
                              </label>
                              <p className="basis-full text-meta text-ink-3">
                                {addAvailabilityHint(minimumAvailability, picked?.date ?? null)}
                              </p>
                            </>
                          )}
                        </div>

                        <div className="mt-4 grid gap-2 border-t border-rule pt-3">
                          <label className="grid max-w-xl gap-1 text-meta">
                            <span className="text-ink-2">{t("library.add.profile.label")}</span>
                            <SelectInput
                              aria-label={t("library.add.profile.label")}
                              value={selectedProfileId}
                              disabled={
                                addControlsLocked || !referencesReady || requiresSetupReload
                              }
                              onChange={(event) => {
                                setSelectedProfileId(event.target.value);
                                setProfileTouched(true);
                                setProfilePreselected(false);
                                setReviewedSetup(false);
                              }}
                            >
                              <option value="">{t("library.add.profile.inherit")}</option>
                              {selectedProfileId && !selectedSummary && referencesReady && (
                                <option value={selectedProfileId}>
                                  {t("library.add.profile.unavailableOption")}
                                </option>
                              )}
                              {summaries.map((summary) => (
                                <option
                                  key={summary.profile.id}
                                  value={summary.profile.id}
                                  disabled={!summary.selectable}
                                >
                                  {summary.profile.name}
                                  {summary.selectable
                                    ? ""
                                    : ` · ${t("library.add.profile.unknown")}`}
                                </option>
                              ))}
                            </SelectInput>
                          </label>
                          {(() => {
                            // FE020: nearly full library folders — suggest a profile without 4K, and say why
                            const banner = lowSpaceBanner(profileSuggestion.data?.lowSpace, selectedProfileId);
                            if (!banner) return null;
                            return (
                              <div role="note" className="grid gap-1 border-l-4 border-warning bg-warning/10 px-3 py-2 text-meta">
                                <p>
                                  {banner.lighter
                                    ? t("lowSpace.suggest", { percent: banner.freePercent, name: banner.lighter.profileName })
                                    : t("lowSpace.noLighter", { percent: banner.freePercent })}
                                </p>
                                {banner.lighter &&
                                summaries.some((summary) => summary.profile.id === banner.lighter!.profileId && summary.selectable) ? (
                                  <span>
                                    <Button
                                      disabled={addControlsLocked || !referencesReady || requiresSetupReload}
                                      onClick={() => {
                                        setSelectedProfileId(banner.lighter!.profileId);
                                        setProfileTouched(true);
                                        setReviewedSetup(false);
                                      }}
                                    >
                                      {t("lowSpace.use", { name: banner.lighter.profileName })}
                                    </Button>
                                  </span>
                                ) : null}
                              </div>
                            );
                          })()}
                          {suggested && profileSuggestion.data ? (
                            <div className="grid gap-1 text-meta text-ink-3">
                              <p>
                                {profilePreselected && selectedProfileId === suggested.profileId
                                  ? `${t("insights.profile.preselected")}: `
                                  : null}
                                {t("insights.profile.suggested", {
                                  name: suggested.profileName,
                                  matches: suggested.matches,
                                  sample: suggested.sample,
                                  basis: profileSuggestionBasis(profileSuggestion.data.basis),
                                })}
                              </p>
                              {selectedProfileId !== suggested.profileId &&
                              summaries.some((summary) => summary.profile.id === suggested.profileId && summary.selectable) ? (
                                <span>
                                  <Button
                                    disabled={addControlsLocked || !referencesReady || requiresSetupReload}
                                    onClick={() => {
                                      setSelectedProfileId(suggested.profileId);
                                      setProfileTouched(true);
                                      setReviewedSetup(false);
                                    }}
                                  >
                                    {t("insights.profile.use")}
                                  </Button>
                                </span>
                              ) : null}
                              <p>{t("insights.profile.noLanguage")}</p>
                            </div>
                          ) : null}
                          {setupQueriesPending && (
                            <p role="status" className="text-meta text-ink-3">
                              {t("library.add.profile.loading")}
                            </p>
                          )}
                          {setupQueriesFailed && (
                            <p role="alert" className="text-meta text-warning">
                              {t("library.add.profile.loadFailed")}
                            </p>
                          )}
                          {referencesReady && summaries.length === 0 && (
                            <p className="text-meta text-ink-3">
                              {t("library.add.profile.none")}
                            </p>
                          )}
                          {summaries.some((summary) => !summary.selectable) && (
                            <ul
                              aria-label={t("library.add.profile.unavailableDiagnostics")}
                              className="grid gap-1 text-meta text-warning"
                            >
                              {summaries
                                .filter((summary) => !summary.selectable)
                                .map((summary) => (
                                  <li key={summary.profile.id}>
                                    <strong>{summary.profile.name}:</strong>{" "}
                                    {summary.diagnostics.join(" ")}
                                  </li>
                                ))}
                            </ul>
                          )}
                          {referencesReady && selectedProfileId && !selectedSummary && (
                            <p role="alert" className="text-meta text-warning">
                              {t("library.add.profile.unavailable")}
                            </p>
                          )}
                          {!selectedProfileId && (
                            <p className="text-meta text-ink-3">
                              {t("library.add.profile.inheritDescription")}
                            </p>
                          )}
                          {selectedProfileId && selectedSummary?.diagnostics.length ? (
                            <div role="alert" className="grid gap-1 text-meta text-warning">
                              <p>{t("library.add.profile.invalid")}</p>
                              <ul className="list-disc pl-5">
                                {selectedSummary.diagnostics.map((diagnostic) => (
                                  <li key={diagnostic}>{diagnostic}</li>
                                ))}
                              </ul>
                            </div>
                          ) : null}
                          {!selectedProfileId && defaultSummary?.diagnostics.length ? (
                            <div role="alert" className="grid gap-1 text-meta text-warning">
                              <p>{t("library.add.profile.invalid")}</p>
                              <ul className="list-disc pl-5">
                                {defaultSummary.diagnostics.map((diagnostic) => (
                                  <li key={diagnostic}>{diagnostic}</li>
                                ))}
                              </ul>
                            </div>
                          ) : null}
                          {(!selectedProfileId ? defaultSummary : selectedSummary)?.slots.map(
                            (slot) => {
                              const rawSlot = (!selectedProfileId ? defaultSummary : selectedSummary)?.profile.slots.find((candidate) => candidate.key === slot.key);
                              const plain = rawSlot
                                ? plainSlotLine(rawSlot, domain, qualityProfiles.data?.profiles ?? [], subtitleProfiles.data?.profiles ?? [])
                                : null;
                              const slotRoot = rawSlot ? targetRoot(rootFolders.data?.rootFolders ?? [], rawSlot.rootFolderId, domain) : undefined;
                              const space = rawSlot
                                ? plainSpaceEstimate(rawSlot, domain, qualityProfiles.data?.profiles ?? [], wantedEpisodeCount, slotRoot?.freeBytes)
                                : null;
                              return (
                              <div
                                key={slot.key}
                                className="grid gap-x-4 gap-y-1 rounded-control border border-rule bg-canvas px-3 py-2 text-meta sm:grid-cols-2 lg:grid-cols-4"
                              >
                                {plain ? (
                                  <p className="text-ui text-ink sm:col-span-2 lg:col-span-4">{plain}</p>
                                ) : null}
                                <strong className="text-ink">{slot.label}</strong>
                                <span>
                                  <span className="text-ink-3">
                                    {t("library.add.profile.quality")}:
                                    </span>{" "}
                                  {slot.quality}
                                </span>
                                <span>
                                  <span className="text-ink-3">
                                    {t("library.add.profile.root")}:
                                    </span>{" "}
                                  {slot.root}
                                </span>
                                <span>
                                  <span className="text-ink-3">
                                    {t("library.add.profile.subtitles")}:
                                    </span>{" "}
                                  {slot.subtitles}
                                </span>
                                {slotRoot ? (
                                  <span className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 sm:col-span-2 lg:col-span-4">
                                    <span className="min-w-0 break-all text-ink-2">
                                      {titleFolderPreview(slotRoot.label, confirmation.title, confirmation.year)}
                                    </span>
                                    <DiskSpaceBar freeBytes={slotRoot.freeBytes} totalBytes={slotRoot.totalBytes} />
                                    {/* FS056: the whole title's rough size against the free space here */}
                                    {space && (
                                      <span className={`basis-full text-meta ${space.fits === false ? "text-warning" : "text-ink-2"}`}>{space.text}</span>
                                    )}
                                    {/* FS059: the folder above carries a working title */}
                                    {isProvisionalTitle(confirmation.title) && (
                                      <span className="basis-full text-meta text-warning">{t("addContext.provisional")}</span>
                                    )}
                                  </span>
                                ) : null}
                              </div>
                              );
                            }
                          )}
                          {!selectedProfileId &&
                            !defaultSummary &&
                            referencesReady &&
                            summaries.length > 0 && (
                              <p className="text-meta text-ink-3">
                                {t("library.add.profile.noDefault")}
                              </p>
                            )}
                          {selectedProfileId && selectedSummary && !selectedSummary.selectable && (
                            <p className="text-meta text-warning">
                              {t("library.add.profile.invalid")}
                            </p>
                          )}
                          {reviewAfterReload && (
                            <label className="flex items-start gap-2 text-meta text-ink-2">
                              <input
                                type="checkbox"
                                checked={reviewedSetup}
                                disabled={addControlsLocked}
                                onChange={(event) => setReviewedSetup(event.target.checked)}
                                className="mt-0.5"
                              />
                              <span>{t("library.add.profile.reviewed")}</span>
                            </label>
                          )}
                          {requiresSetupReload || setupQueriesFailed ? (
                            <Button
                              variant="secondary"
                              onClick={() => void reloadSetups()}
                              disabled={addControlsLocked}
                              className="justify-self-start"
                            >
                              {retryLabel}
                            </Button>
                          ) : null}
                        </div>

                        <details
                          data-add-tags=""
                          open={tagsOpen || tagsNeedAttention}
                          onToggle={(event) => setTagsOpen(event.currentTarget.open)}
                          className="mt-4 border-t border-rule pt-3"
                        >
                        <summary className="flex min-h-10 cursor-pointer flex-wrap items-center gap-x-2 gap-y-1 rounded-control text-ui text-ink focus-visible:outline-2 focus-visible:outline-accent">
                          <span className="font-medium">{t("addTitle.moreOptions")}</span>
                          <span className="text-meta text-ink-3">
                            {selectedTagIds.length === 0
                              ? t("addTitle.tags.summaryNone")
                              : t("addTitle.tags.summaryCount", { count: selectedTagIds.length })}
                          </span>
                        </summary>
                        <section
                          aria-labelledby={`add-${domain}-tags-heading`}
                          className="mt-3 grid gap-3"
                        >
                          <div className="flex flex-wrap items-start justify-between gap-2">
                            <div>
                              <h4
                                id={`add-${domain}-tags-heading`}
                                className="text-sm font-medium text-ink"
                              >
                                {t("addTitle.tags.heading")}
                              </h4>
                              <p className="mt-1 max-w-2xl text-xs text-ink-3">
                                {t("addTitle.tags.description")}
                              </p>
                            </div>
                            {reviewedTagCatalog ? (
                              <p className="text-xs text-ink-3" aria-live="polite">
                                {t("addTitle.tags.selectionCount", {
                                  selected: selectedTagIds.length,
                                  total: catalogForControls?.catalog.length ?? 0,
                                })}
                              </p>
                            ) : null}
                          </div>

                          {tagCatalogQuery.isPending && !tagCatalogQuery.isError ? (
                            <p role="status" className="text-xs text-ink-3">
                              {t("addTitle.tags.loading")}
                            </p>
                          ) : null}

                          {tagCatalogQuery.isError ? (
                            <div
                              role="alert"
                              className="grid gap-2 border-l-4 border-danger bg-danger/10 p-3 text-sm"
                            >
                              <p>{t("addTitle.tags.loadFailed")}</p>
                              {tagCatalogQuery.error instanceof Error ? (
                                <p className="text-xs text-ink-2">
                                  {tagCatalogQuery.error.message}
                                </p>
                              ) : null}
                              <Button
                                type="button"
                                variant="secondary"
                                onClick={() => void reloadTagCatalog()}
                                disabled={addControlsLocked || tagCatalogQuery.isFetching}
                                className="justify-self-start"
                              >
                                {t("addTitle.tags.retry")}
                              </Button>
                            </div>
                          ) : null}

                          {tagCatalogNeedsReview ? (
                            <div
                              role="status"
                              aria-label={t("addTitle.tags.reviewPanel")}
                              className="grid gap-2 border-l-4 border-warning bg-warning/10 p-3 text-sm"
                            >
                              <p>{t("addTitle.tags.catalogChanged")}</p>
                              {tagCatalogDiff ? (
                                <ul className="grid gap-1 text-xs text-ink-2">
                                  {tagCatalogDiff.added.map((tag) => (
                                    <li key={`added-${tag.id}`}>
                                      {t("addTitle.tags.added", { label: tag.label })}
                                    </li>
                                  ))}
                                  {tagCatalogDiff.removed.map((tag) => (
                                    <li key={`removed-${tag.id}`}>
                                      {t("addTitle.tags.removed", { label: tag.label })}
                                    </li>
                                  ))}
                                  {tagCatalogDiff.renamed.map((tag) => (
                                    <li key={`renamed-${tag.id}`}>
                                      {t("addTitle.tags.renamed", {
                                        before: tag.before,
                                        after: tag.after,
                                      })}
                                    </li>
                                  ))}
                                  {tagCatalogDiff.added.length === 0 &&
                                  tagCatalogDiff.removed.length === 0 &&
                                  tagCatalogDiff.renamed.length === 0 ? (
                                    <li>{t("addTitle.tags.noCatalogChanges")}</li>
                                  ) : null}
                                </ul>
                              ) : null}
                              {tagCatalogReviewRequired && !tagCatalogReloaded ? (
                                <Button
                                  type="button"
                                  variant="secondary"
                                  onClick={() => void reloadTagCatalog()}
                                  disabled={addControlsLocked || tagCatalogQuery.isFetching}
                                  className="justify-self-start"
                                >
                                  {t("addTitle.tags.reload")}
                                </Button>
                              ) : null}
                              <Button
                                type="button"
                                variant="secondary"
                                onClick={reviewTagCatalog}
                                disabled={
                                  add.isPending ||
                                  !tagCatalogReadyForReview ||
                                  tagCatalogQuery.isFetching
                                }
                                className="justify-self-start"
                              >
                                {t("addTitle.tags.reviewCurrent")}
                              </Button>
                            </div>
                          ) : null}

                          {catalogForControls && !tagCatalogQuery.isError ? (
                            <>
                              <div className="flex flex-wrap items-end gap-2">
                                <label className="grid min-w-0 flex-1 gap-1 text-xs">
                                  <span>{t("addTitle.tags.search")}</span>
                                  <input
                                    type="search"
                                    aria-label={t("addTitle.tags.search")}
                                    value={tagSearch}
                                    onChange={(event) => setTagSearch(event.target.value)}
                                    disabled={
                                      add.isPending ||
                                      tagCatalogNeedsReview ||
                                      tagCatalogQuery.isFetching
                                    }
                                    className="min-h-10 w-full min-w-0 rounded-control border border-rule-strong bg-canvas px-3 py-2 text-sm outline-none focus-visible:ring-2 focus-visible:ring-accent disabled:opacity-60"
                                  />
                                </label>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  onClick={() => setSelectedTagIds([])}
                                  disabled={
                                    addControlsLocked ||
                                    selectedTagIds.length === 0 ||
                                    tagCatalogNeedsReview ||
                                    tagCatalogQuery.isFetching
                                  }
                                >
                                  {t("addTitle.tags.clear")}
                                </Button>
                              </div>
                              <fieldset
                                aria-label={t("addTitle.tags.catalog")}
                                className="max-h-48 min-w-0 overflow-y-auto rounded-control border border-rule bg-shell p-2"
                              >
                                <legend className="sr-only">{t("addTitle.tags.catalog")}</legend>
                                {filteredTags.length > 0 ? (
                                  // VI062: tags read as chips; a chosen tag is filled, and each stays a real checkbox
                                  <div className="flex flex-wrap gap-1.5">
                                    {filteredTags.map((tag) => (
                                      <label
                                        key={tag.id}
                                        className="inline-flex min-h-11 min-w-0 max-w-full cursor-pointer items-center gap-1.5 rounded-full border border-rule px-3 text-ui text-ink-2 hover:bg-canvas has-[:checked]:border-accent has-[:checked]:bg-accent-muted has-[:checked]:text-ink has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-accent sm:min-h-8"
                                      >
                                        <input
                                          className="h-3.5 w-3.5 shrink-0 accent-[var(--color-accent)] outline-none"
                                          type="checkbox"
                                          checked={selectedTagIds.includes(tag.id)}
                                          disabled={
                                            addControlsLocked ||
                                            tagCatalogNeedsReview ||
                                            tagCatalogQuery.isFetching
                                          }
                                          onChange={(event) =>
                                            setSelectedTagIds((current) =>
                                              event.target.checked
                                                ? [...new Set([...current, tag.id])].sort(
                                                    (left, right) => left - right
                                                  )
                                                : current.filter((id) => id !== tag.id)
                                            )
                                          }
                                        />
                                        <span className="min-w-0 break-words">{tag.label}</span>
                                      </label>
                                    ))}
                                  </div>
                                ) : (
                                  <p className="px-2 py-3 text-xs text-ink-3">
                                    {t("addTitle.tags.noMatches")}
                                  </p>
                                )}
                              </fieldset>
                            </>
                          ) : null}

                          {missingSelectedTagIds.length > 0 ? (
                            <div className="grid gap-2 rounded-control border border-warning bg-warning/10 p-3 text-xs">
                              <p>{t("addTitle.tags.unavailableHint")}</p>
                              <ul className="grid gap-2">
                                {missingSelectedTagIds.map((id) => {
                                  const label = tagLabels.get(id) ?? `#${id}`;
                                  return (
                                    <li
                                      key={id}
                                      className="flex flex-wrap items-center justify-between gap-2"
                                    >
                                      <span>{t("addTitle.tags.unavailable", { label })}</span>
                                      <Button
                                        type="button"
                                        variant="secondary"
                                        disabled={
                                          addControlsLocked ||
                                          tagCatalogNeedsReview ||
                                          tagCatalogQuery.isFetching
                                        }
                                        onClick={() =>
                                          setSelectedTagIds((current) =>
                                            current.filter((selectedId) => selectedId !== id)
                                          )
                                        }
                                      >
                                        {t("addTitle.tags.removeUnavailable", { label })}
                                      </Button>
                                    </li>
                                  );
                                })}
                              </ul>
                            </div>
                          ) : null}

                          <div
                            aria-label={t("addTitle.tags.finalReview")}
                            className="rounded-control border border-rule bg-raised/40 px-3 py-2 text-xs"
                          >
                            <h5 className="font-medium text-ink">
                              {t("addTitle.tags.finalReview")}
                            </h5>
                            {reviewedTagCatalog ? (
                              selectedTagIds.length > 0 ? (
                                <ul className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-ink-2">
                                  {selectedTagIds.map((id) => (
                                    <li key={id}>
                                      {missingSelectedTagIds.includes(id)
                                        ? t("addTitle.tags.unavailableId", { id })
                                        : (tagLabels.get(id) ??
                                          t("addTitle.tags.unavailableId", { id }))}
                                    </li>
                                  ))}
                                </ul>
                              ) : (
                                <p className="mt-1 text-ink-3">{t("addTitle.tags.noneSelected")}</p>
                              )
                            ) : (
                              <p className="mt-1 text-ink-3">
                                {t("addTitle.tags.finalReviewUnavailable")}
                              </p>
                            )}
                          </div>
                        </section>
                        </details>

                        {picked && !manualEntry
                          ? (() => {
                              const evidence = (
                                readCurrent() &&
                                folderEvidence.isSuccess &&
                                !folderEvidence.isFetching
                                  ? folderEvidence.data
                                  : undefined
                              ) as
                                | {
                                    state?: string;
                                    domain?: string;
                                    tmdbId?: string | null;
                                    title?: string;
                                    year?: number | null;
                                    fileEvidence?: { state?: string };
                                    workbenchHandoff?: {
                                      eligible?: boolean;
                                      rootId?: string | null;
                                      relativeFolder?: string | null;
                                    };
                                  }
                                | undefined;
                              const videoObserved =
                                evidence?.state === "known" &&
                                evidence.fileEvidence?.state === "contains_video";
                              const identity = {
                                domain,
                                tmdbId: picked.tmdbId,
                                title: picked.title,
                                year: picked.year ?? null,
                              };
                              const handoff =
                                evidence?.workbenchHandoff?.eligible &&
                                evidence.workbenchHandoff.rootId &&
                                evidence.workbenchHandoff.relativeFolder
                                  ? createAddFolderHandoff({
                                      rootId: evidence.workbenchHandoff.rootId,
                                      relativeFolder: evidence.workbenchHandoff.relativeFolder,
                                      identity,
                                      evidenceIdentity: {
                                        domain: evidence.domain as "movie" | "series",
                                        tmdbId: evidence.tmdbId as string,
                                        title: evidence.title as string,
                                        year: evidence.year as number | null,
                                      },
                                    })
                                  : null;
                              return (
                                <section
                                  className="grid gap-2 rounded-control border border-warning bg-warning/10 p-3"
                                  aria-label={t("addTitleFlow.existingFolderEvidence")}
                                >
                                  <p className="text-meta">
                                    {folderEvidence.isPending
                                      ? t("addTitleFlow.checkingExistingFolder")
                                      : videoObserved
                                        ? t("addTitleFlow.videoFilesObserved")
                                        : evidence?.state === "missing"
                                          ? t("addTitleFlow.folderMissing")
                                          : evidence?.state === "known"
                                            ? t("addTitleFlow.noVideoFilesObserved")
                                            : t("addTitleFlow.folderEvidenceUnknown")}
                                  </p>
                                  {videoObserved ? (
                                    <p className="text-meta text-warning">
                                      {t("addTitleFlow.existingFilesWarning")}
                                    </p>
                                  ) : null}
                                  {folderEvidence.isError ? (
                                    <Button
                                      type="button"
                                      variant="secondary"
                                      onClick={() => void folderEvidence.refetch()}
                                    >
                                      {t("common.retry")}
                                    </Button>
                                  ) : null}
                                  {videoObserved && handoff ? (
                                    <Button
                                      type="button"
                                      variant="secondary"
                                      disabled={!canSubmit}
                                      onClick={() =>
                                        submitTitle(
                                          {
                                            title: picked.title,
                                            ...(picked.year !== null ? { year: picked.year } : {}),
                                            tmdbId: picked.tmdbId,
                                          },
                                          false,
                                          {
                                            handoff,
                                            identity,
                                            rootId: handoff.importRoot,
                                            relativeFolder: handoff.importFolder,
                                          }
                                        )
                                      }
                                    >
                                      {t("addTitleFlow.importExistingFiles")}
                                    </Button>
                                  ) : null}
                                </section>
                              );
                            })()
                          : null}

                        {pendingAddRefresh ? (
                          <div
                            role={addRefreshFailed ? "alert" : "status"}
                            className="mt-3 grid gap-2 border-l-4 border-warning bg-warning/10 px-3 py-2 text-sm"
                          >
                            <p>
                              {pendingAddRefresh.searchAfterAdd &&
                              pendingAddRefresh.searchOutcome === null
                                ? t("library.add.searchingAfterAdd")
                                : addRefreshFailed
                                  ? t("addTitle.tags.refreshFailed")
                                  : t("addTitle.tags.refreshing")}
                            </p>
                            {pendingAddRefresh.searchOutcome &&
                            pendingAddRefresh.searchOutcome.status !== "not_requested" ? (
                              <p>{searchOutcomeText(pendingAddRefresh.searchOutcome)}</p>
                            ) : null}
                            {pendingAddRefresh.tagsOutcome === "unknown" ? (
                              <p>{t("addTitle.tags.outcomeUnknown")}</p>
                            ) : null}
                            {addRefreshFailed ? (
                              <Button
                                type="button"
                                variant="secondary"
                                disabled={refreshingAdd || add.isPending}
                                onClick={() => void refreshConfirmedAdd(pendingAddRefresh)}
                                className="justify-self-start"
                              >
                                {t("addTitle.tags.retryRefresh")}
                              </Button>
                            ) : null}
                          </div>
                        ) : null}

                        {permissionMessage && (
                          <p
                            role="status"
                            className="mt-3 border-l-4 border-warning bg-warning/10 px-3 py-2 text-meta text-warning"
                          >
                            {permissionMessage}
                          </p>
                        )}
                        {error && !addRefreshFailed && (
                          <p role="alert" className="mt-3 text-sm text-danger">
                            {error}
                          </p>
                        )}
                        {/* Stays at the bottom of the window, so the main action is visible however long the setup is. */}
                        <div className="sticky bottom-0 z-10 mt-3 flex flex-wrap items-center justify-end gap-2 border-t border-rule frosted bg-overlay/95 py-3 [--frost:blur(8px)] [--frost-solid:var(--color-overlay)]">
                          <Button
                            variant="ghost"
                            onClick={() => {
                              if (addControlsLocked) return;
                              setPicked(null);
                              setManualEntry(null);
                            }}
                            disabled={addControlsLocked}
                          >
                            {t("common.cancel")}
                          </Button>
                          <Button
                            // FS060: Add & Search leads, except for a title that is not out yet
                            variant={notOutYet(picked?.date) ? "primary" : "secondary"}
                            onClick={() =>
                              submitTitle(
                                {
                                  title: confirmation.title,
                                  ...(confirmation.year !== undefined
                                    ? { year: confirmation.year }
                                    : {}),
                                  ...(picked ? { tmdbId: picked.tmdbId } : {}),
                                },
                                false
                              )
                            }
                            disabled={!canSubmit}
                          >
                            {add.isPending ? t("library.add.working") : t("library.add.addOnly")}
                          </Button>
                          {
                            <Button
                              variant={notOutYet(picked?.date) ? "secondary" : "primary"}
                              className="inline-flex items-center gap-2"
                              onClick={() =>
                                submitTitle(
                                  {
                                    title: confirmation.title,
                                    ...(confirmation.year !== undefined
                                      ? { year: confirmation.year }
                                      : {}),
                                    ...(picked ? { tmdbId: picked.tmdbId } : {}),
                                  },
                                  true
                                )
                              }
                              disabled={!canSubmit}
                            >
                              <UiIcon name="search" className="text-title" />
                              {add.isPending
                                ? t("library.add.working")
                                : t("library.add.addAndSearch")}
                            </Button>
                          }
                        </div>
                      </div>
                    </div>
                  </section>
                )}
              </div>
            </div>
          </section>
        </div>
      )}
    </>
  );
}
