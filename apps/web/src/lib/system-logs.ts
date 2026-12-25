import type { StateTone } from "../components/ui/index.js";

export const LOG_VIEW_LEVELS = ["debug", "info", "warn", "error"] as const;
export type LogViewLevel = (typeof LOG_VIEW_LEVELS)[number];

export interface LogEntryView {
  seq: number;
  time: string;
  level: "trace" | "debug" | "info" | "warn" | "error" | "fatal";
  msg: string;
  context: Record<string, unknown>;
}

export function logLevelTone(level: LogEntryView["level"]): StateTone {
  if (level === "error" || level === "fatal") return "danger";
  if (level === "warn") return "warning";
  if (level === "info") return "info";
  return "neutral";
}

/** Newest first, optionally narrowed to lines whose text contains `filter` (case-insensitive). */
export function visibleLogEntries(entries: readonly LogEntryView[], filter: string): LogEntryView[] {
  const needle = filter.trim().toLowerCase();
  const matching = needle
    ? entries.filter((entry) => `${entry.msg} ${JSON.stringify(entry.context)}`.toLowerCase().includes(needle))
    : [...entries];
  return matching.reverse();
}

export function logContextText(context: Record<string, unknown>): string | null {
  return Object.keys(context).length ? JSON.stringify(context, null, 2) : null;
}

export const systemLogsPath = (level: LogViewLevel, download = false) =>
  `/system/logs${download ? "/download" : ""}?level=${level}&limit=${download ? 2000 : 500}`;
