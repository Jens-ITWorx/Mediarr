import type { Db } from "@mediarr/database";

/** The two donors Shadow comparison covers, with the Mediarr domain each one stands for. */
export const SHADOW_SUMMARY_DOMAINS = [
  { domain: "movie", app: "radarr" },
  { domain: "series", app: "sonarr" },
] as const;
export const SHADOW_SUMMARY_WINDOW_DAYS = 7;
/** Bounded read: a window holding more reports than this says so (`truncated`). */
const MAX_WINDOW_REPORTS = 500;
const REPORT_MODE = "shadow-decision-comparison";

export interface ShadowDomainSummary {
  domain: (typeof SHADOW_SUMMARY_DOMAINS)[number]["domain"];
  app: (typeof SHADOW_SUMMARY_DOMAINS)[number]["app"];
  /** readable reports saved inside the window */
  reports: number;
  /** donor grabs compared inside the window */
  compared: number;
  same: number;
  different: number;
  /** compared grabs that are neither same nor different (no candidate, blocked, unmapped, error) */
  other: number;
  /** reports inside the window whose stored counts could not be read; never counted as agreement */
  unreadable: number;
  /** newest saved comparison for this donor, at any age; null means never compared */
  lastComparedAt: string | null;
}

export interface ShadowComparisonSummary {
  generatedAt: string;
  windowDays: number;
  since: string;
  truncated: boolean;
  domains: ShadowDomainSummary[];
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

/** Reads the stored `{ counts, compared }` result; anything malformed is null (fail closed). */
export function parseComparisonResult(
  raw: string | null
): { compared: number; same: number; different: number } | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const { counts, compared } = parsed as { counts?: unknown; compared?: unknown };
  if (!counts || typeof counts !== "object") return null;
  const total = count(compared);
  const same = count((counts as Record<string, unknown>).same_release);
  const different = count((counts as Record<string, unknown>).different_release);
  if (total === null || same === null || different === null || same + different > total) return null;
  return { compared: total, same, different };
}

/**
 * Read-only aggregate over saved Shadow decision comparisons (SN119/SN074): per donor domain the
 * same/different counts of the last seven days and the age of the newest comparison. It never runs
 * a comparison, never contacts a donor and never reads report plans (titles stay in the report).
 */
export async function summarizeShadowComparisons(
  db: Db,
  now: Date = new Date()
): Promise<ShadowComparisonSummary> {
  const since = new Date(now.getTime() - SHADOW_SUMMARY_WINDOW_DAYS * 86_400_000).toISOString();
  const apps = SHADOW_SUMMARY_DOMAINS.map((entry) => entry.app);
  // `migration_reports.mode` is free TEXT; the generated union predates this report kind.
  const windowRows = await db
    .selectFrom("migration_reports")
    .select(["source_app", "result"])
    .where("mode", "=", REPORT_MODE as never)
    .where("source_app", "in", apps)
    .where("created_at", ">=", since)
    .orderBy("created_at", "desc")
    .limit(MAX_WINDOW_REPORTS + 1)
    .execute();
  const newest = await db
    .selectFrom("migration_reports")
    .select(["source_app", (eb) => eb.fn.max("created_at").as("last")])
    .where("mode", "=", REPORT_MODE as never)
    .where("source_app", "in", apps)
    .groupBy("source_app")
    .execute();
  const truncated = windowRows.length > MAX_WINDOW_REPORTS;
  const rows = windowRows.slice(0, MAX_WINDOW_REPORTS);
  const domains = SHADOW_SUMMARY_DOMAINS.map(({ domain, app }): ShadowDomainSummary => {
    const summary: ShadowDomainSummary = {
      domain,
      app,
      reports: 0,
      compared: 0,
      same: 0,
      different: 0,
      other: 0,
      unreadable: 0,
      lastComparedAt: null,
    };
    for (const row of rows) {
      if (row.source_app !== app) continue;
      const result = parseComparisonResult(row.result);
      if (!result) {
        summary.unreadable++;
        continue;
      }
      summary.reports++;
      summary.compared += result.compared;
      summary.same += result.same;
      summary.different += result.different;
      summary.other += result.compared - result.same - result.different;
    }
    const last = newest.find((row) => row.source_app === app)?.last;
    summary.lastComparedAt = typeof last === "string" && last.length > 0 ? last : null;
    return summary;
  });
  return {
    generatedAt: now.toISOString(),
    windowDays: SHADOW_SUMMARY_WINDOW_DAYS,
    since,
    truncated,
    domains,
  };
}
