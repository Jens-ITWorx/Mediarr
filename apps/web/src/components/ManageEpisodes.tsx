import { useMemo, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { api } from "../lib/api.js";
import { formatDateTime } from "../lib/format.js";
import { MediaSearchActions } from "./MediaSearchActions.js";
import { Button, SelectInput, StateChip } from "./ui/index.js";
import { WorkspaceDialog } from "./WorkspaceDialog.js";
import { SeriesFileAssignments } from "./SeriesFileAssignments.js";
import { t } from "../i18n/messages.js";
import { rowClickToggles } from "../lib/row-toggle.js";

const EPISODE_SELECTION_LIMIT = 500;

export type ManageEpisodeFilter = "all" | "monitored" | "unmonitored" | "missing" | "available";

export interface ManageEpisode {
  identityId: string;
  seasonNumber: number;
  episodeNumber: number;
  absoluteNumber?: number | null;
  title: string | null;
  airDate: string | null;
  monitored: boolean;
  desiredState?: {
    monitored: boolean;
    desired: boolean;
    missing: boolean;
    hasFile: boolean;
  };
  files: Array<{
    missing_since?: string | null;
    import_quality?: string | null;
  }>;
}

export function episodeHasCurrentFile(episode: ManageEpisode): boolean {
  return episode.desiredState?.hasFile ?? episode.files.some((file) => !file.missing_since);
}

export function episodeIsMissing(episode: ManageEpisode): boolean {
  if (episode.desiredState) {
    return episode.desiredState.desired && episode.desiredState.missing;
  }
  return episode.monitored && !episodeHasCurrentFile(episode);
}

export function filterManageEpisodes(
  episodes: ManageEpisode[],
  filter: ManageEpisodeFilter
): ManageEpisode[] {
  if (filter === "monitored") return episodes.filter((episode) => episode.monitored);
  if (filter === "unmonitored") return episodes.filter((episode) => !episode.monitored);
  if (filter === "missing") return episodes.filter(episodeIsMissing);
  if (filter === "available") return episodes.filter(episodeHasCurrentFile);
  return episodes;
}

function shouldClearVisibleEpisodeSelection(
  selected: ReadonlySet<string>,
  visibleIds: string[]
): boolean {
  return (
    visibleIds.some((id) => selected.has(id)) &&
    (selected.size >= EPISODE_SELECTION_LIMIT || visibleIds.every((id) => selected.has(id)))
  );
}

export function toggleVisibleEpisodeSelection(
  selected: ReadonlySet<string>,
  visibleIds: string[]
): Set<string> {
  const next = new Set(selected);
  const clearVisible = shouldClearVisibleEpisodeSelection(selected, visibleIds);
  for (const id of visibleIds) {
    if (clearVisible) next.delete(id);
    else if (next.size < EPISODE_SELECTION_LIMIT) next.add(id);
  }
  return next;
}

function statusFor(episode: ManageEpisode) {
  if (episodeIsMissing(episode))
    return (
      <span className="inline-flex items-center gap-1 whitespace-nowrap rounded-control border border-warning bg-warning/10 px-1.5 py-0.5 text-label leading-3 uppercase tracking-label text-ink">
        <span aria-hidden="true">● </span>{t("manageEpisodes.missing")}</span>
    );
  if (episodeHasCurrentFile(episode)) return <StateChip tone="success">{t("manageEpisodes.available")}</StateChip>;
  if (episode.airDate && Date.parse(episode.airDate) > Date.now())
    return <StateChip tone="info">{t("manageEpisodes.upcoming")}</StateChip>;
  return (
    <StateChip tone="neutral">{episode.monitored ? t("manageEpisodes.noAiredDemand") : t("manageEpisodes.unmonitored")}</StateChip>
  );
}

export function ManageEpisodes({
  seriesId,
  seriesTitle,
  episodes,
  mutationsDisabled,
  onChanged,
  fileRequest,
}: {
  seriesId: string;
  seriesTitle: string;
  episodes: ManageEpisode[];
  mutationsDisabled: boolean;
  onChanged: () => void;
  /** FS100: "Link to another episode" from an episode's details opens the files view on that file */
  fileRequest?: { fileId: string; nonce: number } | null;
}) {
  const [open, setOpen] = useState(false);
  const [filter, setFilter] = useState<ManageEpisodeFilter>("all");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [view, setView] = useState<"episodes" | "files">("episodes");
  const [assignmentBusy, setAssignmentBusy] = useState(false);
  // FS100: a new request from an episode's details opens the files view on that file (once per request)
  const [handledRequest, setHandledRequest] = useState<number | null>(null);
  const [requestedFile, setRequestedFile] = useState<string | null>(null);
  if (fileRequest && fileRequest.nonce !== handledRequest) {
    setHandledRequest(fileRequest.nonce);
    setRequestedFile(fileRequest.fileId);
    setView("files");
    setOpen(true);
  }

  const ordered = useMemo(
    () =>
      [...episodes].sort(
        (a, b) =>
          a.seasonNumber - b.seasonNumber ||
          a.episodeNumber - b.episodeNumber ||
          a.identityId.localeCompare(b.identityId)
      ),
    [episodes]
  );
  const visible = useMemo(() => filterManageEpisodes(ordered, filter), [ordered, filter]);
  const visibleIds = visible.map((episode) => episode.identityId);
  const selectedIds = [...selected].filter((id) =>
    episodes.some((episode) => episode.identityId === id)
  );
  const clearVisible = shouldClearVisibleEpisodeSelection(selected, visibleIds);
  const selectionOverLimit = selected.size > EPISODE_SELECTION_LIMIT;

  const bulk = useMutation({
    mutationFn: async (action: "monitor" | "unmonitor") => {
      if (selectedIds.length === 0 || selectionOverLimit) {
        throw new Error(t("manageEpisodes.invalidEpisodeSelection", { size: selected.size, EPISODE_SELECTION_LIMIT }));
      }
      return api<{
        ok: true;
        requested: number;
        updated: number;
        monitored: boolean;
      }>(`/series/${seriesId}/episodes/bulk`, {
        method: "POST",
        body: JSON.stringify({ ids: selectedIds, action }),
      });
    },
    onSuccess: () => {
      setSelected(new Set());
      onChanged();
    },
  });

  const close = () => {
    if (bulk.isPending || assignmentBusy) return;
    setOpen(false);
  };

  return (
    <>
      <Button variant="secondary" onClick={() => setOpen(true)}>{t("manageEpisodes.manageEpisodes")}</Button>
      <WorkspaceDialog
        open={open}
        onClose={close}
        title={t("manageEpisodes.manageEpisodes2", { seriesTitle })}
        width="4xl"
      >
        <div className="space-y-4">
          <div
            className="flex gap-1 border-b border-rule pb-2"
            role="group"
            aria-label={t("manageEpisodes.manageView")}
          >
            <Button
              variant={view === "episodes" ? "secondary" : "ghost"}
              aria-pressed={view === "episodes"}
              disabled={assignmentBusy || bulk.isPending}
              onClick={() => setView("episodes")}
            >{t("manageEpisodes.episodes")}</Button>
            <Button
              variant={view === "files" ? "secondary" : "ghost"}
              aria-pressed={view === "files"}
              disabled={assignmentBusy || bulk.isPending}
              onClick={() => setView("files")}
            >{t("manageEpisodes.files")}</Button>
          </div>
          {view === "files" && open ? (
            <SeriesFileAssignments
              key={`${seriesId}:${requestedFile ?? ""}`}
              initialFileId={requestedFile}
              seriesId={seriesId}
              mutationsDisabled={mutationsDisabled}
              onChanged={onChanged}
              onBusyChange={setAssignmentBusy}
            />
          ) : (
            <>
              <div className="flex flex-wrap items-end gap-2">
                <label className="min-w-44 text-meta text-ink-2">
                  <span className="mb-1 block">{t("manageEpisodes.show")}</span>
                  <SelectInput
                    value={filter}
                    onChange={(event) => setFilter(event.target.value as ManageEpisodeFilter)}
                  >
                    <option value="all">{t("manageEpisodes.allEpisodes")}</option>
                    <option value="monitored">{t("manageEpisodes.monitored")}</option>
                    <option value="unmonitored">{t("manageEpisodes.unmonitored")}</option>
                    <option value="missing">{t("manageEpisodes.missing")}</option>
                    <option value="available">{t("manageEpisodes.available")}</option>
                  </SelectInput>
                </label>
                <Button
                  variant="ghost"
                  disabled={
                    visibleIds.length === 0 ||
                    bulk.isPending ||
                    (selected.size >= EPISODE_SELECTION_LIMIT && !clearVisible)
                  }
                  onClick={() =>
                    setSelected((current) => toggleVisibleEpisodeSelection(current, visibleIds))
                  }
                >
                  {clearVisible ? t("manageEpisodes.clearVisible") : t("manageEpisodes.selectVisible")}
                </Button>
                <span className="pb-2 text-meta text-ink-3">
                  {t("manageEpisodes.shownSelected", { length: visible.length, size: selected.size, EPISODE_SELECTION_LIMIT })}</span>
                <div className="ml-auto flex flex-wrap gap-2">
                  <Button
                    variant="secondary"
                    disabled={
                      mutationsDisabled ||
                      selectedIds.length === 0 ||
                      selectionOverLimit ||
                      bulk.isPending
                    }
                    onClick={() => bulk.mutate("monitor")}
                  >{t("manageEpisodes.monitorSelected")}</Button>
                  <Button
                    variant="secondary"
                    disabled={
                      mutationsDisabled ||
                      selectedIds.length === 0 ||
                      selectionOverLimit ||
                      bulk.isPending
                    }
                    onClick={() => bulk.mutate("unmonitor")}
                  >{t("manageEpisodes.unmonitorSelected")}</Button>
                </div>
              </div>

              {bulk.error ? (
                <p
                  role="alert"
                  className="border-l-4 border-danger bg-danger/10 px-3 py-2 text-sm text-ink"
                >
                  {bulk.error.message}
                </p>
              ) : null}

              {visible.length === 0 ? (
                <p className="border-y border-rule py-5 text-sm text-ink-3">{t("manageEpisodes.noEpisodesMatchThisFilter")}</p>
              ) : (
                <div className="overflow-x-auto border-y border-rule">
                  <table className="w-full min-w-[860px] border-collapse text-left text-meta">
                    <thead className="border-b border-rule bg-shell">
                      <tr className="text-label uppercase tracking-label text-ink-3">
                        <th className="w-10 px-2 py-2">{t("manageEpisodes.sel")}</th>
                        <th className="w-24 px-2 py-2">{t("manageEpisodes.episode")}</th>
                        <th className="px-2 py-2">{t("manageEpisodes.title")}</th>
                        <th className="w-32 px-2 py-2">{t("manageEpisodes.airDate")}</th>
                        <th className="w-36 px-2 py-2">{t("manageEpisodes.quality")}</th>
                        <th className="w-28 px-2 py-2">{t("manageEpisodes.state")}</th>
                        <th className="w-48 px-2 py-2 text-right">{t("manageEpisodes.search")}</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-rule">
                      {visible.map((episode) => {
                        const currentFile = episode.files.find((file) => !file.missing_since);
                        return (
                          <tr
                            key={episode.identityId}
                            className="cursor-pointer align-middle hover:bg-interactive/30"
                            // MA071: the whole row toggles its selection, not only the small box
                            onClick={(event) => {
                              const target = event.target instanceof Element ? event.target : null;
                              if (!rowClickToggles(target, (window.getSelection()?.toString() ?? "") !== "")) return;
                              if (bulk.isPending) return;
                              if (!selected.has(episode.identityId) && selected.size >= EPISODE_SELECTION_LIMIT) return;
                              setSelected((current) => toggleVisibleEpisodeSelection(current, [episode.identityId]));
                            }}
                          >
                            <td className="px-2 py-2">
                              <input
                                type="checkbox"
                                checked={selected.has(episode.identityId)}
                                disabled={
                                  bulk.isPending ||
                                  (!selected.has(episode.identityId) &&
                                    selected.size >= EPISODE_SELECTION_LIMIT)
                                }
                                aria-label={t("manageEpisodes.selectSE", { seasonNumber: episode.seasonNumber, episodeNumber: episode.episodeNumber })}
                                onChange={() =>
                                  setSelected((current) =>
                                    toggleVisibleEpisodeSelection(current, [episode.identityId])
                                  )
                                }
                                className="h-4 w-4 accent-[var(--color-accent)]"
                              />
                            </td>
                            <td className="px-2 py-2 text-meta text-ink-2">
                              S{String(episode.seasonNumber).padStart(2, "0")}E
                              {String(episode.episodeNumber).padStart(2, "0")}
                              {episode.absoluteNumber != null
                                ? ` · #${episode.absoluteNumber}`
                                : ""}
                            </td>
                            <td className="max-w-[26rem] px-2 py-2">
                              <p className="truncate font-medium">
                                {episode.title ?? t("manageEpisodes.untitledEpisode")}
                              </p>
                              <p className="text-meta text-ink-3">
                                {episode.monitored ? t("manageEpisodes.monitored") : t("manageEpisodes.unmonitored")}
                              </p>
                            </td>
                            <td className="px-2 py-2 text-meta text-ink-3">
                              {episode.airDate ? formatDateTime(episode.airDate) : t("manageEpisodes.unknown")}
                            </td>
                            <td className="px-2 py-2 text-meta text-ink-2">
                              {currentFile?.import_quality ?? "—"}
                            </td>
                            <td className="px-2 py-2">{statusFor(episode)}</td>
                            <td className="px-2 py-2 text-right">
                              <MediaSearchActions
                                compact
                                resourceRef={`episode:${episode.identityId}`}
                                label={`${seriesTitle} S${episode.seasonNumber}E${episode.episodeNumber}`}
                              />
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}
        </div>
      </WorkspaceDialog>
    </>
  );
}
