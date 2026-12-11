import { t } from "../i18n/messages.js";

/** FE055: the shape `/insights/download-scorecard` returns and the small figures the panel shows. */
export interface ScorecardRow {
  id: string;
  name: string;
  grabs: number;
  imported: number;
  failed: number;
  importFailures: number;
  open: number;
  successRate: number | null;
  medianMinutes: number | null;
  averageBytesPerSecond: number | null;
  sizedSamples: number;
}

export interface DownloadScorecard {
  version: 1;
  windowDays: number;
  grabsExamined: number;
  truncated: boolean;
  clients: ScorecardRow[];
  trackers: ScorecardRow[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);
const num = (value: unknown): number | null => (typeof value === "number" && Number.isFinite(value) ? value : null);

function readRow(value: unknown): ScorecardRow {
  if (!isRecord(value) || typeof value.id !== "string" || typeof value.grabs !== "number")
    throw new Error(t("downloadScorecard.invalid"));
  return {
    id: value.id,
    name: typeof value.name === "string" ? value.name : "",
    grabs: value.grabs,
    imported: num(value.imported) ?? 0,
    failed: num(value.failed) ?? 0,
    importFailures: num(value.importFailures) ?? 0,
    open: num(value.open) ?? 0,
    successRate: num(value.successRate),
    medianMinutes: num(value.medianMinutes),
    averageBytesPerSecond: num(value.averageBytesPerSecond),
    sizedSamples: num(value.sizedSamples) ?? 0,
  };
}

export function readDownloadScorecard(value: unknown): DownloadScorecard {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.clients) || !Array.isArray(value.trackers))
    throw new Error(t("downloadScorecard.invalid"));
  return {
    version: 1,
    windowDays: num(value.windowDays) ?? 30,
    grabsExamined: num(value.grabsExamined) ?? 0,
    truncated: value.truncated === true,
    clients: value.clients.map(readRow),
    trackers: value.trackers.map(readRow),
  };
}

/** "83%" or the honest "nothing settled yet". */
export const formatSuccessRate = (rate: number | null): string =>
  rate === null ? t("downloadScorecard.noSettled") : `${Math.round(rate * 100)}%`;

/** "12.4 MB/s"; null when no client reported a size. */
export function formatSpeed(bytesPerSecond: number | null): string {
  if (bytesPerSecond === null) return t("downloadScorecard.speedUnknown");
  const mb = bytesPerSecond / 1_000_000;
  return t("downloadScorecard.speed", { value: mb >= 10 ? mb.toFixed(0) : mb.toFixed(1) });
}

/** "45 min" / "3.5 h". */
export function formatDuration(minutes: number | null): string {
  if (minutes === null) return t("downloadScorecard.durationUnknown");
  return minutes < 90 ? t("downloadScorecard.minutes", { value: Math.round(minutes) }) : t("downloadScorecard.hours", { value: (minutes / 60).toFixed(1) });
}

/** A row deserves attention when at least five grabs settled and a quarter or more failed. */
export const needsAttention = (row: Pick<ScorecardRow, "imported" | "failed">): boolean =>
  row.imported + row.failed >= 5 && row.failed / (row.imported + row.failed) >= 0.25;
