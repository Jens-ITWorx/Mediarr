import { t } from "../i18n/messages.js";
import { libraryProfileImpactSchema, libraryProfileImpactSummarySchema } from "@mediarr/contracts";
import { summarizeProfileImpact } from "./library-mass-edit.js";
import type { MassEditChange, MassEditItemResult, ReapplyMode, SeasonPassReviewItem, SpecialsChoice } from "./library-mass-edit.js";

type Row = Record<string, unknown>;
const object = (value: unknown): value is Row => !!value && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;
const count = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const revision = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const invalid = (): never => { throw new Error(t("libraryMassEdit.incompleteEvidence")); };

/** A successful HTTP status does not prove a complete batch. Match every requested target once. */
function exactRows(value: unknown, ids: readonly string[], key: "id" | "seriesId"): Row[] {
  if (!Array.isArray(value) || value.length !== ids.length || new Set(ids).size !== ids.length) return invalid();
  const remaining = new Set(ids);
  for (const row of value) {
    if (!object(row) || !text(row[key]) || !remaining.delete(row[key] as string) || typeof row.ok !== "boolean") return invalid();
    if (row.ok === false && (!text(row.code) || !text(row.message))) return invalid();
  }
  if (remaining.size) return invalid();
  return value as Row[];
}

export function requireMassEditEvidence(value: unknown, ids: readonly string[], kind: "movie" | "series", dryRun: boolean, change: MassEditChange): MassEditItemResult[] {
  if (!object(value) || value.kind !== kind || value.dryRun !== dryRun) return invalid();
  const rows = exactRows(value.results, ids, "id");
  const ok = rows.filter(row => row.ok);
  if (value.requested !== ids.length || value.succeeded !== ok.length || value.failed !== rows.length - ok.length ||
      value.denied !== rows.filter(row => !row.ok && row.code === "EFFECT_DENIED").length) return invalid();
  for (const row of ok) {
    if (!revision(row.revision)) return invalid();
    if (change.representationProfile && !libraryProfileImpactSchema.safeParse(row.impact).success) return invalid();
    if (!change.representationProfile && row.impact !== undefined) return invalid();
    for (const key of ["representationProfile", "tags", "seriesType"] as const) {
      if (change[key] !== undefined && row[key] !== "changed" && row[key] !== "unchanged") return invalid();
      if (row[key] !== undefined && row[key] !== "changed" && row[key] !== "unchanged") return invalid();
      if (change[key] === undefined && row[key] === "changed") return invalid();
    }
  }
  if (change.representationProfile) {
    const summary = libraryProfileImpactSummarySchema.safeParse(value.profileImpact);
    const expected = summarizeProfileImpact(rows as unknown as MassEditItemResult[]);
    if (!summary.success || Object.entries(expected).some(([key, count]) => summary.data[key as keyof typeof expected] !== count)) return invalid();
  } else if (value.profileImpact !== undefined) return invalid();
  return rows as unknown as MassEditItemResult[];
}

export function requireSeasonPassReviewEvidence(value: unknown, ids: readonly string[], mode: ReapplyMode, specials: SpecialsChoice): SeasonPassReviewItem[] {
  if (!object(value) || value.version !== 1 || value.mode !== mode || value.specials !== specials) return invalid();
  const rows = exactRows(value.items, ids, "seriesId");
  for (const row of rows.filter(row => row.ok)) {
    if (row.mode !== mode || row.specials !== specials || !revision(row.revision) || !text(row.reviewToken) ||
        !count(row.toMonitor) || !count(row.toUnmonitor) || !count(row.unmonitoredWithFiles) ||
        row.unmonitoredWithFiles > row.toUnmonitor || !Array.isArray(row.seasonChanges)) return invalid();
    const seen = new Set<number>();
    for (const season of row.seasonChanges) {
      if (!object(season) || !count(season.season) || typeof season.monitored !== "boolean" || seen.has(season.season)) return invalid();
      seen.add(season.season);
    }
  }
  return rows as unknown as SeasonPassReviewItem[];
}

export function requireSeasonPassApplyEvidence(value: unknown, ids: readonly string[], mode: ReapplyMode, specials: SpecialsChoice): { applied: number; failed: { seriesId: string; message: string }[] } {
  if (!object(value) || value.version !== 1 || value.mode !== mode || value.specials !== specials) return invalid();
  const rows = exactRows(value.results, ids, "seriesId");
  const applied = rows.filter(row => row.ok).length;
  if (value.applied !== applied || value.failed !== rows.length - applied ||
      value.denied !== rows.filter(row => !row.ok && row.code === "EFFECT_DENIED").length) return invalid();
  for (const row of rows.filter(row => row.ok)) {
    if (row.version !== 1 || row.mode !== mode || row.specials !== specials ||
        !count(row.monitored) || !count(row.unmonitored) || !count(row.seasonsChanged)) return invalid();
  }
  return { applied, failed: rows.filter(row => !row.ok).map(row => ({ seriesId: row.seriesId as string, message: row.message as string })) };
}
