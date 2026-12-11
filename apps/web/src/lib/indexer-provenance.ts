import { t } from "../i18n/messages.js";
import { formatRecent } from "./format.js";

/** ST043: GET /indexers/provenance — where each indexer came from and what still needs Prowlarr. */
export type IndexerOrigin = "prowlarr" | "mediarr" | "unknown";
export interface IndexerProvenanceEntry {
  id: string;
  name: string;
  origin: IndexerOrigin;
  evidence: string | null;
  relaysThroughProwlarr: boolean;
}
export interface IndexerProvenance {
  generatedAt: string;
  prowlarrConnected: boolean;
  latestReconcile: { reportId: string; at: string; location: string; missingInMediarr: number | null } | null;
  indexers: IndexerProvenanceEntry[];
  counts: { total: number; prowlarr: number; mediarr: number; unknown: number; relaysThroughProwlarr: number };
  truncated: boolean;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const isDate = (value: unknown): value is string => typeof value === "string" && Number.isFinite(Date.parse(value));
const count = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;
const ORIGINS: readonly string[] = ["prowlarr", "mediarr", "unknown"];

/** Reads the answer fail-closed: counts must agree with the rows, or nothing is shown as known. */
export function parseIndexerProvenance(value: unknown): IndexerProvenance {
  const fail = () => new Error(t("indexerProvenance.invalid"));
  if (
    !isObject(value) ||
    !isDate(value.generatedAt) ||
    typeof value.prowlarrConnected !== "boolean" ||
    typeof value.truncated !== "boolean" ||
    !Array.isArray(value.indexers) ||
    !isObject(value.counts)
  )
    throw fail();
  const reconcile = value.latestReconcile;
  if (
    reconcile !== null &&
    (!isObject(reconcile) ||
      typeof reconcile.reportId !== "string" ||
      !isDate(reconcile.at) ||
      typeof reconcile.location !== "string" ||
      !(reconcile.missingInMediarr === null || count(reconcile.missingInMediarr)))
  )
    throw fail();
  for (const entry of value.indexers)
    if (
      !isObject(entry) ||
      typeof entry.id !== "string" ||
      typeof entry.name !== "string" ||
      !ORIGINS.includes(entry.origin as string) ||
      typeof entry.relaysThroughProwlarr !== "boolean" ||
      // A relayed indexer is Prowlarr's by definition; anything else is contradictory.
      (entry.relaysThroughProwlarr && entry.origin !== "prowlarr")
    )
      throw fail();
  const rows = value.indexers as IndexerProvenanceEntry[];
  const c = value.counts;
  const tally = (origin: IndexerOrigin) => rows.filter((row) => row.origin === origin).length;
  if (
    c.total !== rows.length ||
    c.prowlarr !== tally("prowlarr") ||
    c.mediarr !== tally("mediarr") ||
    c.unknown !== tally("unknown") ||
    c.relaysThroughProwlarr !== rows.filter((row) => row.relaysThroughProwlarr).length
  )
    throw fail();
  return value as unknown as IndexerProvenance;
}

export function originLabel(origin: IndexerOrigin): string {
  return t(`indexerProvenance.origin.${origin}`);
}

/** The headline lines, in order. Prowlarr never connected means nothing is required. */
export function provenanceSummary(data: IndexerProvenance, now: number = Date.now()): string[] {
  if (!data.prowlarrConnected) return [t("indexerProvenance.notUsed")];
  const lines = [
    t("indexerProvenance.summary", { prowlarr: data.counts.prowlarr, total: data.counts.total }),
  ];
  const reconcile = data.latestReconcile;
  lines.push(
    !reconcile
      ? t("indexerProvenance.noReconcile")
      : reconcile.missingInMediarr === null
        ? t("indexerProvenance.reconcileUnreadable", { age: formatRecent(reconcile.at, now) })
        : t("indexerProvenance.reconcile", {
            age: formatRecent(reconcile.at, now),
            count: reconcile.missingInMediarr,
          })
  );
  if (data.counts.relaysThroughProwlarr > 0)
    lines.push(t("indexerProvenance.relays", { count: data.counts.relaysThroughProwlarr }));
  if (data.counts.unknown > 0) lines.push(t("indexerProvenance.unknownNote", { count: data.counts.unknown }));
  return lines;
}
