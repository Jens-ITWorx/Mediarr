/**
 * SN119/SN074: the saved Shadow decision comparisons, summed per domain by the server
 * (GET /migration/shadow/summary). Everything here fails closed: a malformed answer is unknown,
 * never "no differences", and a domain that was never compared says so.
 */
export type ShadowSummaryDomain = "movie" | "series";

export interface ShadowDomainSummary {
  domain: ShadowSummaryDomain;
  app: "radarr" | "sonarr";
  reports: number;
  compared: number;
  same: number;
  different: number;
  other: number;
  unreadable: number;
  lastComparedAt: string | null;
}

export interface ShadowSummary {
  generatedAt: string;
  windowDays: number;
  since: string;
  truncated: boolean;
  domains: ShadowDomainSummary[];
}

const count = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

const isTime = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && Number.isFinite(Date.parse(value));

function parseDomain(raw: unknown): ShadowDomainSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const row = raw as Record<string, unknown>;
  const pair =
    (row.domain === "movie" && row.app === "radarr") || (row.domain === "series" && row.app === "sonarr");
  if (!pair) return null;
  const numbers = ["reports", "compared", "same", "different", "other", "unreadable"] as const;
  if (!numbers.every((key) => count(row[key]))) return null;
  if ((row.same as number) + (row.different as number) + (row.other as number) !== row.compared) return null;
  if (row.lastComparedAt !== null && !isTime(row.lastComparedAt)) return null;
  return row as unknown as ShadowDomainSummary;
}

/** The server answer, or null when any part is malformed (the caller shows "could not read"). */
export function parseShadowSummary(raw: unknown): ShadowSummary | null {
  if (!raw || typeof raw !== "object") return null;
  const body = raw as Record<string, unknown>;
  if (!isTime(body.generatedAt) || !isTime(body.since) || !count(body.windowDays) || typeof body.truncated !== "boolean")
    return null;
  if (!Array.isArray(body.domains)) return null;
  const domains = body.domains.map(parseDomain);
  if (domains.some((domain) => domain === null)) return null;
  const list = domains as ShadowDomainSummary[];
  if (new Set(list.map((domain) => domain.domain)).size !== list.length) return null;
  return { generatedAt: body.generatedAt, since: body.since, windowDays: body.windowDays, truncated: body.truncated, domains: list };
}

/**
 * How a domain stands this week:
 * - `never`: no comparison was ever saved;
 * - `stale`: compared before, but not in this window (the age says when);
 * - `inconclusive`: compared this week, but no grab reached a same/different verdict;
 * - `agrees`: only same releases this week;
 * - `differs`: at least one different release this week.
 */
export type ShadowDomainState = "never" | "stale" | "inconclusive" | "agrees" | "differs";

export function shadowDomainState(domain: ShadowDomainSummary): ShadowDomainState {
  if (domain.lastComparedAt === null) return "never";
  if (domain.reports === 0 && domain.unreadable === 0) return "stale";
  if (domain.different > 0) return "differs";
  if (domain.same > 0 && domain.unreadable === 0) return "agrees";
  return "inconclusive";
}

/** This week's totals over all domains; `compared` false when no domain was compared this week. */
export function shadowWeekTotals(summary: ShadowSummary): { same: number; different: number; compared: boolean } {
  return summary.domains.reduce<{ same: number; different: number; compared: boolean }>(
    (total, domain) => ({
      same: total.same + domain.same,
      different: total.different + domain.different,
      compared: total.compared || domain.reports > 0,
    }),
    { same: 0, different: 0, compared: false }
  );
}

/** The newest comparison over all domains, or null when nothing was ever compared. */
export function newestComparison(summary: ShadowSummary): string | null {
  return summary.domains.reduce<string | null>(
    (newest, domain) =>
      domain.lastComparedAt !== null && (newest === null || Date.parse(domain.lastComparedAt) > Date.parse(newest))
        ? domain.lastComparedAt
        : newest,
    null
  );
}

/** The Home block is for the comparison phase only: Observe or Shadow, read fresh. */
export function showsShadowBlock(observeKnown: boolean, takeoverMode: string | undefined): boolean {
  return observeKnown && (takeoverMode === "observe" || takeoverMode === "shadow");
}
