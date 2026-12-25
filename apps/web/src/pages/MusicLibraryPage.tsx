import { MusicPlaylists } from "../components/MusicPlaylists.js";
import { ListeningGapPanel } from "../components/ListeningGapPanel.js";
import { preselectListeningRecommendation, type ListeningGapChoice } from "../lib/listening-gaps.js";
import { useEffect, useMemo, useRef, useState } from "react";
import { useWorkerOrder } from "../lib/use-worker-order.js";
import type { OrderStep } from "../lib/worker-order.js";
import { artistHitFacts } from "../lib/artist-hit-facts.js";
import { Link, useNavigate, useSearch } from "@tanstack/react-router";
import { MusicAlbumLink } from "../components/MusicAlbumLink.js";
import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useSession, mixedReadScope, isCurrentMixedReadScope } from "../auth.js";
import { api, ApiRequestError } from "../lib/api.js";
import {
  decadeChipLabel,
  musicAlbumParams,
  musicSortChoice,
  musicSortPatch,
  type MusicLibrarySearch,
} from "../lib/musicLibrarySearch.js";
import {
  resolveMusicAlbumMonitoring,
  resolveMusicArtistMonitoring,
} from "../lib/music-monitoring.js";
import { useDebouncedValue, LIST_STALE_TIME_MS } from "../lib/library-list.js";
import { resolveMusicSortName } from "../lib/music-sort-name.js";
import { musicReleaseDateLabel } from "../lib/music-release-date.js";
import { cardSize, formatBytes, formatDate, formatNumber } from "../lib/format.js";
import { VerifiedMusicAddProgress } from "../components/VerifiedMusicAddProgress.js";
import {
  musicAddRequestIds,
  musicAddStorageKey,
  parseVerifiedMusicAdd,
  parseVerifiedMusicAddList,
} from "../lib/music-verified-add.js";
import { ActiveFilterChips, activeFilter } from "../components/ActiveFilterChips.js";
import { LibraryFilterBar, MediaLibraryStack } from "../components/MediaLibraryStack.js";
import { LibraryTable } from "../components/LibraryTable.js";
import { BulkAllCheckbox, BulkRowCheckbox, TableBulkBar } from "../components/TableBulkBar.js";
import { runTableBulk } from "../lib/table-bulk.js";
import { albumBulkMonitoringChanges } from "../lib/music-album-bulk.js";
import { WorkspaceDialog } from "../components/WorkspaceDialog.js";
import { SearchArtwork } from "../components/SearchArtwork.js";
import { MusicDeduplication } from "../components/MusicDeduplication.js";
import { MusicUpcoming, type MusicUpcomingData } from "../components/MusicUpcoming.js";
import {
  Button,
  PosterCard,
  PosterGrid,
  SelectInput,
  StateChip,
  TextInput,
  Toggle,
} from "../components/ui/index.js";
import { useObserveMode } from "../lib/observe-mode.js";
import { t } from "../i18n/messages.js";
import { requireLibraryBatchAuthority } from "../lib/library-batch-authority.js";
import { MUSIC_RELEASE_TYPES, preselectMusicReleases, selectMusicReleaseType, type MusicReleaseType } from "../lib/music-release-selection.js";

interface Artist {
  sizeBytes: number | null;
  identityId: string;
  name: string;
  sortName?: unknown;
  monitored: unknown;
  monitoring?: unknown;
  albumCount: number;
  posterUrl: string | null;
  /** OM014/OM016: absent on older servers. */
  addedAt?: string;
  variousArtists?: boolean;
}
interface Album {
  sizeBytes: number | null;
  identityId: string;
  title: string;
  artistName: string;
  releaseYear: number | null;
  albumType: string;
  monitored: unknown;
  monitoring?: unknown;
  posterUrl: string | null;
  /** OM014: when the album entered the library; absent on older servers. */
  addedAt?: string;
  /** OM013: the album's artist identity; absent on older servers. */
  artistId?: string;
  /** OM004: default-edition tracks and those with a present file; absent on older servers. */
  trackCount?: number;
  presentTrackCount?: number;
  /** OM010: the album's format badge; absent on older servers, null without files. */
  quality?: { label: string | null; mixed: boolean; measured: boolean } | null;
}
interface ArtistHit {
  coverUrl: string | null;
  mbid: string;
  name: string;
  sortName: string;
  disambiguation: string | null;
  type: string | null;
  country: string | null;
  begin: string | null;
  end: string | null;
  ended: boolean;
  tags: string[];
  score: number;
  artistId: string | null;
}
type ArtistAddChoice = Pick<ArtistHit, "mbid" | "name"> & { sortName?: string };
type MusicRecommendationSeed = ListeningGapChoice & { scopeKey: string };
interface ReleaseGroup {
  coverUrl: string | null;
  mbid: string;
  title: string;
  primaryType: string | null;
  secondaryTypes: string[];
  firstReleaseDate: string | null;
  year: number | null;
  albumType: "album" | "ep" | "single" | "compilation" | "live";
  inLibrary: boolean;
}
interface ReleaseGroupPage {
  releaseGroups: ReleaseGroup[];
  offset: number;
  total: number;
  nextOffset: number | null;
  skipped: number;
}

type MusicView = "artists" | "albums" | "new" | "compilations";

/** OM014: the card's date line under the "recently added" sort. */
function addedLine(addedAt: string | undefined, sort: MusicLibrarySearch["sort"]): string | null {
  if (sort !== "added") return null;
  return addedAt ? t("musicLibraryPage.addedOn", { date: formatDate(addedAt) }) : t("musicLibraryPage.addedUnknown");
}

/** OM004: some but not all tracks of the album have a file. */
function isIncompleteAlbum(album: Album): album is Album & { trackCount: number; presentTrackCount: number } {
  return album.trackCount !== undefined && album.presentTrackCount !== undefined
    && album.presentTrackCount > 0 && album.presentTrackCount < album.trackCount;
}

/** OM010: "FLAC 24/96", "MP3 320" or "Mixed" for an album with files. */
function qualityBadge(album: Album) {
  if (!album.quality) return null;
  return album.quality.mixed ? (
    <StateChip tone="warning">{t("musicLibraryPage.qualityMixed")}</StateChip>
  ) : album.quality.label ? (
    <StateChip tone="neutral">{album.quality.label}</StateChip>
  ) : null;
}

function monitorState(monitored: boolean) {
  return monitored ? (
    <StateChip tone="wanted">{t("musicLibraryPage.monitored")}</StateChip>
  ) : (
    <StateChip tone="neutral">{t("musicLibraryPage.unmonitored")}</StateChip>
  );
}

function artistMonitoringState(artist: Artist) {
  const monitoring = resolveMusicArtistMonitoring(artist.monitored, artist.monitoring);
  return monitoring ? (
    monitorState(monitoring.stored)
  ) : (
    <StateChip tone="warning">{t("musicLibraryPage.monitoringUnavailable")}</StateChip>
  );
}

function albumMonitoringState(album: Album) {
  const monitoring = resolveMusicAlbumMonitoring(album.monitored, album.monitoring);
  if (!monitoring) return <StateChip tone="warning">{t("musicLibraryPage.monitoringUnavailable")}</StateChip>;
  return (
    <div className="flex flex-wrap justify-end gap-1" aria-label={t("musicLibraryPage.albumMonitoringState")}>
      <StateChip tone={monitoring.stored ? "wanted" : "neutral"}>
        {t("musicLibraryPage.albumPreference", { value: monitoring.stored ? t("musicLibraryPage.monitored2") : t("musicLibraryPage.unmonitored2") })}
      </StateChip>
      <StateChip tone={monitoring.effective ? "success" : "neutral"}>
        {monitoring.pausedByArtist
          ? t("musicLibraryPage.pausedByArtist")
          : monitoring.effective
            ? t("musicLibraryPage.effectiveMonitored")
            : t("musicLibraryPage.effectiveNotMonitored")}
      </StateChip>
    </div>
  );
}

export function MusicLibraryPage() {
  const qc = useQueryClient();
  const searchState = useSearch({ from: "/music" });
  const navigate = useNavigate();
  const view: MusicView =
    searchState.tab === "albums" || searchState.tab === "new" || searchState.tab === "compilations"
      ? searchState.tab
      : "artists";
  const albumView = view === "albums" || view === "compilations";
  const page = searchState.page ?? 1;
  const [artistQuery, setArtistQuery] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [recommendationSeed, setRecommendationSeed] = useState<MusicRecommendationSeed | null>(null);
  const addOpener = useRef<HTMLButtonElement | null>(null);
  const closeAdd = () => {
    setAddOpen(false);
    setRecommendationSeed(null);
    requestAnimationFrame(() => {
      if (addOpener.current?.isConnected) addOpener.current.focus();
    });
  };
  const [dedupOpen, setDedupOpen] = useState(false);
  const session = useSession();
  const isAdmin = session.data?.user.role === "admin";
  // OM013: bulk follow / unfollow of albums in the table, through the guarded per-album route
  const [selectedAlbums, setSelectedAlbums] = useState<Set<string>>(new Set());
  const toggleAlbum = (albumId: string, checked: boolean) =>
    setSelectedAlbums((current) => {
      const next = new Set(current);
      if (checked) next.add(albumId);
      else next.delete(albumId);
      return next;
    });
  const bulkFollowAlbums = async (monitored: boolean) => {
    const rows = (albums.data?.albums ?? []).filter((album) => selectedAlbums.has(album.identityId));
    const plan = albumBulkMonitoringChanges(rows, monitored);
    const outcome = await runTableBulk(plan.changes, (change) =>
      api(`/music/albums/${change.albumId}`, { method: "PATCH", body: JSON.stringify(change.body) })
    );
    void qc.invalidateQueries({ queryKey: ["music"] });
    // Albums already in the target state count as done; unknown monitoring is reported as skipped.
    return { ...outcome, requested: rows.length, succeeded: outcome.succeeded + plan.unchanged, blocked: outcome.blocked + plan.unknown };
  };
  const [notice, setNotice] = useState<string | null>(null);
  const albumParams = musicAlbumParams(searchState).toString();
  const artists = useQuery({
    queryKey: ["music", "artists"],
    queryFn: ({ signal }) => api<{ artists: Artist[] }>("/music/artists", { signal }),
    staleTime: LIST_STALE_TIME_MS,
    enabled: view === "artists",
  });
  const albums = useQuery({
    queryKey: ["music", "albums", albumParams],
    queryFn: ({ signal }) =>
      api<{ albums: Album[]; total: number; filteredTotal: number; incompleteTotal?: number; mixedTotal?: number; decadeCounts?: { decade: number; count: number }[]; offset: number; limit: number }>(
        `/music/albums?${albumParams}`,
        { signal }
      ),
    enabled: albumView,
  });
  const upcoming = useQuery({
    queryKey: ["music", "upcoming"],
    queryFn: ({ signal }) => api<MusicUpcomingData>("/music/upcoming", { signal }),
    staleTime: LIST_STALE_TIME_MS,
    enabled: view === "new",
  });
  // OM017: folders of music files nobody registered, from the last Library Integrity evidence
  const unregistered = useQuery({
    queryKey: ["workbench", "unregistered-media", "summary", "music"],
    queryFn: ({ signal }) =>
      api<{ folders: number; files: number; scannedAt: string | null }>(
        "/workbench/unregistered-media/summary?domain=music",
        { signal }
      ),
    staleTime: 5 * 60_000,
    enabled: isAdmin,
  });
  // OM016: the Various Artists pseudo-artist lives in the Compilations tab, not the grid.
  const artistRows = useMemo(
    () => (artists.data?.artists ?? []).filter((artist) => !artist.variousArtists),
    [artists.data]
  );
  // MA047: search and sort run in a worker for large libraries (same order as before)
  const artistSort = searchState.sort === "size" || searchState.sort === "added" ? searchState.sort : null;
  const artistRecords = useMemo(
    () =>
      artistRows.map((artist) => {
        const name = resolveMusicSortName(artist.sortName) ?? artist.name;
        const primary =
          artistSort === "size"
            ? typeof artist.sizeBytes === "number" && artist.sizeBytes >= 0
              ? artist.sizeBytes
              : null
            : artistSort === "added"
              ? artist.addedAt && Number.isFinite(Date.parse(artist.addedAt))
                ? Date.parse(artist.addedAt)
                : null
              : null;
        return {
          text: artist.name.toLocaleLowerCase(),
          keys: artistSort ? [primary, name, artist.identityId] : [name, artist.identityId],
        };
      }),
    [artistRows, artistSort]
  );
  const artistSteps = useMemo<OrderStep[]>(
    () =>
      artistSort
        ? [
            { kind: "number", dir: searchState.order ?? "desc" },
            { kind: "text", dir: "asc" },
            { kind: "text", dir: "asc" },
          ]
        : [
            { kind: "text", dir: "asc" },
            { kind: "text", dir: "asc" },
          ],
    [artistSort, searchState.order]
  );
  const artistOrder = useWorkerOrder(artistRecords, artistQuery, artistSteps);
  const visibleArtists = useMemo(
    () => artistOrder.flatMap((index) => (artistRows[index] ? [artistRows[index]] : [])),
    [artistOrder, artistRows]
  );
  const artistTotal = (artists.data?.artists ?? []).filter((artist) => !artist.variousArtists).length;
  const update = (patch: Partial<MusicLibrarySearch>) =>
    void navigate({ to: "/music", search: { ...searchState, ...patch } });
  const actions = (
    <div className="flex flex-wrap items-center gap-1.5">
      <Button
        variant="primary"
        onClick={(event) => {
          setRecommendationSeed(null);
          addOpener.current = event.currentTarget;
          setAddOpen(true);
        }}
      >{t("musicLibraryPage.addArtist")}</Button>
      <Link
        to="/wanted"
        search={{ domain: "music", state: "missing" }}
        className="flex min-h-11 items-center rounded-control border border-rule px-3 py-2 text-meta text-ink-2 hover:bg-interactive hover:text-ink md:min-h-8 md:py-1.5"
      >{t("musicLibraryPage.wanted")}</Link>
      <Button variant="secondary" onClick={() => setDedupOpen(true)}>{t("musicLibraryPage.duplicates")}</Button>
      {(unregistered.data?.folders ?? 0) > 0 && (
        <Link
          to="/workbench"
          search={{ integrity: "unknown", domain: "music" }}
          className="flex min-h-11 items-center rounded-control border border-warning/50 px-3 py-2 text-meta text-ink-2 hover:bg-interactive hover:text-ink md:min-h-8 md:py-1.5"
        >
          {unregistered.data!.folders === 1
            ? t("unregisteredFilter.musicFolders.one")
            : t("unregisteredFilter.musicFolders", { count: unregistered.data!.folders })}
        </Link>
      )}
    </div>
  );
  const viewBar = (
    <div className="grid gap-2">
      <LibraryFilterBar>
        <div
          role="group"
          aria-label={t("musicLibraryPage.musicLibraryView")}
          className="flex overflow-hidden rounded-control border border-rule"
        >
          <button
            type="button"
            aria-pressed={view === "artists"}
            onClick={() =>
              update({ tab: undefined, page: undefined, q: undefined, monitored: undefined, decade: undefined })
            }
            className={`min-h-8 px-3 text-meta ${view === "artists" ? "bg-interactive font-medium text-ink shadow-e1" : "text-ink-3 hover:text-ink"}`}
          >{t("musicLibraryPage.artists")}</button>
          <button
            type="button"
            aria-pressed={view === "albums"}
            onClick={() => update({ tab: "albums", page: undefined })}
            className={`min-h-8 px-3 text-meta ${view === "albums" ? "bg-interactive font-medium text-ink shadow-e1" : "text-ink-3 hover:text-ink"}`}
          >{t("musicLibraryPage.albums")}</button>
          <Button
            variant="ghost"
            aria-pressed={view === "new"}
            onClick={() => update({ tab: "new", page: undefined, q: undefined, monitored: undefined, complete: undefined })}
            className={`rounded-none ${view === "new" ? "bg-interactive font-medium text-ink shadow-e1" : "text-ink-3 hover:text-ink"}`}
          >{t("musicUpcoming.tab")}</Button>
          <Button
            variant="ghost"
            aria-pressed={view === "compilations"}
            onClick={() => update({ tab: "compilations", page: undefined, complete: undefined })}
            className={`rounded-none ${view === "compilations" ? "bg-interactive font-medium text-ink shadow-e1" : "text-ink-3 hover:text-ink"}`}
          >{t("musicLibraryPage.compilations")}</Button>
        </div>
        {view === "new" ? null : view === "artists" ? (
          <TextInput
            type="search"
            aria-label={t("musicLibraryPage.filterArtists")}
            value={artistQuery}
            onChange={(event) => setArtistQuery(event.target.value)}
            placeholder={t("musicLibraryPage.artistName")}
            className="min-w-[min(100%,18rem)] flex-1 sm:max-w-sm"
          />
        ) : (
          <>
            <TextInput
              // Remount when the URL changes, so clearing the search chip also clears the field.
              key={searchState.q ?? ""}
              type="search"
              aria-label={t("musicLibraryPage.albumTitleOrArtist")}
              defaultValue={searchState.q ?? ""}
              placeholder={t("musicLibraryPage.albumTitleOrArtist")}
              className="min-w-[min(100%,18rem)] flex-1 sm:max-w-sm"
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  update({ q: event.currentTarget.value.trim() || undefined, page: undefined });
                }
              }}
            />
            <SelectInput
              aria-label={t("musicLibraryPage.albumPreference2")}
              className="w-auto min-w-40"
              value={searchState.monitored ?? "all"}
              onChange={(event) =>
                update({
                  monitored:
                    event.target.value === "all"
                      ? undefined
                      : (event.target.value as "monitored" | "unmonitored"),
                  page: undefined,
                })
              }
            >
              <option value="all">{t("musicLibraryPage.anyPreference")}</option>
              <option value="monitored">{t("musicLibraryPage.monitoredPreference")}</option>
              <option value="unmonitored">{t("musicLibraryPage.unmonitoredPreference")}</option>
            </SelectInput>
            {searchState.complete === "incomplete" || (albums.data?.incompleteTotal ?? 0) > 0 ? (
              <Button
                variant={searchState.complete === "incomplete" ? "primary" : "ghost"}
                aria-pressed={searchState.complete === "incomplete"}
                onClick={() =>
                  update({
                    complete: searchState.complete === "incomplete" ? undefined : "incomplete",
                    page: undefined,
                  })
                }
              >
                {t("musicLibraryPage.incompleteAlbums")}
                {albums.data?.incompleteTotal !== undefined && (
                  <span className={searchState.complete === "incomplete" ? "" : "text-ink-3"}>
                    {formatNumber(albums.data.incompleteTotal)}
                  </span>
                )}
              </Button>
            ) : null}
            {searchState.quality === "mixed" || (albums.data?.mixedTotal ?? 0) > 0 ? (
              <Button
                variant={searchState.quality === "mixed" ? "primary" : "ghost"}
                aria-pressed={searchState.quality === "mixed"}
                onClick={() =>
                  update({ quality: searchState.quality === "mixed" ? undefined : "mixed", page: undefined })
                }
              >
                {t("musicLibraryPage.mixedQualityAlbums")}
                {albums.data?.mixedTotal !== undefined && (
                  <span className={searchState.quality === "mixed" ? "" : "text-ink-3"}>
                    {formatNumber(albums.data.mixedTotal)}
                  </span>
                )}
              </Button>
            ) : null}
            {(albums.data?.decadeCounts?.length ?? 0) > 0 && (
              <div role="group" aria-label={t("musicDecades.group")} className="flex flex-wrap gap-1">
                {(albums.data?.decadeCounts ?? []).map((row) => (
                  <Button
                    key={row.decade}
                    variant={searchState.decade === row.decade ? "primary" : "ghost"}
                    aria-pressed={searchState.decade === row.decade}
                    onClick={() =>
                      update({ decade: searchState.decade === row.decade ? undefined : row.decade, page: undefined })
                    }
                  >
                    {t("musicDecades.chip", { label: decadeChipLabel(row.decade), count: formatNumber(row.count) })}
                  </Button>
                ))}
              </div>
            )}
          </>
        )}
        {view !== "new" && (
          <label className="flex min-w-0 items-center gap-1.5 text-meta text-ink-3">
            <span className="hidden uppercase tracking-label lg:inline">{t("musicLibraryPage.sortMusic")}</span>
            <SelectInput
              aria-label={t("musicLibraryPage.sortMusic")}
              className="w-auto max-w-full"
              value={musicSortChoice(searchState)}
              onChange={(event) => update({ ...musicSortPatch(event.target.value), page: undefined })}
            >
              <option value="default">{t("residual.default_order_f44484")}</option>
              <option value="added-desc">{t("musicLibraryPage.sortAddedNewest")}</option>
              <option value="added-asc">{t("musicLibraryPage.sortAddedOldest")}</option>
              <option value="size-desc">{t("sizeSort.sizeLargestFirst")}</option>
              <option value="size-asc">{t("sizeSort.sizeSmallestFirst")}</option>
            </SelectInput>
          </label>
        )}
        <span className="ml-auto text-meta text-ink-3">
          {view === "new"
            ? upcoming.data ? t("musicUpcoming.count", { count: upcoming.data.releases.length }) : ""
            : view === "artists"
            ? !artists.data
              ? ""
              : t("musicLibraryPage.ofArtists", { length: visibleArtists.length, length2: artistTotal })
            : albums.data
              ? t("musicLibraryPage.matchingTotal", { filteredTotal: albums.data.filteredTotal, total: albums.data.total })
              : t("musicLibraryPage.loadingAlbums")}
        </span>
      </LibraryFilterBar>
      {albumView && (
        <ActiveFilterChips
          filters={[
            activeFilter("search", Boolean(searchState.q), t("library.filters.search", { value: searchState.q ?? "" }), () =>
              update({ q: undefined, page: undefined }),
            ),
            activeFilter(
              "preference",
              searchState.monitored !== undefined,
              t(
                searchState.monitored === "monitored"
                  ? "musicLibraryPage.monitoredPreference"
                  : "musicLibraryPage.unmonitoredPreference",
              ),
              () => update({ monitored: undefined, page: undefined }),
            ),
            activeFilter(
              "complete",
              searchState.complete === "incomplete",
              t("musicLibraryPage.incompleteAlbums"),
              () => update({ complete: undefined, page: undefined }),
            ),
            activeFilter(
              "quality",
              searchState.quality === "mixed",
              t("musicLibraryPage.mixedQualityAlbums"),
              () => update({ quality: undefined, page: undefined }),
            ),
            activeFilter(
              "decade",
              searchState.decade !== undefined,
              t("musicDecades.active", { label: decadeChipLabel(searchState.decade ?? 0) }),
              () => update({ decade: undefined, page: undefined }),
            ),
          ]}
        />
      )}
      {notice && (
        <p
          role="status"
          className="border-l-2 border-info bg-info/5 px-3 py-2 text-meta text-ink-2"
        >
          {notice}
        </p>
      )}
      <MusicPlaylists />
      <ListeningGapPanel onReview={(choice, opener) => { const scope = mixedReadScope(session.isSuccess ? session.data : undefined); if (!scope || session.isFetching || session.data?.user.role !== "admin" || !isCurrentMixedReadScope(qc, scope)) return; addOpener.current = opener; setRecommendationSeed({ ...choice, scopeKey: JSON.stringify([...scope, session.data.user.role]) }); setAddOpen(true); }} />
    </div>
  );

  // One heading for every Music view (artists, albums, new and upcoming).
  const stackHeading = { title: t("musicLibraryPage.music") };
  const library =
    view === "new" ? (
      <MediaLibraryStack
        {...stackHeading}
        subtitle={t("musicUpcoming.subtitle")}
        storageKey="mediarr.music.upcoming.density"
        query={upcoming}
        count={upcoming.data?.releases.length}
        isEmpty={(data) => data.releases.length === 0}
        emptyText={t("musicUpcoming.empty")}
        actions={actions}
        toolbar={viewBar}
        renderGrid={(data) => <MusicUpcoming data={data} />}
      />
    ) : view === "artists" ? (
      <MediaLibraryStack
        {...stackHeading}
        subtitle={t("musicLibraryPage.artistsDiscographiesAndMonitoredReleases")}
        storageKey="mediarr.music.artists.density"
        query={artists}
        count={artistTotal}
        isEmpty={() => artistTotal === 0}
        emptyText={t("musicLibraryPage.noArtistsYetAddAn")}
        actions={actions}
        toolbar={viewBar}
        renderTable={() => (
          <div className="border-t border-rule">
            <LibraryTable minWidth={720}>
              <thead>
                <tr className="border-b border-rule text-left text-label uppercase tracking-label text-ink-3">
                  <th className="py-2 pr-3 font-medium">{t("musicLibraryPage.artist")}</th>
                  <th className="w-28 py-2 pr-3 text-right font-medium">{t("musicLibraryPage.albums")}</th>
                  <th className="w-28 py-2 pr-3 text-right font-medium">{t("musicLibraryPage.sizeOnDisk")}</th>
                  <th className="w-28 py-2 text-right font-medium">{t("musicLibraryPage.state")}</th>
                </tr>
              </thead>
              <tbody>
                {visibleArtists.map((artist) => (
                  <tr
                    key={artist.identityId}
                    className="border-b border-rule align-middle hover:bg-interactive/30"
                  >
                    <td className="py-2 pr-3">
                      <Link
                        to="/music/artists/$id"
                        params={{ id: artist.identityId }}
                        className="font-medium text-ink outline-none hover:text-accent focus-visible:ring-2 focus-visible:ring-accent"
                      >
                        {artist.name}
                      </Link>
                    </td>
                    <td className="py-2 pr-3 text-right text-meta text-ink-2">
                      {artist.albumCount}
                    </td>
                    <td className="py-2 pr-3 text-right text-meta text-ink-2">
                      {artist.sizeBytes == null ? t("musicLibraryPage.unknown") : formatBytes(artist.sizeBytes)}
                    </td>
                    <td className="py-2 text-right">{artistMonitoringState(artist)}</td>
                  </tr>
                ))}
              </tbody>
            </LibraryTable>
          </div>
        )}
        renderGrid={(_data, dense) => (
          <PosterGrid dense={dense} minCardWidth={170}>
            {visibleArtists.map((artist) => (
              <Link
                key={artist.identityId}
                to="/music/artists/$id"
                params={{ id: artist.identityId }}
                className="rounded-panel outline-none focus-visible:ring-2 focus-visible:ring-accent"
              >
                <PosterCard
                  aspect="square"
                  title={artist.name}
                  subtitle={[t(artist.albumCount === 1 ? "musicLibraryPage.albumCountOne" : "musicLibraryPage.albumCount", { count: artist.albumCount }), cardSize(artist.sizeBytes, t("musicTrackFiles.sizeUnknown")), addedLine(artist.addedAt, searchState.sort)].filter(Boolean).join(" · ")}
                  posterUrl={artist.posterUrl}
                  state={artistMonitoringState(artist)}
                />
              </Link>
            ))}
          </PosterGrid>
        )}
      />
    ) : (
      <MediaLibraryStack
        {...stackHeading}
        subtitle={t(view === "compilations" ? "musicLibraryPage.compilationsSubtitle" : "musicLibraryPage.albumPreferencesAndTheirEffective")}
        storageKey="mediarr.music.albums.density"
        query={albums}
        count={view === "compilations" ? albums.data?.filteredTotal : albums.data?.total}
        isEmpty={(data) => data.albums.length === 0}
        emptyText={t(view === "compilations" ? "musicLibraryPage.compilationsEmpty" : "musicLibraryPage.noAlbumsMatchTheseFilters")}
        actions={actions}
        toolbar={viewBar}
        renderTable={(data) => (
          <div>
            <div className="border-t border-rule">
              <TableBulkBar
                label={t("tableBulk.region", { domain: t("musicLibraryPage.albums") })}
                isAdmin={isAdmin}
                selectedCount={data.albums.filter((album) => selectedAlbums.has(album.identityId)).length}
                onClear={() => setSelectedAlbums(new Set())}
                actions={[
                  { key: "follow", label: t("tableBulk.follow"), run: () => bulkFollowAlbums(true) },
                  { key: "unfollow", label: t("tableBulk.unfollow"), run: () => bulkFollowAlbums(false) },
                ]}
              />
              <LibraryTable minWidth={1060}>
                <thead>
                  <tr className="border-b border-rule text-left text-label uppercase tracking-label text-ink-3">
                    {isAdmin && (
                      <th className="w-10 py-2 pr-2 font-medium">
                        <BulkAllCheckbox
                          visibleIds={data.albums.map((album) => album.identityId)}
                          selected={selectedAlbums}
                          onChange={(ids) => setSelectedAlbums(new Set(ids))}
                        />
                      </th>
                    )}
                    <th className="py-2 pr-3 font-medium">{t("musicLibraryPage.album")}</th>
                    <th className="w-48 py-2 pr-3 font-medium">{t("musicLibraryPage.artist")}</th>
                    <th className="w-24 py-2 pr-3 text-right font-medium">{t("musicLibraryPage.year")}</th>
                    <th className="w-28 py-2 pr-3 font-medium">{t("musicLibraryPage.type")}</th>
                    <th className="w-32 py-2 pr-3 font-medium">{t("musicLibraryPage.format")}</th>
                    <th className="w-28 py-2 pr-3 text-right font-medium">{t("musicLibraryPage.sizeOnDisk")}</th>
                    <th className="w-60 py-2 text-right font-medium">{t("musicLibraryPage.monitoring")}</th>
                  </tr>
                </thead>
                <tbody>
                  {data.albums.map((album) => (
                    <tr
                      key={album.identityId}
                      className="border-b border-rule align-middle hover:bg-interactive/30"
                    >
                      {isAdmin && (
                        <td className="py-2 pr-2">
                          <BulkRowCheckbox
                            checked={selectedAlbums.has(album.identityId)}
                            label={t("tableBulk.selectRow", { title: album.title })}
                            onChange={(checked) => toggleAlbum(album.identityId, checked)}
                          />
                        </td>
                      )}
                      <td className="py-2 pr-3">
                        <MusicAlbumLink
                          artistId={album.artistId}
                          className="font-medium text-ink outline-none hover:text-accent focus-visible:ring-2 focus-visible:ring-accent"
                        >
                          <span className="font-medium">{album.title}</span>
                        </MusicAlbumLink>
                        {isIncompleteAlbum(album) && (
                          <span className="block text-meta text-warning">
                            {t("musicLibraryPage.tracksPresent", { present: album.presentTrackCount, total: album.trackCount })}
                          </span>
                        )}
                        {addedLine(album.addedAt, searchState.sort) && (
                          <span className="block text-meta text-ink-3">{addedLine(album.addedAt, searchState.sort)}</span>
                        )}
                      </td>
                      <td className="py-2 pr-3 text-ink-2">{album.artistName}</td>
                      <td className="py-2 pr-3 text-right text-meta text-ink-2">
                        {album.releaseYear ?? "—"}
                      </td>
                      <td className="py-2 pr-3 text-ink-2">{album.albumType}</td>
                      <td className="py-2 pr-3">{qualityBadge(album) ?? <span className="text-meta text-ink-3">—</span>}</td>
                      <td className="py-2 pr-3 text-right text-meta text-ink-2">
                        {album.sizeBytes == null ? t("musicLibraryPage.unknown") : formatBytes(album.sizeBytes)}
                      </td>
                      <td className="py-2 text-right">{albumMonitoringState(album)}</td>
                    </tr>
                  ))}
                </tbody>
              </LibraryTable>
            </div>
            <MusicPagination
              page={page}
              data={data}
              busy={albums.isFetching}
              onPage={(next) => update({ page: next === 1 ? undefined : next })}
            />
          </div>
        )}
        renderGrid={(data, dense) => (
          <div>
            <PosterGrid dense={dense} minCardWidth={170}>
              {data.albums.map((album) => (
                <MusicAlbumLink
                  key={album.identityId}
                  artistId={album.artistId}
                  className="rounded-panel outline-none focus-visible:ring-2 focus-visible:ring-accent"
                >
                <PosterCard
                  aspect="square"
                  title={album.title}
                  subtitle={[
                    album.artistName,
                    cardSize(album.sizeBytes, t("musicTrackFiles.sizeUnknown")),
                    album.releaseYear,
                    album.albumType !== "album" ? album.albumType : null,
                    addedLine(album.addedAt, searchState.sort),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                  posterUrl={album.posterUrl}
                  state={
                    <div className="flex flex-wrap justify-end gap-1">
                      {qualityBadge(album)}
                      {albumMonitoringState(album)}
                    </div>
                  }
                />
                </MusicAlbumLink>
              ))}
            </PosterGrid>
            <MusicPagination
              page={page}
              data={data}
              busy={albums.isFetching}
              onPage={(next) => update({ page: next === 1 ? undefined : next })}
            />
          </div>
        )}
      />
    );

  return (
    <>
      {library}
      <AddArtistDialog
        open={addOpen}
        {...(recommendationSeed?.scopeKey === JSON.stringify([...(mixedReadScope(session.isSuccess ? session.data : undefined) ?? []), session.data?.user.role]) ? { initialRecommendation: recommendationSeed } : {})}
        onClose={closeAdd}
        onAdded={() => {
          closeAdd();
          setNotice(t("residual.verified_music_add_requests_completed_fe0b0e"));
          void qc.invalidateQueries({ queryKey: ["music"] });
        }}
      />
      <WorkspaceDialog
        open={dedupOpen}
        onClose={() => setDedupOpen(false)}
        title={t("musicLibraryPage.musicDuplicateReview")}
        description={t("musicLibraryPage.reviewDuplicateCandidatesUsingThe")}
        width="4xl"
      >
        <MusicDeduplication />
      </WorkspaceDialog>
    </>
  );
}

function MusicPagination({
  page,
  data,
  busy,
  onPage,
}: {
  page: number;
  data: { albums: Album[]; total: number; filteredTotal: number; offset: number; limit: number };
  busy: boolean;
  onPage: (page: number) => void;
}) {
  return (
    <nav
      aria-label={t("musicLibraryPage.albumPagination")}
      className="mt-3 flex items-center justify-between gap-3 border-t border-rule pt-2"
    >
      <Button
        variant="secondary"
        disabled={page === 1 || busy}
        onClick={() => onPage(Math.max(1, page - 1))}
      >{t("musicLibraryPage.previousPage")}</Button>
      <span className="text-meta text-ink-3">
        {t("musicLibraryPage.ofMatching", { value: data.albums.length ? data.offset + 1 : 0, offset: data.offset + data.albums.length, filteredTotal: data.filteredTotal })}</span>
      <Button
        variant="secondary"
        disabled={busy || data.offset + data.albums.length >= data.filteredTotal}
        onClick={() => onPage(page + 1)}
      >{t("musicLibraryPage.nextPage")}</Button>
    </nav>
  );
}

function AddArtistDialog(props: {
  initialRecommendation?: MusicRecommendationSeed;
  open: boolean;
  onClose: () => void;
  onAdded: () => void;
}) {
  const session = useSession();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  return <ScopedAddArtistDialog key={`${scope?.[0]}:${scope?.[1]}:${session.data?.user.role}:${props.initialRecommendation?.releaseGroupMbid ?? ""}`} {...props} />;
}

function ScopedAddArtistDialog({
  initialRecommendation,
  open,
  onClose,
  onAdded,
}: {
  initialRecommendation?: MusicRecommendationSeed;
  open: boolean;
  onClose: () => void;
  onAdded: () => void;
}) {
  const session = useSession();
  const qc = useQueryClient();
  const scope = mixedReadScope(session.isSuccess ? session.data : undefined);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const isAdmin = session.data?.user.role === "admin";
  const observe = useObserveMode({ enabled: open && isAdmin });
  const canAdd = isAdmin && observe.isSuccess && !observe.data.observe;
  const seenGroups = useRef(new Set<string>());
  const [typed, setTyped] = useState("");
  const q = useDebouncedValue(typed.trim(), 350);
  const [picked, setPicked] = useState<ArtistAddChoice | null>(() => initialRecommendation ? { mbid: initialRecommendation.artistMbid, name: initialRecommendation.artistName } : null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [releaseTypes, setReleaseTypes] = useState<Set<MusicReleaseType>>(new Set(["album"]));
  const [monitored, setMonitored] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const actorId = session.data?.user.id ?? null;
  const [requestState, setRequestState] = useState<{
    actorId: string | null;
    ids: string[];
    dismissed: string[];
  }>({
    actorId: null,
    ids: [],
    dismissed: [],
  });
  const requestIds = requestState.actorId === actorId ? requestState.ids : [];
  const retained = useQuery({
    queryKey: ["music-add-retained", actorId],
    queryFn: async ({ signal }) =>
      parseVerifiedMusicAddList(await api<unknown>("/music/add-requests", { signal })),
    enabled: open && isAdmin && actorId !== null,
    retry: false,
    staleTime: 0,
    refetchOnMount: "always",
  });
  useEffect(() => {
    if (!open || !actorId) return;
    let ids: string[] = [];
    let dismissed: string[] = [];
    try {
      ids = musicAddRequestIds(localStorage.getItem(musicAddStorageKey(actorId)));
      dismissed = musicAddRequestIds(
        localStorage.getItem(`${musicAddStorageKey(actorId)}.dismissed`)
      );
    } catch {
      /* Server history remains authoritative. */
    }
    setRequestState({ actorId, ids, dismissed });
  }, [open, actorId]);
  useEffect(() => {
    if (!open || !actorId || !retained.data) return;
    setRequestState((current) => {
      const dismissed = current.actorId === actorId ? current.dismissed : [];
      const retainedIds = retained.data
        .filter(
          (request) =>
            request.status !== "applied" &&
            (!dismissed.includes(request.requestId) ||
              request.status === "queued" ||
              request.status === "verifying")
        )
        .map((request) => request.requestId);
      const ids = [
        ...new Set([...(current.actorId === actorId ? current.ids : []), ...retainedIds]),
      ].slice(0, 64);
      return current.actorId === actorId && JSON.stringify(current.ids) === JSON.stringify(ids)
        ? current
        : { actorId, ids, dismissed };
    });
  }, [open, actorId, retained.data]);
  useEffect(() => {
    if (!actorId || requestState.actorId !== actorId) return;
    try {
      localStorage.setItem(musicAddStorageKey(actorId), JSON.stringify(requestState.ids));
      localStorage.setItem(
        `${musicAddStorageKey(actorId)}.dismissed`,
        JSON.stringify(requestState.dismissed)
      );
    } catch {
      /* Server history preserves queued work. */
    }
  }, [actorId, requestState]);
  const search = useQuery({
    queryKey: ["music-search", q, ...(scope ?? [])],
    queryFn: ({ signal }) =>
      api<{ results: ArtistHit[] }>(`/music/search/artists?q=${encodeURIComponent(q)}&limit=10`, { signal }),
    enabled: scope !== null && open && q.length >= 2 && !picked,
    retry: false,
  });
  const groups = useInfiniteQuery({
    queryKey: ["music-release-groups", picked?.mbid, ...(scope ?? [])],
    initialPageParam: 0,
    queryFn: ({ pageParam, signal }) =>
      api<ReleaseGroupPage>(
        `/music/search/artists/${picked!.mbid}/release-groups?offset=${pageParam}`,
        { signal }
      ),
    getNextPageParam: (pageResult) => pageResult.nextOffset ?? undefined,
    enabled: scope !== null && open && picked != null,
    retry: false,
  });
  const releaseGroups = useMemo(() => {
    const map = new Map<string, ReleaseGroup>();
    for (const pageResult of groups.data?.pages ?? [])
      for (const group of pageResult.releaseGroups) map.set(group.mbid, group);
    return [...map.values()].sort((a, b) =>
      (b.firstReleaseDate ?? "").localeCompare(a.firstReleaseDate ?? "")
    );
  }, [groups.data]);
  useEffect(() => {
    const fresh = releaseGroups.filter((group) => !seenGroups.current.has(group.mbid));
    for (const group of fresh) seenGroups.current.add(group.mbid);
    if (fresh.length) {
      if (initialRecommendation && picked?.mbid === initialRecommendation.artistMbid) {
        setSelected(current => preselectListeningRecommendation(current, fresh, initialRecommendation, picked.mbid));
      } else setSelected(current => preselectMusicReleases(current, fresh, releaseTypes));
    }
  }, [releaseGroups, releaseTypes, initialRecommendation, picked?.mbid]);
  const chooseArtist = (hit: ArtistHit | null) => {
    setSelected(new Set());
    setReleaseTypes(new Set(["album"]));
    seenGroups.current.clear();
    setError(null);
    setPicked(hit);
  };
  const add = useMutation({
    mutationFn: async () => {
      if (!canAdd || !picked || !scope || !actorId || !retained.isSuccess || requestIds.length > 0 || !groups.isSuccess || groups.isFetching)
        throw new Error(t("musicLibraryPage.addingArtistsRequiresAnAdministrator"));
      const chosen = releaseGroups.filter((group) => selected.has(group.mbid) && !group.inLibrary);
      const batches = chosen.length
        ? Array.from({ length: Math.ceil(chosen.length / 500) }, (_, index) =>
            chosen.slice(index * 500, (index + 1) * 500)
          )
        : [[]];
      if (batches.length > 64) throw new Error(t("musicLibraryPage.musicAddRequestLimitReached"));
      for (const batch of batches) {
        if (!alive.current) throw new Error(t("libraryMassEdit.reviewRequired"));
        requireLibraryBatchAuthority(qc, scope, true);
        const queued = parseVerifiedMusicAdd(
          await api<unknown>("/music/artists/from-musicbrainz/verified", {
            method: "POST",
            body: JSON.stringify({
              mbid: picked.mbid,
              name: picked.name,
              sortName: picked.sortName,
              monitored,
              releaseGroups: batch.map((group) => ({
                mbid: group.mbid,
                title: group.title,
                albumType: group.albumType,
                year: group.year,
                firstReleaseDate: group.firstReleaseDate,
                monitored: true,
                primaryType: group.primaryType,
                secondaryTypes: group.secondaryTypes,
              })),
            }),
          })
        );
        setRequestState((current) => ({
          actorId,
          dismissed: current.actorId === actorId ? current.dismissed : [],
          ids: [
            ...new Set([...(current.actorId === actorId ? current.ids : []), queued.requestId]),
          ],
        }));
      }
    },
    onSuccess: () => {
      if (!alive.current || !scope || !isCurrentMixedReadScope(qc, scope)) return;
      setTyped("");
      setPicked(null);
      setSelected(new Set());
      setReleaseTypes(new Set(["album"]));
      seenGroups.current.clear();
      setError(null);
    },
    onError: (cause: unknown) => {
      if (!alive.current || !scope || !isCurrentMixedReadScope(qc, scope)) return;
      setError(
        cause instanceof ApiRequestError
          ? cause.message
          : cause instanceof Error
            ? cause.message
            : t("residual.artist_could_not_be_added_002773")
      );
    },
  });
  return (
    <WorkspaceDialog
      open={open}
      onClose={onClose}
      title={t("musicLibraryPage.addArtistOrReleases")}
      description={t("musicLibraryPage.findAnArtistInMusicbrainz")}
      width="4xl"
    >
      {retained.isError && requestIds.length === 0 && (
        <div
          role="alert"
          className="mb-3 flex items-center justify-between gap-3 text-meta text-danger"
        >
          <span>{t("musicLibraryPage.retainedMusicAddRequestsCould")}</span>
          <Button
            variant="secondary"
            disabled={retained.isFetching}
            onClick={() => void retained.refetch()}
          >{t("musicLibraryPage.retry")}</Button>
        </div>
      )}
      {error && requestIds.length > 0 && (
        <p role="alert" className="mb-3 text-meta text-danger">{t("musicLibraryPage.someSelectionsWereNotQueued", { error })}
        </p>
      )}
      {requestIds.length > 0 && actorId && isAdmin ? (
        <VerifiedMusicAddProgress
          actorId={actorId}
          ids={requestIds}
          canChange={canAdd && !add.isPending}
          onForgetMissing={(missing) =>
            setRequestState((current) => ({
              ...current,
              ids: current.ids.filter((id) => !missing.includes(id)),
            }))
          }
          onDone={() => {
            setRequestState((current) => ({ ...current, actorId, ids: [] }));
            if (!error) onAdded();
            else void retained.refetch();
          }}
          onDismiss={() =>
            setRequestState((current) => ({
              actorId,
              ids: [],
              dismissed: [...new Set([...current.dismissed, ...current.ids])].slice(-64),
            }))
          }
        />
      ) : !picked ? (
        <div className="grid gap-3">
          <TextInput
            autoFocus
            type="search"
            value={typed}
            onChange={(event) => setTyped(event.target.value)}
            aria-label={t("musicLibraryPage.artistName")}
            placeholder={t("musicLibraryPage.artistName")}
          />
          {q.length >= 2 && (
            <div className="overflow-hidden border-y border-rule">
              {search.isPending ? (
                <p className="px-3 py-3 text-ui text-ink-3">{t("musicLibraryPage.searchingMusicbrainz")}</p>
              ) : search.isError ? (
                <p className="px-3 py-3 text-ui text-danger">{t("musicLibraryPage.musicbrainzSearchFailed")}</p>
              ) : (search.data?.results ?? []).length === 0 ? (
                <p className="px-3 py-3 text-ui text-ink-3">{t("musicLibraryPage.noMatchingArtists")}</p>
              ) : (
                <ul className="divide-y divide-rule">
                  {search.data!.results.map((hit) => (
                    <li key={hit.mbid} className="flex items-center gap-3 px-2 py-2">
                      <SearchArtwork url={hit.coverUrl} className="h-12 w-12" />
                      <div className="min-w-0 flex-1">
                        <p className="truncate text-ui font-medium">
                          <span>{hit.name}</span>
                          {hit.disambiguation ? (
                            <span className="ml-1.5 font-normal text-ink-2">({hit.disambiguation})</span>
                          ) : null}
                        </p>
                        <p className="truncate text-meta text-ink-3">
                          {[artistHitFacts(hit), hit.tags.slice(0, 3).join(", ")]
                            .filter(Boolean)
                            .join(" · ")}
                        </p>
                      </div>
                      {hit.artistId && <StateChip tone="success">{t("musicLibraryPage.inLibrary")}</StateChip>}
                      <Button variant="secondary" onClick={() => chooseArtist(hit)}>
                        {hit.artistId ? t("musicLibraryPage.addReleases") : t("musicLibraryPage.choose")}
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      ) : (
        <div className="grid gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-rule pb-2">
            <div>
              <h3 className="text-title font-semibold">{picked.name}</h3>
              <p className="text-meta text-ink-3">
                {t("musicLibraryPage.releaseGroupsLoaded", { length: releaseGroups.length })}</p>
            </div>
            <Toggle
              id="music-dialog-monitored"
              label={t("musicLibraryPage.monitorArtist")}
              checked={monitored}
              onChange={setMonitored}
              disabled={add.isPending}
            />
          </div>
          <fieldset disabled={add.isPending || !groups.isSuccess || groups.isFetching} className="min-w-0 rounded-panel border border-rule p-3">
            <legend className="px-1 text-ui font-medium">{t("musicLibraryPage.preselectTypes")}</legend>
            <p className="mb-2 text-meta text-ink-3">{t("musicLibraryPage.preselectTypesHint")}</p>
            <div className="flex flex-wrap gap-x-4 gap-y-1">
              {MUSIC_RELEASE_TYPES.map(type => (
                <Toggle key={type} id={`music-release-type-${type}`} checked={releaseTypes.has(type)}
                    label={`${t(`musicLibraryPage.releaseType.${type}`)} · ${t("musicLibraryPage.typeLoaded", { count: releaseGroups.filter(group => group.albumType === type && !group.inLibrary).length })}`}
                    onChange={enabled => {
                      setReleaseTypes(current => { const next = new Set(current); if (enabled) next.add(type); else next.delete(type); return next; });
                      setSelected(current => selectMusicReleaseType(current, releaseGroups, type, enabled));
                    }} />
              ))}
            </div>
          </fieldset>
          {groups.isPending ? (
            <p className="text-ui text-ink-3">{t("musicLibraryPage.loadingReleaseGroups")}</p>
          ) : groups.isError ? (
            <div role="alert" className="flex flex-wrap items-center gap-2 text-ui text-danger">
              <span>{t("musicLibraryPage.releaseGroupsFailed")}</span>
              <Button variant="secondary" disabled={groups.isFetching} onClick={() => void groups.refetch()}>{t("musicLibraryPage.retry")}</Button>
            </div>
          ) : (
            <div className="max-h-[48vh] overflow-y-auto border-y border-rule">
              {releaseGroups.map((group) => (
                <label
                  key={group.mbid}
                  className="flex items-center gap-3 border-b border-rule px-2 py-2 last:border-b-0 hover:bg-interactive/30"
                >
                  <input
                    type="checkbox"
                    checked={group.inLibrary || selected.has(group.mbid)}
                    disabled={group.inLibrary || add.isPending || groups.isFetching}
                    onChange={() =>
                      setSelected((current) => {
                        const next = new Set(current);
                        if (next.has(group.mbid)) next.delete(group.mbid);
                        else next.add(group.mbid);
                        return next;
                      })
                    }
                  />
                  <SearchArtwork url={group.coverUrl} className="h-12 w-12" />
                  <span className="min-w-0 flex-1">
                    <span className="block truncate text-ui font-medium">{group.title}</span>
                    <span className="text-meta text-ink-3">
                      {[
                        t(`musicLibraryPage.releaseType.${group.albumType}`),
                        musicReleaseDateLabel(group.firstReleaseDate, group.year),
                        group.inLibrary ? t("musicLibraryPage.inLibrary") : null,
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    </span>
                  </span>
                </label>
              ))}
            </div>
          )}
          {groups.hasNextPage && (
            <Button
              variant="secondary"
              disabled={groups.isFetching || add.isPending}
              onClick={() => void groups.fetchNextPage()}
            >
              {groups.isFetchingNextPage ? t("musicLibraryPage.loading") : t("musicLibraryPage.loadMoreReleaseGroups")}
            </Button>
          )}
          {!canAdd && (
            <p className="text-meta text-warning">{t("musicLibraryPage.addingRequiresAnAdministratorWith")}</p>
          )}
          {error && (
            <p role="alert" className="text-meta text-danger">
              {error}
            </p>
          )}
          <div className="flex items-center justify-between gap-3 border-t border-rule pt-3">
            <span className="text-meta text-ink-3">{t("musicLibraryPage.selected", { size: selected.size })}</span>
            <div className="flex gap-2">
              <Button variant="ghost" disabled={add.isPending} onClick={() => chooseArtist(null)}>{t("musicLibraryPage.back")}</Button>
              <Button
                variant="primary"
                disabled={!canAdd || add.isPending || !retained.isSuccess || !groups.isSuccess || groups.isFetching}
                onClick={() => add.mutate()}
              >
                {add.isPending ? t("musicLibraryPage.adding") : t("musicLibraryPage.addSelection")}
              </Button>
            </div>
          </div>
        </div>
      )}
    </WorkspaceDialog>
  );
}
