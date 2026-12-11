import { MusicPlayCountCoverage } from "./MusicPlayCountCoverage.js";
import { useEffect, useId, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiRequestError, api } from "../lib/api.js";
import {
  findMusicTrackEdition,
  getInitialMusicTrackEditionId,
  isMusicTrackMappingsSnapshot,
  sortMusicTracks,
  summarizeMusicTrackMappings,
} from "../lib/music-track-mappings.js";
import type {
  MusicTrackMappingTrack,
  MusicTrackMappingsSnapshot,
} from "../lib/music-track-mappings.js";
import { t } from "../i18n/messages.js";
import { Button, StateChip } from "./ui/index.js";
import { UiIcon } from "./UiIcon.js";
import { MusicTrackFiles } from "./MusicTrackFiles.js";
import { TrackLyrics } from "./TrackLyrics.js";
import { TrackFingerprintCheck } from "./TrackFingerprintCheck.js";
import { WhyPanel } from "./WhyPanel.js";
import { RelatedMedia } from "./RelatedMedia.js";
import { MusicTagComparisonControls, MusicTagComparisonMarker, useMusicTagComparisons } from "./MusicTagComparisons.js";

function trackMappingsPath(albumId: string): string {
  return `/music/albums/${albumId}/track-mappings`;
}

function loadFailureMessage(error: unknown, invalid: boolean): string {
  if (invalid) return t("music.trackMappings.invalidSnapshot");
  if (error instanceof ApiRequestError && error.status === 404) {
    return t("music.trackMappings.notFound");
  }
  return t("music.trackMappings.loadFailed");
}

function mappedFileLabel(count: number): string {
  return t(count === 1 ? "music.trackMappings.fileLinkOne" : "music.trackMappings.fileLinkMany", {
    count,
  });
}

function editionLabel(snapshot: MusicTrackMappingsSnapshot, editionId: string): string {
  const edition = snapshot.editions.find((candidate) => candidate.id === editionId);
  if (!edition) return "";
  const named = edition.name?.trim();
  if (named) return named;
  const index = snapshot.editions.findIndex((candidate) => candidate.id === editionId);
  return t("music.trackMappings.editionNumber", { number: index + 1 });
}

function groupedTracks(
  tracks: readonly MusicTrackMappingTrack[]
): [number, MusicTrackMappingTrack[]][] {
  const groups = new Map<number, MusicTrackMappingTrack[]>();
  for (const track of sortMusicTracks(tracks)) {
    const disc = groups.get(track.discNumber) ?? [];
    disc.push(track);
    groups.set(track.discNumber, disc);
  }
  return [...groups.entries()];
}

/** Read-only inspection of a selected album edition's track-to-file mappings. */
export function AlbumTracksPanel({ albumId, artistId, onRetag }: { albumId: string; artistId: string; onRetag?: (() => void) | undefined }) {
  const qc = useQueryClient();
  const panelId = useId().replaceAll(":", "");
  const panelRef = useRef<HTMLElement>(null);
  useEffect(() => {
    panelRef.current?.focus({ preventScroll: true });
    panelRef.current?.scrollIntoView({ block: "start", behavior: "instant" });
  }, [albumId, artistId]);
  const [selectedEditionId, setSelectedEditionId] = useState<string | null>(null);
  const [filesTrackId, setFilesTrackId] = useState<string | null>(null);
  const [lyricsTrackId, setLyricsTrackId] = useState<string | null>(null);
  const initializedSelection = useRef(false);
  const mappings = useQuery<unknown>({
    queryKey: ["music-track-mappings", artistId, albumId],
    queryFn: ({ signal }) => api<unknown>(trackMappingsPath(albumId), { signal }),
    retry: false,
    refetchOnMount: "always",
  });

  useEffect(() => {
    if (!mappings.isPending && document.activeElement === panelRef.current) {
      panelRef.current?.scrollIntoView({ block: "start", behavior: "instant" });
    }
  }, [mappings.isPending]);

  const snapshot = isMusicTrackMappingsSnapshot(mappings.data, albumId, artistId)
    ? mappings.data
    : null;
  const invalidSnapshot = mappings.isSuccess && snapshot === null;
  const readFailed = mappings.isError || invalidSnapshot;
  const comparison = useMusicTagComparisons(albumId, snapshot?.editions.some(edition => edition.id === selectedEditionId) ? selectedEditionId : null, mappings.isSuccess && mappings.fetchStatus === "idle" && !readFailed);

  useEffect(() => {
    if (!snapshot) return;
    if (!initializedSelection.current) {
      initializedSelection.current = true;
      setSelectedEditionId(getInitialMusicTrackEditionId(snapshot));
      return;
    }
    if (
      selectedEditionId !== null &&
      !snapshot.editions.some((edition) => edition.id === selectedEditionId)
    ) {
      setSelectedEditionId(null);
    }
  }, [selectedEditionId, snapshot]);

  if (!snapshot && mappings.isPending) {
    return (
      <section
        ref={panelRef}
        tabIndex={-1}
        aria-labelledby={`track-mappings-${panelId}-title`}
        className="min-w-0 scroll-mt-20 space-y-3 outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        <h3 id={`track-mappings-${panelId}-title`} className="text-sm font-semibold">
          {t("music.trackMappings.title")}
        </h3>
        <p role="status" className="text-xs text-ink-3">
          {t("music.trackMappings.loading")}
        </p>
      </section>
    );
  }

  if (!snapshot) {
    const message = loadFailureMessage(mappings.error, invalidSnapshot);
    return (
      <section
        ref={panelRef}
        tabIndex={-1}
        aria-labelledby={`track-mappings-${panelId}-title`}
        className="min-w-0 scroll-mt-20 space-y-3 outline-none focus-visible:ring-2 focus-visible:ring-accent"
      >
        <h3 id={`track-mappings-${panelId}-title`} className="text-sm font-semibold">
          {t("music.trackMappings.title")}
        </h3>
        <div role="alert" className="border-l-2 border-danger bg-danger/10 px-3 py-2">
          <p className="text-xs text-ink">{message}</p>
          {mappings.error instanceof Error && !invalidSnapshot && (
            <p className="mt-1 break-words text-meta text-ink-3">{mappings.error.message}</p>
          )}
        </div>
        <Button variant="secondary" onClick={() => void mappings.refetch()}>
          {t("music.trackMappings.retry")}
        </Button>
      </section>
    );
  }

  const selectedEdition = findMusicTrackEdition(snapshot, selectedEditionId);
  const tracks = selectedEdition ? sortMusicTracks(selectedEdition.tracks) : [];
  const summary = summarizeMusicTrackMappings(tracks);
  const groups = groupedTracks(tracks);
  const comparisonRows = new Map(comparison.view?.tracks.map(row => [row.trackId, row]));
  const editions = snapshot.editions;
  const defaultCount = editions.filter((edition) => edition.isDefault).length;

  return (
    <section
      ref={panelRef}
      tabIndex={-1}
      aria-labelledby={`track-mappings-${panelId}-title`}
      className="min-w-0 scroll-mt-20 space-y-3 outline-none focus-visible:ring-2 focus-visible:ring-accent"
    >
      <header className="flex min-w-0 flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 id={`track-mappings-${panelId}-title`} className="break-words text-sm font-semibold">
            {t("music.trackMappings.title")}
          </h3>
          <p className="mt-1 break-words text-xs text-ink-2">{snapshot.title}</p>
        </div>
        {mappings.isFetching && (
          <p role="status" className="text-meta text-ink-3">
            {t("music.trackMappings.refreshing")}
          </p>
        )}
      </header>

      {readFailed && (
        <div
          role="alert"
          className="flex min-w-0 flex-wrap items-center justify-between gap-2 border-l-2 border-warning bg-warning/5 px-3 py-2"
        >
          <p className="min-w-0 break-words text-xs text-warning">
            {t("music.trackMappings.staleRead", {
              reason: loadFailureMessage(mappings.error, invalidSnapshot),
            })}
          </p>
          <Button variant="secondary" onClick={() => void mappings.refetch()}>
            {t("music.trackMappings.retry")}
          </Button>
        </div>
      )}

      {selectedEdition && <MusicPlayCountCoverage key={`${albumId}:${selectedEdition.id}`} scope={{ kind: "album", albumId, editionId: selectedEdition.id }} title={snapshot.title} parentReady={() => { const state = qc.getQueryState<unknown>(["music-track-mappings", artistId, albumId]); return state?.status === "success" && state.fetchStatus === "idle" && !state.isInvalidated && isMusicTrackMappingsSnapshot(state.data, albumId, artistId) && state.data.editions.some(edition => edition.id === selectedEdition.id); }} />}
      <p className="break-words border-l-2 border-info bg-info/5 px-3 py-2 text-xs text-ink-2">
        {t("music.trackMappings.mappingCaveat")}
      </p>

      {editions.length === 0 ? (
        <p role="status" className="text-xs text-ink-3">
          {t("music.trackMappings.noEditions")}
        </p>
      ) : (
        <div className="min-w-0 space-y-3">
          <div className="grid min-w-0 gap-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-end">
            <div className="min-w-0">
              <label
                htmlFor={`track-mappings-${panelId}-edition`}
                className="mb-1 block text-xs font-medium text-ink-2"
              >
                {t("music.trackMappings.edition")}
              </label>
              <select
                id={`track-mappings-${panelId}-edition`}
                className="min-h-9 w-full min-w-0 max-w-full rounded-control border border-rule-strong bg-canvas px-2 py-1 text-sm text-ink"
                value={selectedEditionId ?? ""}
                onChange={(event) => {
                  setFilesTrackId(null);
                  setSelectedEditionId(event.currentTarget.value || null);
                }}
              >
                <option value="">{t("music.trackMappings.chooseEdition")}</option>
                {editions.map((edition) => (
                  <option key={edition.id} value={edition.id}>
                    {editionLabel(snapshot, edition.id)}
                    {edition.isDefault ? ` · ${t("music.trackMappings.defaultEdition")}` : ""}
                  </option>
                ))}
              </select>
            </div>
            {editions.length > 0 && defaultCount !== 1 && (
              <p className="break-words text-meta text-ink-3">
                {t(
                  defaultCount === 0
                    ? "music.trackMappings.noDefault"
                    : "music.trackMappings.multipleDefaults"
                )}
              </p>
            )}
          </div>

          {!selectedEdition ? (
            <p role="status" className="text-xs text-ink-3">
              {t("music.trackMappings.chooseToInspect")}
            </p>
          ) : (
            <div className="min-w-0 space-y-3">
              <div className="flex min-w-0 flex-wrap items-center gap-2">
                <span className="max-w-full break-words text-xs font-medium text-ink-2">
                  {editionLabel(snapshot, selectedEdition.id)}
                </span>
                {summary.trackCount > 0 ? (
                  <StateChip tone={summary.fullyMapped ? "success" : "neutral"}>
                    {summary.fullyMapped
                      ? t("music.trackMappings.allMapped")
                      : t("music.trackMappings.mappingCounts", {
                          mapped: summary.mappedTrackCount,
                          tracks: summary.trackCount,
                        })}
                  </StateChip>
                ) : (
                  <StateChip tone="neutral">{t("music.trackMappings.unresolved")}</StateChip>
                )}
                {summary.trackCount > 0 && (
                  <span className="text-meta text-ink-3">
                    {mappedFileLabel(summary.mappedFileCount)}
                  </span>
                )}
              </div>
              <MusicTagComparisonControls comparison={comparison} onRetag={comparison.canReview ? onRetag : undefined} />
              {tracks.length === 0 ? (
                <p role="status" className="text-xs text-ink-3">
                  {t("music.trackMappings.noTracks")}
                </p>
              ) : (
                <div className="min-w-0 space-y-3">
                  {groups.map(([discNumber, discTracks]) => (
                    <section
                      key={discNumber}
                      aria-labelledby={`track-mappings-${panelId}-disc-${discNumber}`}
                      className="min-w-0 rounded-control border border-rule"
                    >
                      <h4
                        id={`track-mappings-${panelId}-disc-${discNumber}`}
                        className="border-b border-rule px-3 py-2 text-xs font-semibold"
                      >
                        {t("music.trackMappings.disc", { number: discNumber })}
                      </h4>
                      <ol className="min-w-0 divide-y divide-rule">
                        {discTracks.map((track) => (
                          <li
                            key={track.id}
                            data-missing={track.monitored && track.mappedFileCount === 0 ? "true" : undefined}
                            className={`grid min-w-0 gap-2 px-3 py-2 sm:grid-cols-[minmax(0,1fr)_auto] sm:items-center ${track.monitored && track.mappedFileCount === 0 ? "outline-1 -outline-offset-4 outline-dashed outline-warning/60" : ""}`}
                          >
                            <div className="min-w-0">
                              {/* VI050: a missing track reads quieter, with an open circle beside it */}
                              <p className={`flex min-w-0 items-baseline gap-1.5 break-words text-xs ${track.mappedFileCount > 0 ? "text-ink" : "text-ink-3"}`}>
                                <UiIcon
                                  name={track.mappedFileCount > 0 ? "check_circle" : "radio_button_unchecked"}
                                  className={`self-center text-meta ${track.mappedFileCount > 0 ? "text-success" : "text-ink-3"}`}
                                />
                                <span className="w-6 shrink-0 text-right tabular-nums text-ink-3">
                                  {track.trackNumber}.
                                </span>
                                <span className="min-w-0">{track.title || t("music.trackMappings.untitled")}</span>
                              </p>
                              <p className="mt-1 text-meta text-ink-3">
                                {track.monitored
                                  ? t("music.trackMappings.monitored")
                                  : t("music.trackMappings.unmonitored")}
                              </p>
                              <MusicTagComparisonMarker value={comparisonRows.get(track.id)} />
                            </div>
                            <div className="flex min-w-0 flex-wrap items-center gap-2">
                              {/* OM003: a wanted track without a file is missing, not merely unmapped */}
                              <StateChip
                                tone={track.mappedFileCount > 0 ? "success" : track.monitored ? "warning" : "neutral"}
                              >
                                {track.mappedFileCount > 0
                                  ? mappedFileLabel(track.mappedFileCount)
                                  : track.monitored
                                    ? t("music.trackMappings.missing")
                                    : t("music.trackMappings.unmapped")}
                              </StateChip>
                              <Button
                                variant="ghost"
                                aria-label={t("albumTracksPanel.filesFor", { title: track.title || t("residual.untitled_track_cb591a") })}
                                title={t("albumTracksPanel.inspectTrackFiles")}
                                disabled={readFailed || mappings.isFetching}
                                onClick={() => setFilesTrackId(track.id)}
                              >
                                <UiIcon name="folder_open" />
                              </Button>
                              {track.mappedFileCount > 0 && (
                                <Button
                                  variant="ghost"
                                  aria-label={t("music.lyrics.open", {
                                    track: track.title || t("music.trackMappings.untitled"),
                                  })}
                                  title={t("music.lyrics.open", {
                                    track: track.title || t("music.trackMappings.untitled"),
                                  })}
                                  aria-pressed={lyricsTrackId === track.id}
                                  onClick={() =>
                                    setLyricsTrackId(lyricsTrackId === track.id ? null : track.id)
                                  }
                                >
                                  <UiIcon name="lyrics" />
                                </Button>
                              )}
                            </div>
                          </li>
                        ))}
                      </ol>
                    </section>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      )}
      {selectedEdition && filesTrackId && tracks.some((track) => track.id === filesTrackId) && (
        <MusicTrackFiles
          key={`${selectedEdition.id}:${filesTrackId}`}
          target={{ albumId, editionId: selectedEdition.id, trackId: filesTrackId }}
          title={tracks.find((track) => track.id === filesTrackId)?.title || t("albumTracksPanel.untitledTrack")}
          parentReady={() =>
            !readFailed && !mappings.isFetching && tracks.some((track) => track.id === filesTrackId)
          }
          onClose={() => setFilesTrackId(null)}
        />
      )}
      {lyricsTrackId && tracks.some((track) => track.id === lyricsTrackId) && (
        <TrackLyrics
          key={lyricsTrackId}
          trackId={lyricsTrackId}
          title={
            tracks.find((track) => track.id === lyricsTrackId)?.title ||
            t("music.trackMappings.untitled")
          }
          onClose={() => setLyricsTrackId(null)}
        />
      )}
      {lyricsTrackId && tracks.some((track) => track.id === lyricsTrackId) && (
        <TrackFingerprintCheck key={`fp-${lyricsTrackId}`} trackId={lyricsTrackId} />
      )}
      <WhyPanel resourceRef={`album:${albumId}`} />
      <RelatedMedia resourceRef={`album:${albumId}`} />
    </section>
  );
}
