import { failureText } from "../lib/connection.js";
import { detailLoadState } from "../lib/detail-load-state.js";
import { MusicPlayCountCoverage } from "../components/MusicPlayCountCoverage.js";
import { applicationReason } from "../i18n/application-message.js";
import type { DetailActivity } from "@mediarr/contracts";
import { hasActiveDetail, pollWhileActive } from "../lib/polling.js";
import { LibraryDeletion } from "../components/LibraryDeletion.js";
import { RepresentationUnitLifecycle } from "../components/RepresentationUnitLifecycle.js";
import { ArtistCatalogPanel } from "../components/ArtistCatalogPanel.js";
import { ArtistAlbumUpgradeStatus } from "../components/ArtistAlbumUpgradeStatus.js";
import { AlbumTracksPanel } from "../components/AlbumTracksPanel.js";
import {
  EditMusicQualityPolicy,
  EditMusicArtistQualityPolicy,
} from "../components/EditMusicQualityPolicy.js";
import { MediaHistory } from "../components/MediaHistory.js";
import { albumRowFacts } from "../lib/music-album-facts.js";
import { MusicFileAssignments } from "../components/MusicFileAssignments.js";
import { MusicRepresentationReadiness } from "../components/MusicRepresentationReadiness.js";
import { EditLibraryMetadata } from "../components/EditLibraryMetadata.js";
import { EditMusicArtistName } from "../components/EditMusicArtistName.js";
import { RefreshMusicMetadata } from "../components/RefreshMusicMetadata.js";
import { PreviewRename } from "../components/PreviewRename.js";
import { MusicAlbumRetag } from "../components/MusicAlbumRetag.js";
import { UiIcon } from "../components/UiIcon.js";
import { RelatedMedia } from "../components/RelatedMedia.js";
import { SizeSort, useSizeSort } from "../components/SizeSort.js";
import { useSession } from "../auth.js";
import { Fragment, useEffect, useRef, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useParams } from "@tanstack/react-router";
import { api, ApiRequestError } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import { CoverLightboxButton } from "../components/CoverLightbox.js";
import { ArtistProfilePanel } from "../components/ArtistProfilePanel.js";
import { musicReleaseDateLabel } from "../lib/music-release-date.js";
import { sortBySize } from "../lib/size-sort.js";
import { artistReleaseVisibility } from "../lib/artist-release-visibility.js";
import { missingFollowedAlbums } from "../lib/music-album-presence.js";
import { formatBytes } from "../lib/format.js";
import {
  albumCoverSubtitle,
  albumPhoneViewClasses,
  readArtistAlbumPhoneView,
  albumViewStorage as safeStorage,
  writeArtistAlbumPhoneView,
  type ArtistAlbumPhoneView,
} from "../lib/album-cover-grid.js";
import { artistReleaseSections, releaseSectionLabelKey } from "../lib/artist-release-sections.js";
import { editionFileMatches } from "../lib/music-edition-match.js";
import {
  createAlbumMonitoringChange,
  createArtistMonitoringChange,
  musicMonitoringAccess,
  resolveMusicAlbumMonitoring,
  resolveMusicArtistMonitoring,
} from "../lib/music-monitoring.js";
import {
  createMusicSortNameChange,
  musicSortNameAccess,
  resolveMusicSortName,
} from "../lib/music-sort-name.js";
import { discographyComplete, musicBrainzArtistUrl, suggestSortName } from "../lib/music-artist-links.js";
import {
  Breadcrumb,
  Button,
  DetailHero,
  EmptyState,
  QueryErrorState,
  PosterThumb,
  PosterCard,
  StateChip,
} from "../components/ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";

function AlbumHistoryPanel({
  albumId,
  title,
  onClose,
}: {
  albumId: string;
  title: string;
  onClose: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    panel.current?.focus({ preventScroll: true });
    panel.current?.scrollIntoView({ block: "start", behavior: "instant" });
  }, [albumId]);
  return (
    <div
      id={`album-history-${albumId}`}
      ref={panel}
      role="region"
      aria-label={t("artistDetailPage.historyFor", { title })}
      tabIndex={-1}
      className="mt-5 min-w-0 scroll-mt-20 border-t border-rule pt-3 outline-none focus-visible:ring-2 focus-visible:ring-accent"
    >
      <div className="flex items-start justify-between gap-3">
        <h2 className="min-w-0 break-words text-base font-semibold">{title}</h2>
        <Button
          variant="ghost"
          title={t("artistDetailPage.closeAlbumHistory")}
          aria-label={t("artistDetailPage.closeAlbumHistory")}
          onClick={onClose}
        >
          <UiIcon name="close" />
        </Button>
      </div>
      <MediaHistory resourceRef={`album:${albumId}`} sentences />
    </div>
  );
}

interface Detail {
  activity?: DetailActivity;
  artist: {
    identityId: string;
    name: string;
    sortName?: unknown;
    monitored: unknown;
    monitoring?: unknown;
    posterUrl: string | null;
    musicbrainzId: string | null;
    addedAt: string;
    sizeBytes?: number | null;
  };
  albums: {
    identityId: string;
    title: string;
    releaseYear: number | null;
    firstReleaseDate?: unknown;
    albumType: string;
    monitored: unknown;
    monitoring?: unknown;
    trackCount: number;
    /** Unique tracks with at least one file-record link across all editions; not physical availability. */
    fileCount: number;
    defaultTrackCount?: unknown;
    presentDefaultTrackCount?: unknown;
    posterUrl?: string | null;
    sizeBytes?: number | null;
    /** OM011: default-edition length and disc count; absent on older servers. */
    durationSeconds?: unknown;
    discCount?: unknown;
    /** OM010: format badge; absent on older servers. */
    quality?: { label: string | null; mixed: boolean } | null;
  }[];
}
interface Releases {
  currentReleaseMbid: string | null;
  locked: boolean;
  releases: {
    releaseMbid: string;
    title: string;
    date: string | null;
    country: string | null;
    status: string | null;
    formats: string[];
    discCount: number;
    trackCount: number;
    disambiguation: string | null;
    current: boolean;
  }[];
}

type ArtistMonitoringChange = NonNullable<ReturnType<typeof createArtistMonitoringChange>>;
type AlbumMonitoringChange = NonNullable<ReturnType<typeof createAlbumMonitoringChange>>;
type MusicSortNameChange = NonNullable<ReturnType<typeof createMusicSortNameChange>>;

interface SortNameWriteResult {
  ok: unknown;
  sortName: unknown;
}

interface SortNameMutationInput {
  change: MusicSortNameChange;
  draft: string;
}

interface MonitoringWriteResult {
  ok: unknown;
  monitored: unknown;
  monitoring: unknown;
}

function monitoringAccessMessage(reason: string): string {
  switch (reason) {
    case "session-unknown":
      return t("artistDetailPage.accountPermissionsCouldNotBe");
    case "observe-unknown":
      return t("artistDetailPage.runtimeObserveStateCouldNot");
    case "observe-active":
      return t("artistDetailPage.observeModeIsActiveMusic");
    case "detail-unknown":
      return t("artistDetailPage.artistDetailIsRefreshingMusic");
    case "monitoring-unknown":
      return t("artistDetailPage.monitoringStateIsUnavailableOr");
    default:
      return t("artistDetailPage.administratorAccessIsRequiredTo");
  }
}

function sortNameAccessMessage(reason: string): string {
  switch (reason) {
    case "session-unknown":
      return t("artistDetailPage.accountPermissionsCouldNotBe2");
    case "observe-unknown":
      return t("artistDetailPage.runtimeObserveStateCouldNot2");
    case "observe-active":
      return t("artistDetailPage.observeModeIsActiveMusic2");
    case "detail-unknown":
      return t("artistDetailPage.artistDetailIsRefreshingSort");
    case "sort-name-unknown":
      return t("artistDetailPage.sortNameIsUnavailableOr");
    default:
      return t("artistDetailPage.administratorAccessIsRequiredTo2");
  }
}

function messageFor(cause: unknown): string {
  return cause instanceof ApiRequestError
    ? cause.message
    : cause instanceof Error
      ? cause.message
      : t("common.error");
}

function EditionChooser({
  albumId,
  fileCount,
  disabled,
  onDone,
}: {
  albumId: string;
  /** OM005: album tracks that already have a file; the evidence an edition is matched against */
  fileCount: number;
  disabled: boolean;
  onDone: (text: string, tone: "info" | "danger") => void;
}) {
  const qc = useQueryClient();
  const releases = useQuery({
    queryKey: ["album-releases", albumId],
    queryFn: () => api<Releases>(`/music/albums/${albumId}/releases`),
  });
  const choose = useMutation({
    mutationFn: (releaseMbid: string) =>
      api<{ ok: boolean; reason?: string; edition?: string; tracks?: number }>(
        `/music/albums/${albumId}/release`,
        { method: "POST", body: JSON.stringify({ releaseMbid }) }
      ),
    onSuccess: (result) => {
      onDone(
        result.ok
          ? t("music.album.editions.done", {
              edition: result.edition ?? "",
              tracks: result.tracks ?? 0,
            })
          : t("music.album.editions.refused", { reason: applicationReason(result) ?? "" }),
        result.ok ? "info" : "danger"
      );
      void qc.invalidateQueries({ queryKey: ["album-releases", albumId] });
      void qc.invalidateQueries({ queryKey: ["artist"] });
      void qc.invalidateQueries({ queryKey: ["media-history", `album:${albumId}`] });
    },
    onError: (error) => onDone(messageFor(error), "danger"),
  });
  if (releases.isPending)
    return <p className="px-3 py-2 text-meta text-ink-3">{t("music.album.editions.loading")}</p>;
  if (releases.isError)
    return <QueryErrorState error={releases.error} onRetry={() => void releases.refetch()} />;
  if (releases.data.releases.length === 0)
    return <p className="px-3 py-2 text-meta text-ink-3">{t("music.album.editions.none")}</p>;
  const matches = editionFileMatches(releases.data.releases, fileCount);
  return (
    <div>
      <p className="sticky left-0 mb-2 max-w-[calc(100vw-4rem)] text-meta text-ink-3">
        {fileCount > 0
          ? t("music.album.editions.matchBasis", { count: fileCount })
          : t("music.album.editions.matchNoFiles")}
      </p>
      {releases.data.locked && (
        <p className="sticky left-0 mb-2 max-w-[calc(100vw-4rem)] break-words border-l-2 border-warning bg-warning/5 px-3 py-2 text-meta text-ink">
          {t("music.album.editions.locked")}
        </p>
      )}
      <table className="w-full min-w-[860px] border-collapse text-meta">
        <thead>
          <tr className="border-b border-rule text-label uppercase tracking-label text-ink-3">
            <th className="w-28 py-1.5 pr-3 text-left font-medium">{t("artistDetailPage.date")}</th>
            <th className="w-20 py-1.5 pr-3 text-left font-medium">{t("artistDetailPage.country")}</th>
            <th className="py-1.5 pr-3 text-left font-medium">{t("artistDetailPage.format")}</th>
            <th className="w-24 py-1.5 pr-3 text-right font-medium">{t("artistDetailPage.tracks")}</th>
            <th className="w-40 py-1.5 pr-3 text-left font-medium">{t("music.album.editions.matchColumn")}</th>
            <th className="w-24 py-1.5 text-right font-medium">{t("artistDetailPage.edition")}</th>
          </tr>
        </thead>
        <tbody>
          {releases.data.releases.map((release) => (
            <tr
              key={release.releaseMbid}
              className="border-b border-rule align-middle hover:bg-interactive/30"
            >
              <td className="py-1.5 pr-3 text-meta text-ink-3">
                {release.date ?? "—"}
              </td>
              <td className="py-1.5 pr-3 text-meta text-ink-3">
                {release.country ?? "—"}
              </td>
              <td className="py-1.5 pr-3 text-ink-2">
                {release.formats.join(" + ") || "—"}
                {release.disambiguation ? ` · ${release.disambiguation}` : ""}
              </td>
              <td className="py-1.5 pr-3 text-right text-meta text-ink-2">
                {release.trackCount}
                {release.discCount > 1 ? t("artistDetailPage.discs", { discCount: release.discCount }) : ""}
              </td>
              <td className="py-1.5 pr-3">
                {matches.get(release.releaseMbid) === "exact" ? (
                  <StateChip tone="success">{t("music.album.editions.matchExact")}</StateChip>
                ) : matches.get(release.releaseMbid) === "closest" ? (
                  <StateChip tone="info">{t("music.album.editions.matchClosest", { count: fileCount, tracks: release.trackCount })}</StateChip>
                ) : (
                  <span className="text-ink-3">—</span>
                )}
              </td>
              <td className="py-1.5 text-right">
                {release.current ? (
                  <StateChip tone="success">{t("music.album.editions.current")}</StateChip>
                ) : (
                  <Button
                    variant="secondary"
                    disabled={disabled || releases.data.locked || choose.isPending}
                    onClick={() => choose.mutate(release.releaseMbid)}
                  >
                    {t("music.album.editions.use")}
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

export function ArtistDetailPage() {
  const session = useSession();
  const mode = useObserveMode();
  const { id } = useParams({ from: "/music/artists/$id" });
  const [sizeOrder, setSizeOrder] = useSizeSort("mediarr.music.artist-albums.size-sort");
  const [releaseFilter, setReleaseFilter] = useState({ artistId: id, includeUnfollowed: false });
  const includeUnfollowed = releaseFilter.artistId === id && releaseFilter.includeUnfollowed;
  // A release whose monitoring the operator changed here stays in place (focus, undo, conflict
  // re-review) until the page is left, even when the change makes it an unfollowed release.
  const [touchedAlbums, setTouchedAlbums] = useState<{ artistId: string; ids: readonly string[] }>({ artistId: id, ids: [] });
  const qc = useQueryClient();
  const detail = useQuery({
    queryKey: ["artist", id],
    queryFn: ({ signal }) => api<Detail>(`/music/artists/${id}`, { signal }),
    // W11: fast only while the server reports work in flight for the artist or its albums.
    refetchInterval: pollWhileActive(hasActiveDetail, 15_000),
  });
  const metadataParent = useRef({ id, detail });
  metadataParent.current = { id, detail };
  const [notice, setNotice] = useState<{ tone: "info" | "danger"; text: string } | null>(null);
  const [artistNamePending, setArtistNamePending] = useState(false);
  const [sortNameEditorOpen, setSortNameEditorOpen] = useState(false);
  const [mbidCopied, setMbidCopied] = useState(false);
  const [sortNameDraft, setSortNameDraft] = useState("");
  const [preserveSortNameDraftDuringRefresh, setPreserveSortNameDraftDuringRefresh] =
    useState(false);
  const artistSortName = detail.data ? resolveMusicSortName(detail.data.artist.sortName) : null;
  const artistMonitoring = detail.data
    ? resolveMusicArtistMonitoring(detail.data.artist.monitored, detail.data.artist.monitoring)
    : null;
  const albumMonitoringById = new Map(
    (detail.data?.albums ?? []).map((album) => [
      album.identityId,
      resolveMusicAlbumMonitoring(
        album.monitored,
        album.monitoring,
        artistMonitoring?.stored ?? null
      ),
    ])
  );
  const sessionReady = session.isSuccess && !session.isError && !session.isFetching;
  const observeReady = mode.isSuccess && !mode.isError && !mode.isStale;
  const detailReady = detail.isSuccess && !detail.isError && !detail.isFetching;
  const mutationsDisabled =
    !sessionReady ||
    session.data?.user.role !== "admin" ||
    !observeReady ||
    mode.data?.observe !== false;
  const artistMonitoringAccess = musicMonitoringAccess({
    sessionReady,
    isAdmin: session.data?.user.role === "admin",
    observeReady,
    observe: mode.data?.observe,
    detailReady,
    monitoringKnown: artistMonitoring !== null,
  });
  const sortNameAccess = musicSortNameAccess({
    sessionReady,
    isAdmin: session.data?.user.role === "admin",
    observeReady,
    observe: mode.data?.observe,
    detailReady,
    sortNameKnown: artistSortName !== null,
  });
  const sortNameAccessReason = sortNameAccess.allowed ? null : sortNameAccess.reason;
  useEffect(() => {
    const preservingConflictReview =
      preserveSortNameDraftDuringRefresh && sortNameAccessReason === "detail-unknown";
    const preservingDraftDuringBackgroundRefresh =
      sortNameAccessReason === "detail-unknown" &&
      detail.isFetching &&
      detail.data !== undefined &&
      !detail.isError;
    if (
      sortNameAccess.allowed ||
      preservingConflictReview ||
      preservingDraftDuringBackgroundRefresh
    )
      return;
    setSortNameEditorOpen(false);
    setSortNameDraft("");
  }, [
    detail.data,
    detail.isError,
    detail.isFetching,
    preserveSortNameDraftDuringRefresh,
    sortNameAccess.allowed,
    sortNameAccessReason,
  ]);
  // VI052: live and compilation rows stay folded until opened
  const [openSections, setOpenSections] = useState<string[]>([]);
  const [phoneView, setPhoneView] = useState<ArtistAlbumPhoneView>(() =>
    readArtistAlbumPhoneView(safeStorage())
  );
  const choosePhoneView = (view: ArtistAlbumPhoneView) => {
    setPhoneView(view);
    writeArtistAlbumPhoneView(safeStorage(), view);
  };
  const [openPanel, setOpenPanel] = useState<{
    albumId: string;
    kind: "edition" | "tracks" | "history";
  } | null>(null);
  const [filesAlbum, setFilesAlbum] = useState<{ id: string; title: string } | null>(null);
  const [renameAlbum, setRenameAlbum] = useState<{
    id: string;
    title: string;
    artistId: string;
  } | null>(null);
  const [retagAlbum, setRetagAlbum] = useState<{ id: string; title: string } | null>(null);
  useEffect(() => {
    setReleaseFilter({ artistId: id, includeUnfollowed: false });
    setTouchedAlbums({ artistId: id, ids: [] });
    setOpenPanel(null);
    setFilesAlbum(null);
    setRenameAlbum(null);
    setRetagAlbum(null);
  }, [id]);
  const refreshAfterMonitoring = async () => {
    const [refreshed] = await Promise.all([
      detail.refetch(),
      qc.invalidateQueries({ queryKey: ["music"] }),
      qc.invalidateQueries({ queryKey: ["wanted"] }),
    ]);
    return !refreshed.isError;
  };
  const refreshAfterMonitoringError = async (error: unknown) => {
    const refreshed = await refreshAfterMonitoring();
    const conflict = error instanceof ApiRequestError && error.status === 409;
    setNotice({
      tone: "danger",
      text: !refreshed
        ? t("artistDetailPage.theMonitoringChangeFailedAnd")
        : conflict
          ? t("artistDetailPage.monitoringChangedElsewhereTheLatest")
          : t("artistDetailPage.theMonitoringChangeFailedThe", { messageFor: messageFor(error) }),
    });
  };
  const refreshAfterSortName = async () => {
    const [refreshed] = await Promise.all([
      detail.refetch(),
      qc.invalidateQueries({ queryKey: ["music"] }),
    ]);
    return !refreshed.isError;
  };
  const refreshAfterSortNameError = async (error: unknown) => {
    setPreserveSortNameDraftDuringRefresh(true);
    const refreshed = await refreshAfterSortName();
    setPreserveSortNameDraftDuringRefresh(false);
    const conflict = error instanceof ApiRequestError && error.status === 409;
    if (!refreshed) {
      setSortNameEditorOpen(false);
      setSortNameDraft("");
      setNotice({
        tone: "danger",
        text: t("artistDetailPage.theSortNameSaveFailed"),
      });
      return;
    }
    setNotice({
      tone: "danger",
      text: conflict
        ? t("artistDetailPage.sortNameChangedElsewhereThe")
        : t("artistDetailPage.sortNameWasNotSaved", { messageFor: messageFor(error) }),
    });
  };
  const artistMonitor = useMutation({
    mutationFn: (change: ArtistMonitoringChange) => {
      const current = qc.getQueryData<Detail>(["artist", id]);
      const currentView = current
        ? resolveMusicArtistMonitoring(current.artist.monitored, current.artist.monitoring)
        : null;
      if (
        !currentView ||
        currentView.stored !== change.expectedMonitored ||
        currentView.stored === change.monitored
      ) {
        throw new Error(
          t("artistDetailPage.artistMonitoringChangedSinceThis")
        );
      }
      return api<MonitoringWriteResult>(`/music/artists/${id}`, {
        method: "PATCH",
        body: JSON.stringify(change),
      });
    },
    onSuccess: async (result, change) => {
      const saved = resolveMusicArtistMonitoring(result.monitored, result.monitoring);
      if (result.ok !== true || !saved || saved.stored !== change.monitored) {
        const refreshed = await detail.refetch();
        setNotice({
          tone: "danger",
          text: refreshed.isError
            ? t("artistDetailPage.theSaveResponseWasInvalid")
            : t("artistDetailPage.theSaveResponseWasInvalid2"),
        });
        return;
      }
      const refreshed = await refreshAfterMonitoring();
      setNotice({
        tone: refreshed ? "info" : "danger",
        text: refreshed
          ? t("artistDetailPage.artistMonitoringSavedCurrentArtist")
          : t("artistDetailPage.artistMonitoringWasSavedBut"),
      });
    },
    onError: refreshAfterMonitoringError,
  });
  const albumMonitor = useMutation({
    mutationFn: (input: AlbumMonitoringChange & { albumId: string }) => {
      const current = qc.getQueryData<Detail>(["artist", id]);
      const currentArtist = current
        ? resolveMusicArtistMonitoring(current.artist.monitored, current.artist.monitoring)
        : null;
      const currentAlbum = current?.albums.find((item) => item.identityId === input.albumId);
      const currentView =
        currentArtist && currentAlbum
          ? resolveMusicAlbumMonitoring(
              currentAlbum.monitored,
              currentAlbum.monitoring,
              currentArtist.stored
            )
          : null;
      if (
        !currentView ||
        !current ||
        !currentArtist ||
        current.artist.identityId !== input.expectedArtistId ||
        currentView.stored !== input.expectedMonitored ||
        currentView.artist !== input.expectedArtistMonitored ||
        currentView.stored === input.monitored
      ) {
        throw new Error(
          t("artistDetailPage.albumMonitoringChangedSinceThis")
        );
      }
      return api<MonitoringWriteResult>(`/music/albums/${input.albumId}`, {
        method: "PATCH",
        body: JSON.stringify({
          expectedMonitored: input.expectedMonitored,
          expectedArtistId: input.expectedArtistId,
          expectedArtistMonitored: input.expectedArtistMonitored,
          monitored: input.monitored,
        }),
      });
    },
    onSuccess: async (result, change) => {
      const saved = resolveMusicAlbumMonitoring(result.monitored, result.monitoring);
      if (result.ok !== true || !saved || saved.stored !== change.monitored) {
        const refreshed = await detail.refetch();
        setNotice({
          tone: "danger",
          text: refreshed.isError
            ? t("artistDetailPage.theSaveResponseWasInvalid")
            : t("artistDetailPage.theSaveResponseWasInvalid2"),
        });
        return;
      }
      const refreshed = await refreshAfterMonitoring();
      setNotice({
        tone: refreshed ? "info" : "danger",
        text: refreshed
          ? t("artistDetailPage.albumMonitoringSavedCurrentArtist")
          : t("artistDetailPage.albumMonitoringWasSavedBut"),
      });
    },
    onError: refreshAfterMonitoringError,
  });
  const sortNameMutation = useMutation({
    mutationFn: (input: SortNameMutationInput) => {
      const current = qc.getQueryData<Detail>(["artist", id]);
      const currentSortName = current ? resolveMusicSortName(current.artist.sortName) : null;
      if (
        !current ||
        current.artist.identityId !== id ||
        currentSortName === null ||
        currentSortName !== input.change.expectedSortName
      ) {
        throw new ApiRequestError(
          {
            code: "CONFLICT",
            message: t("artistDetailPage.artistSortNameChangedSince"),
            correlationId: "client-sort-name-cas",
          },
          409
        );
      }
      return api<SortNameWriteResult>(`/music/artists/${id}/sort-name`, {
        method: "PUT",
        body: JSON.stringify(input.change),
      });
    },
    onSuccess: async (result, input) => {
      const savedSortName = resolveMusicSortName(result.sortName);
      if (result.ok !== true || savedSortName !== input.change.sortName) {
        const refreshed = await refreshAfterSortName();
        setSortNameEditorOpen(false);
        setSortNameDraft("");
        setNotice({
          tone: "danger",
          text: refreshed
            ? t("artistDetailPage.theSaveResponseWasInvalid3")
            : t("artistDetailPage.theSaveResponseWasInvalid4"),
        });
        return;
      }
      const refreshed = await refreshAfterSortName();
      setSortNameEditorOpen(false);
      setSortNameDraft("");
      const normalized = input.draft !== input.draft.trim();
      setNotice({
        tone: refreshed ? "info" : "danger",
        text: refreshed
          ? t("artistDetailPage.sortNameSavedAsArtist", { savedSortName, value: normalized ? t("artistDetailPage.leadingAndTrailingSpacesWere") : "" })
          : t("artistDetailPage.sortNameWasSavedBut"),
      });
    },
    onError: refreshAfterSortNameError,
  });
  const siblingWritePending =
    artistMonitor.isPending || albumMonitor.isPending || sortNameMutation.isPending;
  const anyWritePending = siblingWritePending || artistNamePending;
  const allMonitoringDisabled = !artistMonitoringAccess.allowed || anyWritePending;
  const allMutationsDisabled = mutationsDisabled || anyWritePending;
  const monitorArtist = () => {
    const change = createArtistMonitoringChange(artistMonitoring, !artistMonitoring?.stored);
    if (!change) {
      setNotice({
        tone: "danger",
        text: t("artistDetailPage.monitoringStateIsUnavailableOr"),
      });
      return;
    }
    setNotice({ tone: "info", text: t("artistDetailPage.savingMonitoringPreference") });
    artistMonitor.mutate(change);
  };
  const monitorAlbum = (albumId: string) => {
    const currentView = albumMonitoringById.get(albumId) ?? null;
    const change = createAlbumMonitoringChange(
      currentView,
      detail.data?.artist.identityId ?? "",
      !currentView?.stored
    );
    if (!change) {
      setNotice({
        tone: "danger",
        text: t("artistDetailPage.monitoringStateIsUnavailableOr"),
      });
      return;
    }
    setNotice({ tone: "info", text: t("artistDetailPage.savingMonitoringPreference") });
    setTouchedAlbums((old) => {
      const ids = old.artistId === id ? old.ids : [];
      return ids.includes(albumId) ? old : { artistId: id, ids: [...ids, albumId] };
    });
    albumMonitor.mutate({ ...change, albumId });
  };
  const openSortNameEditor = () => {
    if (!sortNameAccess.allowed || artistSortName === null || anyWritePending) return;
    setNotice(null);
    setSortNameDraft(artistSortName);
    setSortNameEditorOpen(true);
  };
  const closeSortNameEditor = () => {
    if (anyWritePending) return;
    setSortNameEditorOpen(false);
    setSortNameDraft("");
    setPreserveSortNameDraftDuringRefresh(false);
  };
  const saveSortName = () => {
    if (!sortNameAccess.allowed || artistSortName === null || anyWritePending) return;
    const desired = sortNameDraft.trim();
    const validatedDesired = resolveMusicSortName(desired);
    if (validatedDesired === null) {
      setNotice({
        tone: "danger",
        text: t("artistDetailPage.enterASortNameWith"),
      });
      return;
    }
    if (desired === artistSortName) {
      setNotice({ tone: "info", text: t("artistDetailPage.sortNameIsUnchangedNo") });
      return;
    }
    const change = createMusicSortNameChange(artistSortName, sortNameDraft);
    if (!change) {
      setNotice({
        tone: "danger",
        text: t("artistDetailPage.enterASortNameWith"),
      });
      return;
    }
    setNotice({ tone: "info", text: t("artistDetailPage.savingSortName") });
    sortNameMutation.mutate({ change, draft: sortNameDraft });
  };
  const acquire = useMutation({
    mutationFn: (albumId: string) =>
      api<{ enqueued: boolean; reason?: string }>(`/music/albums/${albumId}/acquire`, {
        method: "POST",
      }),
    onSuccess: (result) =>
      setNotice(
        result.enqueued
          ? { tone: "info", text: t("music.album.acquired") }
          : { tone: "danger", text: t("music.album.notAcquired", { reason: applicationReason(result) ?? "" }) }
      ),
    onError: (error) =>
      setNotice({
        tone: "danger",
        text: t("music.album.notAcquired", { reason: messageFor(error) }),
      }),
  });

  // A failed background refresh keeps the artist on screen with a retry, instead of replacing it.
  const loadState = detailLoadState(detail);
  if (loadState === "failed")
    return (
      <div className="mx-auto px-5 py-8 md:px-6 2xl:px-4">
        <QueryErrorState error={detail.error} onRetry={() => void detail.refetch()} code="ARTIST" />
      </div>
    );
  if (loadState === "loading" || !detail.data)
    return <div className="mx-auto px-5 py-10 text-ink-3 md:px-6 2xl:px-4">{t("artistDetailPage.loadingArtist")}</div>;
  const { artist } = detail.data;
  const albums = sortBySize(
    detail.data.albums,
    sizeOrder,
    (album) => album.sizeBytes,
    (album) => album.identityId
  );
  const fullyMapped = albums.filter(
    (album) => album.trackCount > 0 && album.fileCount >= album.trackCount
  ).length;
  const selectedTracksAlbum =
    openPanel?.kind === "tracks"
      ? (albums.find((album) => album.identityId === openPanel.albumId) ?? null)
      : null;
  const selectedHistoryAlbum =
    openPanel?.kind === "history"
      ? (albums.find((album) => album.identityId === openPanel.albumId) ?? null)
      : null;

  const panelPinnedIds = [openPanel?.albumId, filesAlbum?.id, renameAlbum?.id, retagAlbum?.id].filter((value): value is string => typeof value === "string");
  const releaseVisibility = artistReleaseVisibility(albums, albumMonitoringById, includeUnfollowed,
    new Set([...panelPinnedIds, ...(touchedAlbums.artistId === id ? touchedAlbums.ids : [])]));
  const panelKeptUnfollowed = !includeUnfollowed && panelPinnedIds.some((albumId) => albumMonitoringById.get(albumId)?.stored === false);
  const missingAlbums = missingFollowedAlbums(albums, albumMonitoringById);

  return (
    <div className="px-4 pb-16 md:px-5">
      <Breadcrumb items={[{ label: t("nav.music"), href: "/music" }, { label: artist.name }]} />
      {loadState === "stale" && (
        <div
          role="alert"
          className="mt-3 flex flex-wrap items-center justify-between gap-2 border-l-2 border-danger bg-danger/5 px-3 py-2 text-meta text-ink-2"
        >
          <span>{t("artistDetailPage.refreshFailed", { reason: failureText(detail.error) })}</span>
          <Button variant="secondary" onClick={() => void detail.refetch()} disabled={detail.isFetching}>
            {t("common.retry")}
          </Button>
        </div>
      )}
      <DetailHero
        gutter="standard"
        title={artist.name}
        posterUrl={artist.posterUrl}
        meta={
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-ink-3">
            <span className="">
              {[
                artist.musicbrainzId ? `MusicBrainz ${artist.musicbrainzId}` : null,
                t("music.trackMappings.releaseCount", { count: albums.length }),
                t("music.trackMappings.fullyMappedCount", { count: fullyMapped }),
              ]
                .filter(Boolean)
                .join(" · ")}
            </span>
            <span>
              {artistSortName === null ? t("artistDetailPage.sortNameUnavailable") : t("artistDetailPage.sortName", { artistSortName })}
            </span>
            {musicBrainzArtistUrl(artist.musicbrainzId) && (
              // OM023: the artist's MusicBrainz page and its id, one click away
              <span className="inline-flex items-center gap-2">
                <a
                  href={musicBrainzArtistUrl(artist.musicbrainzId)!}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-0.5 text-accent underline decoration-accent/40 underline-offset-4 hover:decoration-accent"
                >
                  {t("artistDetailPage.openInMusicBrainz")}
                  <UiIcon name="open_in_new" className="text-meta" />
                </a>
                <Button
                  variant="ghost"
                  className="px-1.5 text-meta"
                  onClick={() => {
                    void navigator.clipboard
                      ?.writeText(artist.musicbrainzId ?? "")
                      .then(() => setMbidCopied(true))
                      .catch(() => undefined);
                  }}
                >
                  {mbidCopied ? t("artistDetailPage.mbidCopied") : t("artistDetailPage.copyMbid")}
                </Button>
              </span>
            )}
            <span className="tabular-nums" aria-label={t("artistDetailPage.artistTotalSize")}>{t("artistDetailPage.totalSize", { value: typeof artist.sizeBytes === "number" &&
              Number.isSafeInteger(artist.sizeBytes) &&
              artist.sizeBytes >= 0
                ? formatBytes(artist.sizeBytes)
                : t("seriesPage.unknown") })}
            </span>
          </div>
        }
        state={
          artistMonitoring ? (
            <div className="flex flex-wrap gap-1">
              <StateChip tone={artistMonitoring.stored ? "wanted" : "neutral"}>
                {t("artistDetailPage.stored", { value: artistMonitoring.stored ? t("artistDetailPage.monitored") : t("artistDetailPage.unmonitored") })}
              </StateChip>
              <StateChip tone={artistMonitoring.effective ? "success" : "neutral"}>
                {t("artistDetailPage.effective", { value: artistMonitoring.effective ? t("artistDetailPage.active") : t("artistDetailPage.paused") })}
              </StateChip>
              {discographyComplete(
                detail.data.albums.map((album) => ({
                  trackCount: album.trackCount,
                  fileCount: album.fileCount,
                  followed: albumMonitoringById.get(album.identityId)?.stored ?? null,
                }))
              ) && (
                // VI054: every followed album is fully on disk
                <StateChip tone="success">
                  <UiIcon name="task_alt" className="text-meta" />
                  {t("artistDetailPage.discographyComplete")}
                </StateChip>
              )}
            </div>
          ) : (
            <StateChip tone="warning">{t("artistDetailPage.monitoringUnavailable")}</StateChip>
          )
        }
        actions={
          <div className="flex flex-wrap gap-2">
            <EditMusicArtistQualityPolicy
              artistId={artist.identityId}
              artistName={artist.name}
              disabled={mode.isError || mode.data?.observe !== false || anyWritePending}
            />
            <Button variant="secondary" disabled={allMonitoringDisabled} onClick={monitorArtist}>
              {artistMonitoring?.stored ? t("artistDetailPage.stopMonitoringArtist") : t("artistDetailPage.monitorArtist")}
            </Button>
            <Button
              variant="secondary"
              disabled={!sortNameAccess.allowed || anyWritePending}
              onClick={openSortNameEditor}
            >{t("artistDetailPage.editSortName")}</Button>
          </div>
        }
      />

      <EditMusicArtistName
        artistId={artist.identityId}
        artistName={artist.name}
        disabled={siblingWritePending || sortNameEditorOpen}
        detailReady={() =>
          metadataParent.current.id === id &&
          metadataParent.current.detail.isSuccess &&
          !metadataParent.current.detail.isError &&
          !metadataParent.current.detail.isFetching &&
          metadataParent.current.detail.data?.artist.identityId === id
        }
        onBusyChange={setArtistNamePending}
      />

      {sortNameEditorOpen && (
        <section
          role="region"
          aria-label={t("artistDetailPage.editArtistSortName")}
          className="mt-4 border border-rule bg-raised p-4"
        >
          <h2 className="text-body font-semibold">{t("artistDetailPage.editArtistSortName")}</h2>
          <p className="mt-2 text-meta text-ink-3">{t("artistDetailPage.thisChangesMusicLibraryOrdering")}</p>
          <p className="mt-2 break-words text-meta text-ink-2">{t("artistDetailPage.currentSortName")}
            <code className="whitespace-pre-wrap break-all">{artistSortName ?? t("artistDetailPage.unavailable")}</code>
          </p>
          <label className="mt-3 block text-meta font-medium" htmlFor="artist-sort-name">{t("artistDetailPage.sortName2")}</label>
          <input
            id="artist-sort-name"
            type="text"
            autoComplete="off"
            maxLength={300}
            value={sortNameDraft}
            disabled={!sortNameAccess.allowed || anyWritePending}
            aria-invalid={resolveMusicSortName(sortNameDraft.trim()) === null}
            onChange={(event) => setSortNameDraft(event.currentTarget.value)}
            className="mt-1 min-h-10 w-full rounded-control border border-rule bg-canvas px-3 py-2 text-ui text-ink focus:border-accent focus:outline-none focus:ring-2 focus:ring-accent/40"
          />
          <p className="mt-1 break-words text-meta text-ink-3">{t("artistDetailPage.savedValue", { trim: sortNameDraft.trim() || "—" })}
          </p>
          {suggestSortName(artist.name, sortNameDraft.trim()) && (
            // OM024: a leading article moves to the end in one click
            <Button
              variant="ghost"
              className="mt-1 px-1.5 text-meta"
              disabled={!sortNameAccess.allowed || anyWritePending}
              onClick={() => setSortNameDraft(suggestSortName(artist.name, sortNameDraft.trim()) ?? sortNameDraft)}
            >
              {t("artistDetailPage.useSuggestedSortName", { suggestion: suggestSortName(artist.name, sortNameDraft.trim())! })}
            </Button>
          )}
          {!sortNameAccess.allowed && (
            <p role="status" className="mt-2 text-meta text-ink-3">
              {sortNameAccessMessage(sortNameAccess.reason)}
            </p>
          )}
          {sortNameMutation.isPending && (
            <p role="status" className="mt-2 text-meta text-ink-3">{t("artistDetailPage.savingSortName")}</p>
          )}
          <div className="mt-3 flex flex-wrap gap-2">
            <Button
              variant="primary"
              disabled={!sortNameAccess.allowed || anyWritePending}
              onClick={saveSortName}
            >{t("artistDetailPage.saveSortName")}</Button>
            <Button variant="secondary" disabled={anyWritePending} onClick={closeSortNameEditor}>{t("artistDetailPage.cancel")}</Button>
          </div>
        </section>
      )}

      {notice && (
        <p
          role="status"
          className={`mt-4 border-l-2 px-3 py-2 text-ui ${notice.tone === "danger" ? "border-danger bg-danger/10" : "border-info bg-info/10"}`}
        >
          {notice.text}
        </p>
      )}
      {mutationsDisabled && (
        <p className="mt-4 text-meta text-ink-3">{t("artistDetailPage.releaseBrowsingRemainsAvailableMonitorin")}</p>
      )}
      {!artistMonitoringAccess.allowed &&
        artistMonitoringAccess.reason !== "admin-required" &&
        artistMonitoringAccess.reason !== "observe-active" && (
          <p role="status" className="mt-2 text-meta text-ink-3">
            {monitoringAccessMessage(artistMonitoringAccess.reason)}
          </p>
        )}
      {!sortNameAccess.allowed &&
        sortNameAccess.reason !== "admin-required" &&
        sortNameAccess.reason !== "observe-active" && (
          <p role="status" className="mt-2 text-meta text-ink-3">
            {sortNameAccessMessage(sortNameAccess.reason)}
          </p>
        )}

      <MusicPlayCountCoverage scope={{ kind: "artist", artistId: artist.identityId }} title={artist.name} parentReady={() => { const state = qc.getQueryState<Detail>(["artist", id]); return state?.status === "success" && state.fetchStatus === "idle" && !state.isInvalidated && state.data?.artist.identityId === id; }} />
      <ArtistProfilePanel key={`profile:${artist.identityId}`} artistId={artist.identityId} artistName={artist.name} />

      <div className="mt-5">
        <fieldset disabled={anyWritePending} className="m-0 min-w-0 border-0 p-0">
          <legend className="sr-only">{t("artistDetailPage.artistCatalogActions")}</legend>
          <ArtistCatalogPanel
            key={artist.identityId}
            artistId={artist.identityId}
            artistName={artist.name}
            musicbrainzId={artist.musicbrainzId}
          />
        </fieldset>
      </div>

      <ArtistAlbumUpgradeStatus artistId={artist.identityId} />

      {missingAlbums.length > 0 && (
        <section aria-label={t("artistDetailPage.missingFollowed", { count: missingAlbums.length })} className="mt-5 min-w-0 rounded-panel border border-rule p-3">
          <h2 className="text-title font-semibold">{t("artistDetailPage.missingFollowed", { count: missingAlbums.length })}</h2>
          <p className="mt-1 text-meta text-ink-3">{t("artistDetailPage.missingFollowedHint")}</p>
          <div role="region" aria-label={t("artistDetailPage.missingFollowedList")} tabIndex={0} className="edge-safe-row mt-3 overflow-x-auto rounded-control focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent">
            <ul className="flex gap-3 pb-2">
              {missingAlbums.map(album => (
                <li key={album.identityId} className="flex w-56 shrink-0 items-start gap-3 rounded-control border border-rule p-3">
                  <PosterThumb posterUrl={album.posterUrl} resourceRef={`album:${album.identityId}`} />
                  <div className="min-w-0">
                    <h3 className="break-words text-ui font-medium">{album.title}</h3>
                    <a className="mt-2 inline-flex min-h-10 items-center rounded-control px-2 text-ui text-accent hover:bg-interactive focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
                      href={`/explorer?resourceRef=${encodeURIComponent(`album:${album.identityId}`)}&title=${encodeURIComponent(album.title)}`}
                      aria-label={t("artistDetailPage.manualSearchFor", { title: album.title })}>{t("artistDetailPage.searchMissingAlbum")}</a>
                  </div>
                </li>
              ))}
            </ul>
          </div>
        </section>
      )}

      <section className="mt-5">
        <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2 border-b border-rule pb-2">
          <h2 className="text-title font-semibold">{t("music.trackMappings.releases")}</h2>
          <div className="flex min-w-0 flex-wrap items-center gap-3">
            <span className="text-meta text-ink-3">
              {t("music.trackMappings.releaseCount", { count: albums.length })}
            </span>
            {(includeUnfollowed || releaseVisibility.hiddenCount > 0) && <Button variant="ghost" aria-pressed={includeUnfollowed}
              onClick={() => setReleaseFilter({ artistId: id, includeUnfollowed: !includeUnfollowed })}>
              {includeUnfollowed ? t("artistDetailPage.hideUnfollowed") : t("artistDetailPage.showUnfollowed", { count: releaseVisibility.hiddenCount })}
            </Button>}
            <SizeSort value={sizeOrder} onChange={setSizeOrder} label={t("artistDetailPage.sortReleases")} />
          </div>
        </div>
        <p className="mb-2 break-words text-meta text-ink-3">
          {t("music.trackMappings.artistCountHint")}
        </p>
        {panelKeptUnfollowed && <p role="status" className="mb-2 text-meta text-ink-3">{t("artistDetailPage.activeReleaseKept")}</p>}
        {albums.length === 0 ? (
          <EmptyState title={t("music.albums.empty")} description={t("music.artist.empty")} />
        ) : releaseVisibility.visible.length === 0 ? (
          <EmptyState {...{ title: t("artistDetailPage.noFollowedReleases") }} description={t("artistDetailPage.unfollowedFilterHint", { count: releaseVisibility.hiddenCount })} />
        ) : (
          <>
          {/* MA125: a phone shows the albums as covers; the full table with actions is one tap away */}
          <div className="mb-2 flex justify-end sm:hidden">
            <Button variant="ghost" aria-pressed={phoneView === "table"} onClick={() => choosePhoneView(phoneView === "covers" ? "table" : "covers")}>
              {phoneView === "covers" ? t("albumCovers.showTable") : t("albumCovers.showCovers")}
            </Button>
          </div>
          <ul aria-label={t("albumCovers.list")} className={albumPhoneViewClasses(phoneView).covers}>
            {releaseVisibility.visible.map((album) => (
              <li key={album.identityId}>
                <a
                  href={`#album-${album.identityId}`}
                  aria-label={t("albumCovers.openTracks", { title: album.title })}
                  className="block rounded-poster focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent"
                  onClick={(event) => {
                    event.preventDefault();
                    setPhoneView("table");
                    setOpenPanel({ albumId: album.identityId, kind: "tracks" });
                  }}
                >
                  <PosterCard {...{ title: album.title }} subtitle={albumCoverSubtitle(album)} posterUrl={album.posterUrl ?? null} aspect="square" />
                </a>
              </li>
            ))}
          </ul>
          <div className={`overflow-x-auto border-t border-rule ${albumPhoneViewClasses(phoneView).table}`}>
            <table className="w-full min-w-[980px] border-collapse text-meta">
              <thead>
                <tr className="border-b border-rule text-label uppercase tracking-label text-ink-3">
                  <th className="py-1.5 pr-3 text-left font-medium">{t("artistDetailPage.release")}</th>
                  <th className="w-28 py-1.5 pr-3 text-right font-medium">{t("artistDetailPage.firstRelease")}</th>
                  <th className="w-28 py-1.5 pr-3 text-left font-medium">{t("artistDetailPage.type")}</th>
                  <th className="w-28 py-1.5 pr-3 text-right font-medium">{t("artistDetailPage.totalSize2")}</th>
                  <th className="w-28 py-1.5 pr-3 text-right font-medium">
                    {t("music.trackMappings.mappedColumn")}
                  </th>
                  <th className="w-28 py-1.5 pr-3 text-left font-medium">{t("artistDetailPage.state")}</th>
                  <th className="w-52 py-1.5 text-right font-medium">{t("artistDetailPage.actions")}</th>
                </tr>
              </thead>
              <tbody>
                {artistReleaseSections(releaseVisibility.visible).map((section) => {
                  const sectionOpen = !section.foldable || openSections.includes(section.key);
                  return (
                  <Fragment key={section.key}>
                    <tr className="border-b border-rule bg-deep/20">
                      <th colSpan={7} scope="rowgroup" className="px-2 py-1.5 text-left">
                        <span className="flex flex-wrap items-center gap-2">
                          <span className="text-label font-semibold uppercase tracking-label text-ink-2">
                            {t(releaseSectionLabelKey(section.key))}
                          </span>
                          <span className="text-meta text-ink-3">{section.items.length}</span>
                          {section.foldable && (
                            <Button
                              variant="ghost"
                              aria-expanded={sectionOpen}
                              onClick={() =>
                                setOpenSections((current) =>
                                  current.includes(section.key)
                                    ? current.filter((key) => key !== section.key)
                                    : [...current, section.key]
                                )
                              }
                            >
                              {sectionOpen ? t("artistSections.hide") : t("artistSections.show")}
                            </Button>
                          )}
                        </span>
                      </th>
                    </tr>
                {(sectionOpen ? section.items : []).map((album) => {
                  const albumMonitoring = albumMonitoringById.get(album.identityId) ?? null;
                  const albumMonitoringAccess = musicMonitoringAccess({
                    sessionReady,
                    isAdmin: session.data?.user.role === "admin",
                    observeReady,
                    observe: mode.data?.observe,
                    detailReady,
                    monitoringKnown: albumMonitoring !== null,
                  });
                  const editionExpanded =
                    openPanel?.albumId === album.identityId && openPanel.kind === "edition";
                  const tracksExpanded =
                    openPanel?.albumId === album.identityId && openPanel.kind === "tracks";
                  const historyExpanded =
                    openPanel?.albumId === album.identityId && openPanel.kind === "history";
                  const hasAllFiles = album.trackCount > 0 && album.fileCount >= album.trackCount;
                  const togglePanel = (kind: "edition" | "tracks" | "history") => {
                    setOpenPanel(
                      openPanel?.albumId === album.identityId && openPanel.kind === kind
                        ? null
                        : { albumId: album.identityId, kind }
                    );
                  };
                  return (
                    <Fragment key={album.identityId}>
                      <tr className="border-b border-rule align-middle hover:bg-interactive/30">
                        <td className="py-2 pr-3">
                          <div className="flex w-64 max-w-full flex-wrap items-center gap-1 sm:w-80">
                            {album.posterUrl && (
                              <CoverLightboxButton
                                posterUrl={album.posterUrl}
                                label={album.title}
                                resourceRef={`album:${album.identityId}`}
                              />
                            )}
                            <button
                              type="button"
                              className="min-w-0 basis-full truncate text-left font-medium text-ink hover:text-accent sm:flex-1 sm:basis-auto"
                              title={album.title}
                              aria-expanded={tracksExpanded}
                              onClick={() => togglePanel("tracks")}
                            >
                              {album.title}
                            </button>
                            <Button
                              id={`album-history-trigger-${album.identityId}`}
                              variant="ghost"
                              className="shrink-0"
                              title={t("artistDetailPage.albumHistory")}
                              aria-label={t("artistDetailPage.historyFor", { title: album.title })}
                              aria-expanded={historyExpanded}
                              aria-controls={
                                historyExpanded ? `album-history-${album.identityId}` : undefined
                              }
                              onClick={() => togglePanel("history")}
                            >
                              <UiIcon name="history" />
                            </Button>
                            <Button
                              variant="ghost"
                              className="shrink-0"
                              title={t("artistDetailPage.albumFiles")}
                              aria-label={t("artistDetailPage.filesFor", { title: album.title })}
                              aria-haspopup="dialog"
                              onClick={() =>
                                setFilesAlbum({ id: album.identityId, title: album.title })
                              }
                            >
                              <UiIcon name="folder_open" />
                            </Button>
                            <EditLibraryMetadata
                              key={`${id}:${album.identityId}`}
                              domain="album"
                              itemId={album.identityId}
                              itemTitle={album.title}
                              albumDetailReady={() => {
                                const current = metadataParent.current;
                                return (
                                  current.id === id &&
                                  current.detail.isSuccess &&
                                  !current.detail.isFetching &&
                                  !current.detail.isError &&
                                  current.detail.data.artist.identityId === id &&
                                  current.detail.data.albums.some(
                                    (item) => item.identityId === album.identityId
                                  )
                                );
                              }}
                            />
                            <Button
                              variant="ghost"
                              className="shrink-0"
                              title={t("artistDetailPage.renameAlbumFiles")}
                              aria-label={t("artistDetailPage.renameFilesFor", { title: album.title })}
                              aria-haspopup="dialog"
                              onClick={() =>
                                setRenameAlbum({
                                  id: album.identityId,
                                  title: album.title,
                                  artistId: id,
                                })
                              }
                            >
                              <UiIcon name="drive_file_rename_outline" />
                            </Button>
                            <Button
                              variant="ghost"
                              className="shrink-0"
                              title={t("artistDetailPage.retagAlbumFilesFromThe")}
                              aria-label={t("artistDetailPage.retagFilesFor", { title: album.title })}
                              aria-haspopup="dialog"
                              onClick={() =>
                                setRetagAlbum({ id: album.identityId, title: album.title })
                              }
                            >
                              <UiIcon name="sell" />
                            </Button>
                            <RefreshMusicMetadata
                              key={`refresh:${id}:${album.identityId}`}
                              albumId={album.identityId}
                              albumTitle={album.title}
                              albumDetailReady={() => {
                                const current = metadataParent.current;
                                return (
                                  current.id === id &&
                                  current.detail.isSuccess &&
                                  !current.detail.isFetching &&
                                  !current.detail.isError &&
                                  current.detail.data.artist.identityId === id &&
                                  current.detail.data.albums.some(
                                    (item) => item.identityId === album.identityId
                                  )
                                );
                              }}
                            />
                          </div>
                          {(albumRowFacts(album) || album.quality) && (
                            <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-meta text-ink-3">
                              {album.quality?.mixed ? (
                                <StateChip tone="warning">{t("musicLibraryPage.qualityMixed")}</StateChip>
                              ) : album.quality?.label ? (
                                <StateChip tone="neutral">{album.quality.label}</StateChip>
                              ) : null}
                              <span>{albumRowFacts(album)}</span>
                            </p>
                          )}
                        </td>
                        <td className="py-2 pr-3 text-right text-meta text-ink-2">
                          {musicReleaseDateLabel(album.firstReleaseDate, album.releaseYear)}
                        </td>
                        <td className="py-2 pr-3 text-ink-2">{album.albumType || t("artistDetailPage.unknown")}</td>
                        <td className="py-2 pr-3 text-right text-meta text-ink-2">
                          {typeof album.sizeBytes === "number" &&
                          Number.isFinite(album.sizeBytes) &&
                          album.sizeBytes >= 0
                            ? formatBytes(album.sizeBytes)
                            : t("artistDetailPage.unknown2")}
                        </td>
                        <td className="py-2 pr-3 text-right text-meta text-ink-2">
                          {album.trackCount > 0
                            ? `${album.fileCount}/${album.trackCount}`
                            : t("music.trackMappings.unresolved")}
                        </td>
                        <td className="py-2 pr-3">
                          <div className="flex flex-wrap gap-1">
                            {album.trackCount === 0 ? (
                              <StateChip tone="neutral">
                                {t("music.trackMappings.unresolved")}
                              </StateChip>
                            ) : hasAllFiles ? (
                              <StateChip tone="success">
                                {t("music.trackMappings.allMapped")}
                              </StateChip>
                            ) : album.fileCount === 0 ? (
                              <StateChip tone="neutral">
                                {t("music.trackMappings.unmapped")}
                              </StateChip>
                            ) : (
                              // OM003: a half album is the commonest music gap; say how much of it is there
                              <StateChip tone="warning">
                                {t("music.trackMappings.partialTracks", { files: album.fileCount, tracks: album.trackCount })}
                              </StateChip>
                            )}
                            {albumMonitoring ? (
                              <>
                                <StateChip tone={albumMonitoring.stored ? "wanted" : "neutral"}>
                                  {t("artistDetailPage.albumPreference", { value: albumMonitoring.stored ? t("artistDetailPage.monitored") : t("artistDetailPage.unmonitored") })}
                                </StateChip>
                                <StateChip tone={albumMonitoring.effective ? "success" : "neutral"}>
                                  {albumMonitoring.pausedByArtist
                                    ? t("artistDetailPage.pausedByArtist")
                                    : albumMonitoring.effective
                                      ? t("artistDetailPage.effectiveMonitored")
                                      : t("artistDetailPage.effectiveNotMonitored")}
                                </StateChip>
                              </>
                            ) : (
                              <StateChip tone="warning">{t("artistDetailPage.monitoringUnavailable")}</StateChip>
                            )}
                          </div>
                        </td>
                        <td className="py-1 text-right">
                          <div className="flex flex-wrap justify-end gap-1">
                            <MusicRepresentationReadiness
                              albumId={album.identityId}
                              albumTitle={album.title}
                            />
                            <EditMusicQualityPolicy
                              albumId={album.identityId}
                              albumTitle={album.title}
                              disabled={
                                mode.isError || mode.data?.observe !== false || anyWritePending
                              }
                            />
                            <Button
                              variant="ghost"
                              disabled={!albumMonitoringAccess.allowed || anyWritePending}
                              onClick={() => monitorAlbum(album.identityId)}
                            >
                              {albumMonitoring?.stored ? t("artistDetailPage.stopMonitoringAlbum") : t("artistDetailPage.monitorAlbum")}
                            </Button>
                            <Button
                              variant="ghost"
                              aria-expanded={editionExpanded}
                              onClick={() => togglePanel("edition")}
                            >
                              {t("music.trackMappings.editionAction")}
                            </Button>
                            <Button
                              variant="ghost"
                              aria-expanded={tracksExpanded}
                              aria-label={t("music.trackMappings.open", { album: album.title })}
                              onClick={() => togglePanel("tracks")}
                            >
                              {t("music.trackMappings.tracksAction")}
                            </Button>
                            <Button
                              variant="secondary"
                              disabled={allMutationsDisabled || acquire.isPending || hasAllFiles}
                              onClick={() => acquire.mutate(album.identityId)}
                            >{t("artistDetailPage.autoSearch")}</Button>
                            <a
                              className="rounded-panel px-2.5 py-1.5 text-ui text-accent hover:bg-interactive"
                              href={`/explorer?resourceRef=${encodeURIComponent(`album:${album.identityId}`)}&title=${encodeURIComponent(album.title)}`}
                              aria-label={t("artistDetailPage.manualSearchFor", { title: album.title })}
                            >{t("artistDetailPage.manualSearch")}</a>
                          </div>
                        </td>
                      </tr>
                      {editionExpanded && (
                        <tr className="border-b border-rule bg-deep/35">
                          <td colSpan={7} className="px-4 py-3">
                            <EditionChooser
                              albumId={album.identityId}
                              fileCount={album.fileCount}
                              disabled={allMutationsDisabled}
                              onDone={(text, tone) => setNotice({ tone, text })}
                            />
                          </td>
                        </tr>
                      )}
                    </Fragment>
                  );
                })}
                  </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
          </>
        )}
        {filesAlbum && (
          <MusicFileAssignments
            key={filesAlbum.id}
            albumId={filesAlbum.id}
            albumTitle={filesAlbum.title}
            onClose={() => setFilesAlbum(null)}
          />
        )}
        {retagAlbum &&
          detail.data?.albums.some((album) => album.identityId === retagAlbum.id) && (
            <MusicAlbumRetag
              key={`retag:${id}:${retagAlbum.id}`}
              albumId={retagAlbum.id}
              albumTitle={retagAlbum.title}
              onClose={() => setRetagAlbum(null)}
            />
          )}
        {renameAlbum &&
          renameAlbum.artistId === id &&
          detail.data?.albums.some((album) => album.identityId === renameAlbum.id) && (
            <PreviewRename
              key={`rename:${id}:${renameAlbum.id}`}
              resourceRef={`album:${renameAlbum.id}`}
              title={renameAlbum.title}
              initiallyOpen
              onClose={() => setRenameAlbum(null)}
              detailReady={() => {
                const current = metadataParent.current;
                return (
                  current.id === renameAlbum.artistId &&
                  current.detail.isSuccess &&
                  !current.detail.isFetching &&
                  !current.detail.isError &&
                  current.detail.data.artist.identityId === renameAlbum.artistId &&
                  current.detail.data.albums.some((album) => album.identityId === renameAlbum.id)
                );
              }}
            />
          )}
        {selectedTracksAlbum && (
          <div className="mt-3 min-w-0 rounded-control border border-rule bg-deep/20 px-3 py-3 sm:px-4">
            <AlbumTracksPanel
              key={`${artist.identityId}:${selectedTracksAlbum.identityId}`}
              albumId={selectedTracksAlbum.identityId}
              artistId={artist.identityId}
              onRetag={() => setRetagAlbum({ id: selectedTracksAlbum.identityId, title: selectedTracksAlbum.title })}
            />
            <div className="mt-3">
              <LibraryDeletion
                kind="album"
                identityId={selectedTracksAlbum.identityId}
                title={selectedTracksAlbum.title}
                label={t("artistDetailPage.deleteAlbumFilesOrRemove")}
                invalidateKey={["artist", id]}
              />
            </div>
            <RepresentationUnitLifecycle
              domain="music-rendition"
              parentId={selectedTracksAlbum.identityId}
              title={t("artistDetailPage.renditionRetention")}
            />
          </div>
        )}
        {selectedHistoryAlbum && (
          <AlbumHistoryPanel
            key={`${artist.identityId}:${selectedHistoryAlbum.identityId}`}
            albumId={selectedHistoryAlbum.identityId}
            title={selectedHistoryAlbum.title}
            onClose={() => {
              setOpenPanel(null);
              document
                .getElementById(`album-history-trigger-${selectedHistoryAlbum.identityId}`)
                ?.focus();
            }}
          />
        )}
      </section>
      <RelatedMedia resourceRef={`artist:${id}`} />
    </div>
  );
}
