import type { MessageKey } from "../i18n/messages.js";

/** Series library import (owner decision 2026-12-16): take over a show folder without NFO files. */
export interface SeriesImportFolder {
  folder: string;
  videoFiles: number;
  registered: number;
  guess: { title: string; year: number | null };
}

export interface SeriesImportMatch {
  tmdbId: string;
  title: string;
  year: number | null;
  overview: string | null;
  posterUrl: string | null;
  librarySeriesId: string | null;
  /** The versions of the series already in the library. */
  librarySlots: { key: string; label: string }[] | null;
}

export interface SeriesImportSuggestion {
  guess: { title: string; year: number | null };
  tagged: boolean;
  tmdbConfigured: boolean;
  matches: SeriesImportMatch[];
}

export type SeriesImportHoldReason =
  | "no-episode-number"
  | "multi-episode"
  | "several-seasons"
  | "no-season-number"
  | "no-episode"
  | "ambiguous-episode"
  | "duplicate-episode"
  | "slot-unavailable"
  | "episode-has-file"
  | "cannot-register"
  | "unreadable";

export interface SeriesImportPreviewFile {
  relativePath: string;
  season: number | null;
  episode: number | null;
  status: "ready" | "held" | "registered";
  reason: SeriesImportHoldReason | null;
  detail: string | null;
}

export interface SeriesImportPreviewReport {
  mode: "preview";
  folder: string;
  examined: number;
  ready: number;
  held: number;
  registered: number;
  truncated: boolean;
  files: SeriesImportPreviewFile[];
}

export interface SeriesImportApplyReport {
  mode: "apply";
  registered: number;
  alreadyRegistered: number;
  refused: number;
  files: {
    relativePath: string;
    season: number | null;
    episode: number | null;
    outcome: "registered" | "already-registered" | "changed" | "refused";
    detail: string | null;
  }[];
}

export interface SeriesImportJob<R> {
  id: string;
  mode: "preview" | "apply";
  status: "queued" | "running" | "succeeded" | "failed" | "cancelled" | string;
  phase: string | null;
  error: string | null;
  report: R | null;
}

/** The series the operator picked: a TMDB match to add, or a series already in the library. */
export type SeriesImportChoice =
  | { kind: "add"; folder: string; tmdbId: string; title: string; year: number | null }
  | {
      kind: "existing";
      folder: string;
      seriesId: string;
      title: string;
      slots: { key: string; label: string }[];
    };

export function seriesImportFoldersPath(rootId: string): string {
  return `/recovery/video/series-import/folders?${new URLSearchParams({ rootId })}`;
}

export function seriesImportSuggestPath(
  rootId: string,
  folder: string,
  search: { q: string; year: string } | null
): string {
  const params = new URLSearchParams({ rootId, folder });
  if (search?.q) params.set("q", search.q);
  if (search?.q && /^[0-9]{4}$/.test(search.year)) params.set("year", search.year);
  return `/recovery/video/series-import/suggest?${params}`;
}

/** A job is still working until it finished, failed or was cancelled. */
export function seriesImportJobActive(job: { status: string } | undefined): boolean {
  return !job || job.status === "queued" || job.status === "running";
}

const HOLD_REASON: Record<SeriesImportHoldReason, MessageKey> = {
  "no-episode-number": "seriesImport.reason.noEpisodeNumber",
  "multi-episode": "seriesImport.reason.multiEpisode",
  "several-seasons": "seriesImport.reason.severalSeasons",
  "no-season-number": "seriesImport.reason.noSeasonNumber",
  "no-episode": "seriesImport.reason.noEpisode",
  "ambiguous-episode": "seriesImport.reason.ambiguousEpisode",
  "duplicate-episode": "seriesImport.reason.duplicateEpisode",
  "slot-unavailable": "seriesImport.reason.slotUnavailable",
  "episode-has-file": "seriesImport.reason.episodeHasFile",
  "cannot-register": "seriesImport.reason.cannotRegister",
  unreadable: "seriesImport.reason.unreadable",
};

/** The message that explains why a file was held back; unknown codes read as "cannot register". */
export function seriesImportReasonKey(reason: string | null): MessageKey {
  return HOLD_REASON[reason as SeriesImportHoldReason] ?? "seriesImport.reason.cannotRegister";
}

const OUTCOME: Record<SeriesImportApplyReport["files"][number]["outcome"], MessageKey> = {
  registered: "seriesImport.outcome.registered",
  "already-registered": "seriesImport.outcome.alreadyRegistered",
  changed: "seriesImport.outcome.changed",
  refused: "seriesImport.outcome.refused",
};

export function seriesImportOutcomeKey(
  outcome: SeriesImportApplyReport["files"][number]["outcome"]
): MessageKey {
  return OUTCOME[outcome];
}

/** "S01E02" for a mapped file; null when the file names no single episode. */
export function seriesImportEpisodeLabel(file: {
  season: number | null;
  episode: number | null;
}): string | null {
  if (file.season === null || file.episode === null) return null;
  return `S${String(file.season).padStart(2, "0")}E${String(file.episode).padStart(2, "0")}`;
}

/** The files the preview held back, grouped by reason, most frequent first. */
export function seriesImportHeldGroups(
  report: Pick<SeriesImportPreviewReport, "files">
): { reason: string; files: SeriesImportPreviewFile[] }[] {
  const groups = new Map<string, SeriesImportPreviewFile[]>();
  for (const file of report.files) {
    if (file.status !== "held") continue;
    const reason = file.reason ?? "cannot-register";
    groups.set(reason, [...(groups.get(reason) ?? []), file]);
  }
  return [...groups.entries()]
    .map(([reason, files]) => ({ reason, files }))
    .sort((a, b) => b.files.length - a.files.length || a.reason.localeCompare(b.reason));
}
