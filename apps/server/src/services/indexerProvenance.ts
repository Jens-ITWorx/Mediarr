import type { Db } from "@mediarr/database";
import { prowlarrIdFromUrl } from "@mediarr/migration";

/**
 * ST043: where each of Mediarr's indexers came from, and what still depends on Prowlarr.
 *
 * The indexers table stores no provenance, so this is derived read-only from evidence Mediarr
 * already holds: the Prowlarr hosts the operator connected (its migration reports), the latest
 * Prowlarr reconcile (`indexers-preview`) and the Prowlarr config applies. What cannot be proven is
 * "unknown", never "mediarr". Nothing is written and no donor is contacted.
 */

export type IndexerOrigin = "prowlarr" | "mediarr" | "unknown";
export type IndexerOriginEvidence =
  | "prowlarr_endpoint"
  | "reconcile_match"
  | "prowlarr_apply"
  | "mediarr_definition"
  | "reconcile_direct"
  | null;

export interface IndexerProvenanceEntry {
  id: string;
  name: string;
  origin: IndexerOrigin;
  evidence: IndexerOriginEvidence;
  /** The URL is one of Prowlarr's per-indexer endpoints: every search still goes through Prowlarr. */
  relaysThroughProwlarr: boolean;
}

export interface IndexerProvenanceSummary {
  generatedAt: string;
  /** False when no Prowlarr report exists at all: Prowlarr was never connected, nothing is required. */
  prowlarrConnected: boolean;
  latestReconcile: {
    reportId: string;
    at: string;
    location: string;
    /** Null when the saved report has no readable count (unreadable, never zero). */
    missingInMediarr: number | null;
  } | null;
  indexers: IndexerProvenanceEntry[];
  counts: { total: number; prowlarr: number; mediarr: number; unknown: number; relaysThroughProwlarr: number };
  truncated: boolean;
}

/** Bounds both reads; more indexers or Prowlarr hosts than this are reported as truncated. */
const MAX_INDEXERS = 1000;
const MAX_PROWLARR_LOCATIONS = 50;

const parse = (json: string | null): unknown => {
  try {
    return JSON.parse(json ?? "null") as unknown;
  } catch {
    return null;
  }
};
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const list = (value: unknown): Record<string, unknown>[] =>
  Array.isArray(value) ? value.filter(isObject) : [];

export async function indexerProvenance(db: Db, now: number = Date.now()): Promise<IndexerProvenanceSummary> {
  const locationRows = await db
    .selectFrom("migration_reports")
    .select("source_location")
    .distinct()
    .where("source_app", "=", "prowlarr")
    .where("mode", "in", ["preview", "apply", "indexers-preview"] as never)
    .orderBy("source_location")
    .limit(MAX_PROWLARR_LOCATIONS + 1)
    .execute();
  const locations = locationRows.slice(0, MAX_PROWLARR_LOCATIONS).map((row) => row.source_location);

  const reconcileRow = await db
    .selectFrom("migration_reports")
    .select(["id", "source_location", "created_at", "plan"])
    .where("source_app", "=", "prowlarr")
    .where("mode", "=", "indexers-preview")
    .orderBy("created_at", "desc")
    .orderBy("id")
    .limit(1)
    .executeTakeFirst();
  const reconcile = isObject(parse(reconcileRow?.plan ?? null))
    ? (parse(reconcileRow!.plan) as Record<string, unknown>)
    : null;
  const matchedIds = new Set(
    list(reconcile?.matched).flatMap((entry) => (typeof entry.mediarrId === "string" ? [entry.mediarrId] : []))
  );
  const directIds = new Set(
    list(reconcile?.extraInMediarr).flatMap((entry) =>
      typeof entry.mediarrId === "string" &&
      typeof entry.reason === "string" &&
      entry.reason.startsWith("not a Prowlarr endpoint")
        ? [entry.mediarrId]
        : []
    )
  );
  const missingCount = isObject(reconcile?.counts) ? reconcile.counts.missingInMediarr : undefined;

  // Names a Prowlarr config apply created (latest apply per Prowlarr host). "skip-exists" proves nothing.
  const appliedNames = new Set<string>();
  for (const location of locations) {
    const apply = await db
      .selectFrom("migration_reports")
      .select(["plan"])
      .where("source_app", "=", "prowlarr")
      .where("source_location", "=", location)
      .where("mode", "=", "apply")
      .orderBy("created_at", "desc")
      .orderBy("id")
      .limit(1)
      .executeTakeFirst();
    const plan = parse(apply?.plan ?? null);
    for (const item of list(isObject(plan) ? plan.items : null))
      if (item.kind === "indexer" && item.action === "create" && typeof item.name === "string")
        appliedNames.add(item.name);
  }

  const rows = await db
    .selectFrom("indexers")
    .select(["id", "name", "protocol", "url", "definition_id", "updated_at"])
    .orderBy("name")
    .orderBy("id")
    .limit(MAX_INDEXERS + 1)
    .execute();
  const reconcileAt = reconcileRow ? Date.parse(reconcileRow.created_at) : Number.NaN;
  const indexers = rows.slice(0, MAX_INDEXERS).map((row): IndexerProvenanceEntry => {
    const relaysThroughProwlarr = locations.some((location) => prowlarrIdFromUrl(row.url, location) != null);
    // Reconcile evidence holds only for indexers unchanged since that report was taken.
    const reconcileCurrent =
      Number.isFinite(reconcileAt) && Number.isFinite(Date.parse(row.updated_at)) && Date.parse(row.updated_at) <= reconcileAt;
    const base = { id: row.id, name: row.name, relaysThroughProwlarr };
    if (relaysThroughProwlarr) return { ...base, origin: "prowlarr", evidence: "prowlarr_endpoint" };
    if (reconcileCurrent && matchedIds.has(row.id)) return { ...base, origin: "prowlarr", evidence: "reconcile_match" };
    if (appliedNames.has(row.name)) return { ...base, origin: "prowlarr", evidence: "prowlarr_apply" };
    if (row.protocol === "definition" && row.definition_id)
      return { ...base, origin: "mediarr", evidence: "mediarr_definition" };
    if (reconcileCurrent && directIds.has(row.id)) return { ...base, origin: "mediarr", evidence: "reconcile_direct" };
    return { ...base, origin: "unknown", evidence: null };
  });

  const count = (origin: IndexerOrigin) => indexers.filter((entry) => entry.origin === origin).length;
  return {
    generatedAt: new Date(now).toISOString(),
    prowlarrConnected: locations.length > 0,
    latestReconcile: reconcileRow
      ? {
          reportId: reconcileRow.id,
          at: reconcileRow.created_at,
          location: reconcileRow.source_location,
          missingInMediarr:
            typeof missingCount === "number" && Number.isInteger(missingCount) && missingCount >= 0
              ? missingCount
              : null,
        }
      : null,
    indexers,
    counts: {
      total: indexers.length,
      prowlarr: count("prowlarr"),
      mediarr: count("mediarr"),
      unknown: count("unknown"),
      relaysThroughProwlarr: indexers.filter((entry) => entry.relaysThroughProwlarr).length,
    },
    truncated: rows.length > MAX_INDEXERS || locationRows.length > MAX_PROWLARR_LOCATIONS,
  };
}
