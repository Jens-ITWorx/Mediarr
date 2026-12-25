import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { api } from "../lib/api.js";
import { t } from "../i18n/messages.js";
import { Button, Panel, SelectInput, StateChip, TextInput } from "./ui/index.js";
import { Tooltip } from "./ui/Tooltip.js";
import { SearchArtwork } from "./SearchArtwork.js";
import {
  seriesImportEpisodeLabel,
  seriesImportFoldersPath,
  seriesImportHeldGroups,
  seriesImportJobActive,
  seriesImportOutcomeKey,
  seriesImportReasonKey,
  seriesImportSuggestPath,
  type SeriesImportApplyReport,
  type SeriesImportChoice,
  type SeriesImportFolder,
  type SeriesImportJob,
  type SeriesImportPreviewReport,
  type SeriesImportSuggestion,
} from "../lib/series-import.js";

interface SeriesProfile {
  id: string;
  name: string;
  updatedAt: string;
  slots: { key: string; label: string }[];
}

/**
 * Series library import (owner decision 2026-12-16): take over a Sonarr-style show folder that has
 * no NFO files. Pick the folder, confirm the TMDB series and the version, preview which files match
 * one episode each, then register them where they are. Media files are never moved or changed.
 */
export function SeriesFolderImport({
  roots,
  planOnly,
}: {
  roots: { id: string; domain: string }[];
  planOnly: boolean;
}) {
  const qc = useQueryClient();
  const seriesRoots = roots.filter((root) => root.domain === "series");
  const [rootId, setRootId] = useState("");
  const [folder, setFolder] = useState("");
  const [choice, setChoice] = useState<SeriesImportChoice | null>(null);
  const [profileId, setProfileId] = useState("");
  const [slotKey, setSlotKey] = useState("");
  const [previewJobId, setPreviewJobId] = useState<string | null>(null);
  const [applyJobId, setApplyJobId] = useState<string | null>(null);

  const folders = useQuery({
    queryKey: ["recovery", "video", "series-import", "folders", rootId],
    queryFn: () =>
      api<{ folders: SeriesImportFolder[]; truncated: boolean }>(seriesImportFoldersPath(rootId)),
    enabled: Boolean(rootId),
  });
  const profiles = useQuery({
    queryKey: ["representation-profiles", "series", "series-import"],
    queryFn: () => api<{ profiles: SeriesProfile[] }>("/representation-profiles?domain=series"),
    enabled: Boolean(choice?.kind === "add"),
  });
  const profile = profiles.data?.profiles.find((candidate) => candidate.id === profileId) ?? null;
  const preview = useQuery({
    queryKey: ["recovery", "video", "series-import", "job", previewJobId],
    queryFn: () =>
      api<SeriesImportJob<SeriesImportPreviewReport>>(
        `/recovery/video/series-import/jobs/${previewJobId}`
      ),
    enabled: Boolean(previewJobId),
    refetchInterval: (query) => (seriesImportJobActive(query.state.data) ? 1500 : false),
  });
  const applied = useQuery({
    queryKey: ["recovery", "video", "series-import", "job", applyJobId],
    queryFn: () =>
      api<SeriesImportJob<SeriesImportApplyReport>>(
        `/recovery/video/series-import/jobs/${applyJobId}`
      ),
    enabled: Boolean(applyJobId),
    refetchInterval: (query) => (seriesImportJobActive(query.state.data) ? 1500 : false),
  });

  const reset = (next: { folder?: string; choice?: SeriesImportChoice | null }) => {
    if (next.folder !== undefined) setFolder(next.folder);
    if (next.choice !== undefined) setChoice(next.choice);
    setPreviewJobId(null);
    setApplyJobId(null);
  };

  const startPreview = useMutation({
    mutationFn: async () => {
      if (!choice) throw new Error(t("seriesImport.chooseSeries"));
      if (choice.kind === "existing")
        return api<{ previewJobId: string }>("/recovery/video/series-import/preview", {
          method: "POST",
          body: JSON.stringify({ rootId, folder, seriesIdentityId: choice.seriesId, slotKey }),
        });
      if (!profile) throw new Error(t("seriesImport.chooseVersion"));
      return api<{ previewJobId: string }>("/recovery/video/series-import/add", {
        method: "POST",
        body: JSON.stringify({
          rootId,
          folder,
          slotKey,
          series: {
            title: choice.title,
            ...(choice.year !== null ? { year: choice.year } : {}),
            tmdbId: choice.tmdbId,
            monitored: true,
            // The files on disk are taken over; nothing is searched for until the operator asks.
            monitorMode: "none",
            representationProfileId: profile.id,
            expectedRepresentationProfileUpdatedAt: profile.updatedAt,
          },
        }),
      });
    },
    onSuccess: (result) => {
      setApplyJobId(null);
      setPreviewJobId(result.previewJobId);
    },
  });
  const startApply = useMutation({
    mutationFn: () =>
      api<{ applyJobId: string }>("/recovery/video/series-import/apply", {
        method: "POST",
        body: JSON.stringify({ previewReportId: previewJobId }),
      }),
    onSuccess: (result) => setApplyJobId(result.applyJobId),
  });
  const applyDone = applied.data?.status === "succeeded";
  // Registered files leave the folder list; refresh it once the apply has finished.
  useEffect(() => {
    if (applyDone)
      void qc.invalidateQueries({ queryKey: ["recovery", "video", "series-import", "folders"] });
  }, [applyDone, qc]);

  const previewReport = preview.data?.status === "succeeded" ? preview.data.report : null;
  const applyReport = applied.data?.status === "succeeded" ? applied.data.report : null;
  const slotOptions = profile?.slots ?? [];

  return (
    <Panel title={t("seriesImport.title")} description={t("seriesImport.description")}>
      <div className="grid gap-3 text-sm">
        {seriesRoots.length === 0 ? (
          <p className="text-ink-3">{t("seriesImport.noRoot")}</p>
        ) : (
          <label className="grid gap-1 text-xs text-ink-2" htmlFor="series-import-root">
            {t("seriesImport.root")}
            <SelectInput
              id="series-import-root"
              value={rootId}
              onChange={(event) => {
                setRootId(event.target.value);
                reset({ folder: "", choice: null });
              }}
            >
              <option value="">{t("seriesImport.chooseRoot")}</option>
              {seriesRoots.map((root) => (
                <option key={root.id} value={root.id}>
                  {root.id}
                </option>
              ))}
            </SelectInput>
          </label>
        )}

        {folders.isLoading && <p className="text-ink-3">{t("seriesImport.lookingForFolders")}</p>}
        {folders.isError && <p className="text-danger">{(folders.error as Error).message}</p>}
        {folders.data && folders.data.folders.length === 0 && (
          <p className="text-ink-3">{t("seriesImport.noFolders")}</p>
        )}
        {folders.data?.truncated && <p className="text-warning">{t("seriesImport.truncated")}</p>}
        {folders.data && folders.data.folders.length > 0 && (
          <ul className="grid max-h-72 gap-1 overflow-y-auto">
            {folders.data.folders.map((entry) => (
              <li
                key={entry.folder}
                className={`flex items-center justify-between gap-3 rounded-panel border px-3 py-2 ${entry.folder === folder ? "border-accent bg-accent-subtle" : "border-rule bg-canvas"}`}
              >
                <span className="min-w-0">
                  <span className="block break-words font-medium text-ink">{entry.folder}</span>
                  <span className="text-xs text-ink-3">
                    {t("seriesImport.folderCounts", {
                      files: entry.videoFiles,
                      registered: entry.registered,
                    })}
                  </span>
                </span>
                <Button
                  variant={entry.folder === folder ? "primary" : "secondary"}
                  onClick={() => reset({ folder: entry.folder, choice: null })}
                >
                  {entry.folder === folder
                    ? t("seriesImport.folderChosen")
                    : t("seriesImport.chooseFolder")}
                </Button>
              </li>
            ))}
          </ul>
        )}

        {rootId && folder && (
          <SeriesImportIdentity
            rootId={rootId}
            folder={folder}
            chosen={choice}
            onChoose={(next) => {
              reset({ choice: next });
              setProfileId("");
              setSlotKey("");
            }}
          />
        )}

        {choice?.kind === "add" && (
          <div className="flex flex-wrap gap-3">
            <label className="grid gap-1 text-xs text-ink-2" htmlFor="series-import-profile">
              {t("seriesImport.profile")}
              <SelectInput
                id="series-import-profile"
                value={profileId}
                onChange={(event) => {
                  setProfileId(event.target.value);
                  setSlotKey("");
                  reset({});
                }}
              >
                <option value="">{t("seriesImport.chooseProfile")}</option>
                {(profiles.data?.profiles ?? []).map((candidate) => (
                  <option key={candidate.id} value={candidate.id}>
                    {candidate.name}
                  </option>
                ))}
              </SelectInput>
            </label>
            <label className="grid gap-1 text-xs text-ink-2" htmlFor="series-import-slot">
              {t("seriesImport.slot")}
              <SelectInput
                id="series-import-slot"
                value={slotKey}
                disabled={!profile}
                onChange={(event) => {
                  setSlotKey(event.target.value);
                  reset({});
                }}
              >
                <option value="">{t("seriesImport.chooseSlot")}</option>
                {slotOptions.map((slot) => (
                  <option key={slot.key} value={slot.key}>
                    {slot.label || slot.key}
                  </option>
                ))}
              </SelectInput>
            </label>
          </div>
        )}
        {choice?.kind === "existing" && (
          <label className="grid gap-1 text-xs text-ink-2" htmlFor="series-import-existing-slot">
            {t("seriesImport.slot")}
            <SelectInput
              id="series-import-existing-slot"
              value={slotKey}
              onChange={(event) => {
                setSlotKey(event.target.value);
                reset({});
              }}
            >
              <option value="">{t("seriesImport.chooseSlot")}</option>
              {choice.slots.map((slot) => (
                <option key={slot.key} value={slot.key}>
                  {slot.label || slot.key}
                </option>
              ))}
            </SelectInput>
          </label>
        )}

        {choice && (
          <div>
            <Tooltip content={planOnly ? t("seriesImport.observe") : undefined}><span className="inline-flex" tabIndex={planOnly ? 0 : undefined}><Button
              variant="primary"
              disabled={!slotKey || startPreview.isPending || planOnly}
              onClick={() => startPreview.mutate()}
            >
              {choice.kind === "add" ? t("seriesImport.addAndPreview") : t("seriesImport.preview")}
            </Button></span></Tooltip>
            {startPreview.isError && (
              <p className="mt-2 text-danger">{(startPreview.error as Error).message}</p>
            )}
          </div>
        )}

        {previewJobId && preview.data && seriesImportJobActive(preview.data) && (
          <p role="status" className="text-ink-3">
            {preview.data.error
              ? t("seriesImport.waitingForEpisodes")
              : t("seriesImport.previewing")}
          </p>
        )}
        {preview.data && ["failed", "cancelled"].includes(preview.data.status) && (
          <p role="alert" className="text-danger">
            {preview.data.error ?? t("seriesImport.previewFailed")}
          </p>
        )}
        {previewReport && (
          <div className="grid gap-2 rounded-panel border border-rule bg-canvas px-3 py-2">
            <p className="font-medium text-ink">
              {t("seriesImport.previewSummary", {
                ready: previewReport.ready,
                held: previewReport.held,
                registered: previewReport.registered,
              })}
            </p>
            {previewReport.truncated && (
              <p className="text-warning">{t("seriesImport.truncated")}</p>
            )}
            {seriesImportHeldGroups(previewReport).map((group) => (
              <details key={group.reason}>
                <summary className="cursor-pointer text-ink-2">
                  {t(seriesImportReasonKey(group.reason))} ({group.files.length})
                </summary>
                <ul className="mt-1 grid gap-0.5 text-xs text-ink-3">
                  {group.files.map((file) => (
                    <li key={file.relativePath} className="break-words">
                      {file.relativePath}
                      {file.detail ? ` — ${file.detail}` : ""}
                    </li>
                  ))}
                </ul>
              </details>
            ))}
            <ul className="grid gap-0.5 text-xs text-ink-2">
              {previewReport.files
                .filter((file) => file.status === "ready")
                .map((file) => (
                  <li key={file.relativePath} className="break-words">
                    <StateChip tone="success">{seriesImportEpisodeLabel(file) ?? "—"}</StateChip>{" "}
                    {file.relativePath}
                  </li>
                ))}
            </ul>
            <div>
              <Tooltip content={planOnly ? t("seriesImport.observe") : undefined}><span className="inline-flex" tabIndex={planOnly ? 0 : undefined}><Button
                variant="primary"
                disabled={
                  previewReport.ready === 0 ||
                  startApply.isPending ||
                  planOnly ||
                  (applyJobId !== null && !applyDone && seriesImportJobActive(applied.data))
                }
                onClick={() => startApply.mutate()}
              >
                {t("seriesImport.apply", { count: previewReport.ready })}
              </Button></span></Tooltip>
              <p className="mt-1 text-xs text-ink-3">{t("seriesImport.applyHint")}</p>
              {startApply.isError && (
                <p className="mt-2 text-danger">{(startApply.error as Error).message}</p>
              )}
            </div>
          </div>
        )}

        {applyJobId && applied.data && seriesImportJobActive(applied.data) && (
          <p role="status" className="text-ink-3">
            {t("seriesImport.applying")}
          </p>
        )}
        {applied.data && ["failed", "cancelled"].includes(applied.data.status) && (
          <p role="alert" className="text-danger">
            {applied.data.error ?? t("seriesImport.applyFailed")}
          </p>
        )}
        {applyReport && (
          <div
            role="status"
            className="grid gap-2 border-l-4 border-success bg-success/10 px-3 py-2"
          >
            <p className="font-medium text-ink">
              {t("seriesImport.applySummary", {
                registered: applyReport.registered,
                already: applyReport.alreadyRegistered,
                refused: applyReport.refused,
              })}
            </p>
            <ul className="grid gap-0.5 text-xs text-ink-2">
              {applyReport.files.map((file) => (
                <li key={file.relativePath} className="break-words">
                  {seriesImportEpisodeLabel(file) ?? "—"} · {file.relativePath} ·{" "}
                  {t(seriesImportOutcomeKey(file.outcome))}
                  {file.outcome === "refused" && file.detail ? ` — ${file.detail}` : ""}
                </li>
              ))}
            </ul>
            {applyReport.refused > 0 && (
              <p className="text-xs text-ink-3">{t("seriesImport.refusedHint")}</p>
            )}
          </div>
        )}
      </div>
    </Panel>
  );
}

/** TMDB matches for a show folder, in the style of the movie folder import. */
function SeriesImportIdentity({
  rootId,
  folder,
  chosen,
  onChoose,
}: {
  rootId: string;
  folder: string;
  chosen: SeriesImportChoice | null;
  onChoose: (choice: SeriesImportChoice | null) => void;
}) {
  const [search, setSearch] = useState<{ q: string; year: string } | null>(null);
  const [draft, setDraft] = useState({ q: "", year: "" });
  const suggestion = useQuery({
    queryKey: [
      "recovery",
      "video",
      "series-import",
      "suggest",
      rootId,
      folder,
      search?.q ?? null,
      search?.year ?? null,
    ],
    queryFn: () => api<SeriesImportSuggestion>(seriesImportSuggestPath(rootId, folder, search)),
  });
  const data = suggestion.data;
  const guess = data?.guess;
  const isChosen = (tmdbId: string, seriesId: string | null) =>
    chosen?.folder === folder &&
    (chosen.kind === "add" ? chosen.tmdbId === tmdbId : chosen.seriesId === seriesId);

  return (
    <div className="grid gap-2 border-l-2 border-accent pl-3 text-xs">
      <p className="font-medium text-ink">{t("seriesImport.matchTitle")}</p>
      {guess && (
        <p className="text-ink-2">
          {t("movieImport.folderSays", {
            title: guess.title || "—",
            year: guess.year === null ? "—" : String(guess.year),
          })}
        </p>
      )}
      <form
        className="flex flex-wrap items-end gap-2"
        onSubmit={(event) => {
          event.preventDefault();
          const q = draft.q.trim();
          setSearch(q ? { q, year: draft.year.trim() } : null);
        }}
      >
        <label className="grid gap-1 text-ink-2">
          {t("movieImport.searchTitle")}
          <TextInput
            value={draft.q}
            placeholder={guess?.title ?? ""}
            onChange={(event) => setDraft({ ...draft, q: event.target.value })}
          />
        </label>
        <label className="grid gap-1 text-ink-2">
          {t("movieImport.searchYear")}
          <TextInput
            className="w-24"
            inputMode="numeric"
            value={draft.year}
            placeholder={guess?.year ? String(guess.year) : ""}
            onChange={(event) =>
              setDraft({ ...draft, year: event.target.value.replace(/[^0-9]/g, "").slice(0, 4) })
            }
          />
        </label>
        <Button type="submit" variant="secondary">
          {t("movieImport.search")}
        </Button>
      </form>
      {suggestion.isLoading && <p className="text-ink-3">{t("movieImport.searching")}</p>}
      {suggestion.isError && <p className="text-danger">{(suggestion.error as Error).message}</p>}
      {data && !data.tmdbConfigured && <p className="text-warning">{t("movieImport.noTmdb")}</p>}
      {data && data.tmdbConfigured && data.matches.length === 0 && (
        <p className="text-ink-3">{t("movieImport.noMatches")}</p>
      )}
      <div className="grid gap-2">
        {data?.matches.map((match) => {
          const selected = isChosen(match.tmdbId, match.librarySeriesId);
          return (
            <div
              key={match.tmdbId}
              className={`flex items-start gap-3 rounded-panel border px-3 py-2 ${selected ? "border-accent bg-accent-subtle" : "border-rule bg-canvas"}`}
            >
              <SearchArtwork url={match.posterUrl} className="h-16 w-11 shrink-0" />
              <span className="min-w-0 flex-1">
                <span className="block font-medium text-ink">
                  {match.title}
                  {match.year !== null && <span className="text-ink-3"> ({match.year})</span>}
                </span>
                {match.overview && (
                  <span className="line-clamp-2 block text-ink-3">{match.overview}</span>
                )}
                {data.tagged && <StateChip tone="info">{t("movieImport.tagged")}</StateChip>}
                {match.librarySeriesId && (
                  <Link
                    to="/series/$id"
                    params={{ id: match.librarySeriesId }}
                    className="block text-accent underline"
                  >
                    {t("movieImport.inLibrary")}
                  </Link>
                )}
              </span>
              <Button
                variant={selected ? "primary" : "secondary"}
                onClick={() =>
                  onChoose(
                    selected
                      ? null
                      : match.librarySeriesId
                        ? {
                            kind: "existing",
                            folder,
                            seriesId: match.librarySeriesId,
                            title: match.title,
                            slots: match.librarySlots ?? [],
                          }
                        : {
                            kind: "add",
                            folder,
                            tmdbId: match.tmdbId,
                            title: match.title,
                            year: match.year,
                          }
                  )
                }
              >
                {selected
                  ? t("movieImport.chosen")
                  : match.librarySeriesId
                    ? t("seriesImport.useExisting")
                    : t("seriesImport.choose")}
              </Button>
            </div>
          );
        })}
      </div>
    </div>
  );
}
