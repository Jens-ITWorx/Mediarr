import type { Db } from "@mediarr/database";

export interface ImportListOutcome {
  at: string;
  /** titles this run added to the library */
  added: number;
  /** titles that were already in the library */
  existing: number;
  /** titles this run left out (filters, exclusions, unresolved) */
  skipped: number;
}

const count = (value: unknown): number | null =>
  typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null;

/**
 * ST061: the outcome of each list's latest completed run, read from its recorded `lists.synced`
 * event. Only the most recent bounded window is read; a list whose last run is older, failed before
 * recording, or has a malformed payload simply has no outcome (the page then shows none).
 */
export async function latestImportListOutcomes(
  db: Db,
  sourceIds: readonly string[],
  window = 1000
): Promise<Map<string, ImportListOutcome>> {
  const wanted = new Set(sourceIds);
  const outcomes = new Map<string, ImportListOutcome>();
  const decided = new Set<string>();
  if (wanted.size === 0) return outcomes;
  const rows = await db
    .selectFrom("events")
    .select(["occurred_at", "payload"])
    .where("type", "=", "lists.synced")
    .orderBy("occurred_at", "desc")
    .orderBy("id", "desc")
    .limit(window)
    .execute();
  for (const row of rows) {
    let payload: { sourceId?: unknown; materialized?: Record<string, unknown> };
    try {
      payload = JSON.parse(row.payload) as typeof payload;
    } catch {
      continue;
    }
    const sourceId = typeof payload.sourceId === "string" ? payload.sourceId : null;
    if (!sourceId || !wanted.has(sourceId) || decided.has(sourceId)) continue;
    // the latest run decides; a malformed latest run is not replaced by an older, healthier one
    decided.add(sourceId);
    const materialized = payload.materialized ?? {};
    const added = count(materialized.added);
    const existing = count(materialized.existing);
    const skipped = count(materialized.skipped);
    if (added !== null && existing !== null && skipped !== null) {
      const at = row.occurred_at as string | Date;
      outcomes.set(sourceId, {
        at: at instanceof Date ? at.toISOString() : at,
        added,
        existing,
        skipped,
      });
    }
    if (decided.size === wanted.size) break;
  }
  return outcomes;
}
