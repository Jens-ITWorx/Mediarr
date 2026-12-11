import type { ShadowDomainSummary, ShadowSummary } from "./shadow-summary.js";

/**
 * SN115: after seven days of Observe with high agreement, Start shows one card per ready media type
 * ("Ready to take over Films?") with the evidence. It only suggests: switching stays a deliberate
 * step on the Migration page, never automatic. Rules:
 *  - Observe has been on for at least 7 days (from the recorded start);
 *  - this week's saved comparisons for the domain reached at least 10 verdicts;
 *  - at least 90 % of them chose the same release, and none was unreadable;
 *  - the card was not put aside ("Not now") in the last 7 days.
 */
export const SUGGEST_AFTER_DAYS = 7;
export const MIN_VERDICTS = 10;
export const MIN_AGREEMENT = 0.9;
const DAY = 86_400_000;

export interface TakeoverSuggestion {
  domain: ShadowDomainSummary["domain"];
  same: number;
  verdicts: number;
  percent: number;
  observeDays: number;
}

export function takeoverSuggestions(
  summary: ShadowSummary | null | undefined,
  observe: { observe: boolean; since?: string | null } | null | undefined,
  dismissed: Partial<Record<string, number>>,
  now: number = Date.now()
): TakeoverSuggestion[] {
  if (!summary || !observe?.observe || !observe.since) return [];
  const since = Date.parse(observe.since);
  if (!Number.isFinite(since)) return [];
  const observeDays = Math.floor((now - since) / DAY);
  if (observeDays < SUGGEST_AFTER_DAYS) return [];
  return summary.domains.flatMap((domain): TakeoverSuggestion[] => {
    const verdicts = domain.same + domain.different;
    if (verdicts < MIN_VERDICTS || domain.unreadable > 0) return [];
    const agreement = domain.same / verdicts;
    if (agreement < MIN_AGREEMENT) return [];
    const putAside = dismissed[domain.domain];
    if (typeof putAside === "number" && now - putAside < SUGGEST_AFTER_DAYS * DAY) return [];
    return [{ domain: domain.domain, same: domain.same, verdicts, percent: Math.round(agreement * 100), observeDays }];
  });
}

const KEY = "mediarr.takeoverSuggestion.dismissed";

export function readDismissed(): Partial<Record<string, number>> {
  try {
    const value = JSON.parse(localStorage.getItem(KEY) ?? "{}") as unknown;
    if (!value || typeof value !== "object") return {};
    return Object.fromEntries(Object.entries(value).filter(([, at]) => typeof at === "number" && Number.isFinite(at))) as Record<string, number>;
  } catch {
    return {};
  }
}

export function storeDismissed(next: Partial<Record<string, number>>): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(next));
  } catch {
    /* private mode: the card returns next visit */
  }
}
