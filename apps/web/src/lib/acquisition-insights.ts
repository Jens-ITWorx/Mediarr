import { t } from "../i18n/messages.js";

/**
 * Indexer value (FE053) and time from airing to available (FE054): the shapes `/insights/acquisition`
 * and the series title insights return, plus the small calculations the panels show.
 */

export interface IndexerValueRow {
  indexerId: string;
  name: string;
  imported: number;
  unique: number;
  unknown: number;
  medianAirToImportHours: number | null;
  freshSamples: number;
  monthlyCost: number | null;
}

export interface AcquisitionInsights {
  version: 1;
  generatedAt: string;
  windowDays: number;
  freshWindowDays: number;
  grabsExamined: number;
  truncated: boolean;
  indexers: IndexerValueRow[];
  overallMedianAirToImportHours: number | null;
  slowestSeries: { seriesId: string; title: string; medianHours: number; samples: number }[];
}

export interface SeriesAirToImport {
  medianHours: number | null;
  samples: number;
  freshWindowDays: number;
  perIndexer: { indexerId: string; name: string; medianHours: number; samples: number }[];
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function readAcquisitionInsights(value: unknown): AcquisitionInsights {
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    !Array.isArray(value.indexers) ||
    !Array.isArray(value.slowestSeries) ||
    typeof value.grabsExamined !== "number" ||
    typeof value.freshWindowDays !== "number"
  )
    throw new Error(t("acquisitionInsights.invalid"));
  for (const row of value.indexers)
    if (!isRecord(row) || typeof row.indexerId !== "string" || typeof row.name !== "string" || typeof row.imported !== "number" || typeof row.unique !== "number")
      throw new Error(t("acquisitionInsights.invalid"));
  return value as unknown as AcquisitionInsights;
}

/** Title insights carry the series figure; anything else (films, older servers) has none. */
export function readSeriesAirToImport(value: unknown): SeriesAirToImport | null {
  if (!isRecord(value) || typeof value.samples !== "number" || !Array.isArray(value.perIndexer)) return null;
  if (value.medianHours !== null && typeof value.medianHours !== "number") return null;
  return value as unknown as SeriesAirToImport;
}

/** A delay in hours as a short human duration ("5 h", "2.5 d"). */
export function formatDelay(hours: number | null): string {
  if (hours === null || !Number.isFinite(hours)) return t("acquisitionInsights.noData");
  if (hours < 48) return t("acquisitionInsights.hours", { hours: Math.round(hours * 10) / 10 });
  return t("acquisitionInsights.days", { days: Math.round((hours / 24) * 10) / 10 });
}

/** FE053: monthly cost per unique import over the window, or null when either side is missing. */
export function costPerUnique(row: Pick<IndexerValueRow, "monthlyCost" | "unique">, windowDays: number): number | null {
  if (row.monthlyCost === null || row.unique === 0 || windowDays <= 0) return null;
  const months = windowDays / 30.4375;
  return Math.round(((row.monthlyCost * months) / row.unique) * 100) / 100;
}

/**
 * FE053: an indexer with imports in the window but none it alone delivered — and enough known
 * comparisons to say so — could be dropped without losing anything that was imported.
 */
export function replaceable(row: Pick<IndexerValueRow, "imported" | "unique" | "unknown">): boolean {
  return row.imported >= 5 && row.unique === 0 && row.unknown < row.imported / 2;
}

/** Parse a cost field: empty clears it, otherwise a non-negative amount with at most two decimals. */
export function parseCost(raw: string): { ok: true; value: number | null } | { ok: false } {
  const text = raw.trim().replace(",", ".");
  if (!text) return { ok: true, value: null };
  if (!/^\d{1,6}(\.\d{1,2})?$/.test(text)) return { ok: false };
  return { ok: true, value: Number(text) };
}
