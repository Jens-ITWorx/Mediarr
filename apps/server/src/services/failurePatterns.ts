import type { Db } from "@mediarr/database";
import { sql } from "@mediarr/database";
import { hideAdultRef } from "./adultScope.js";

/**
 * OP078: failures that cluster on one indexer or one download client over the last days. A source
 * is flagged only with enough evidence (at least MIN_FAILURES failures and half of its grabs).
 * Read-only: it points at the source, it never disables it.
 */
export const PATTERN_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const MIN_FAILURES = 3;
const FAILED = ["failed", "abandoned"] as const;

export interface FailurePattern {
  source: "indexer" | "client";
  id: string;
  name: string | null;
  total: number;
  failed: number;
  latestFailureAt: string | null;
  latestReason: string | null;
  flagged: boolean;
}

/** Pure: enough failures and at least half of the source's grabs. */
export function isPattern(failed: number, total: number): boolean {
  return failed >= MIN_FAILURES && total > 0 && failed * 2 >= total;
}

export async function failurePatterns(
  db: Db,
  options: { hidePrivate: boolean; now?: Date }
): Promise<{ since: string; patterns: FailurePattern[] }> {
  const since = new Date((options.now ?? new Date()).getTime() - PATTERN_WINDOW_MS).toISOString();
  const patterns: FailurePattern[] = [];
  for (const source of ["indexer", "client"] as const) {
    const column = source === "indexer" ? "grabs.indexer_id" : "grabs.download_client_id";
    let query = db
      .selectFrom("grabs")
      .select([
        sql<string>`${sql.ref(column)}`.as("id"),
        sql<number>`count(*)`.as("total"),
        sql<number>`sum(case when grabs.status in ('failed','abandoned') then 1 else 0 end)`.as("failed"),
        sql<string | null>`max(case when grabs.status in ('failed','abandoned') then grabs.grabbed_at end)`.as("latest"),
      ])
      .where(sql.ref(column), "is not", null)
      .where("grabs.grabbed_at", ">=", since)
      .groupBy(sql.ref(column))
      .limit(200);
    if (options.hidePrivate) query = query.where(hideAdultRef("grabs.resource_ref"));
    for (const row of await query.execute()) {
      const failed = Number(row.failed ?? 0);
      const total = Number(row.total);
      if (failed === 0) continue;
      let reasonQuery = db
        .selectFrom("grabs")
        .select("failure_reason")
        .where(sql.ref(column), "=", row.id)
        .where("status", "in", [...FAILED])
        .where("grabbed_at", ">=", since)
        .orderBy("grabbed_at", "desc")
        .limit(1);
      if (options.hidePrivate) reasonQuery = reasonQuery.where(hideAdultRef("grabs.resource_ref"));
      const reason = await reasonQuery.executeTakeFirst();
      const named =
        source === "indexer"
          ? await db.selectFrom("indexers").select("name").where("id", "=", row.id).executeTakeFirst()
          : await db.selectFrom("download_clients").select("name").where("id", "=", row.id).executeTakeFirst();
      patterns.push({
        source,
        id: row.id,
        name: named?.name ?? null,
        total,
        failed,
        latestFailureAt: row.latest,
        latestReason: reason?.failure_reason ? String(reason.failure_reason).slice(0, 300) : null,
        flagged: isPattern(failed, total),
      });
    }
  }
  patterns.sort((a, b) => Number(b.flagged) - Number(a.flagged) || b.failed - a.failed);
  return { since, patterns: patterns.slice(0, 50) };
}
