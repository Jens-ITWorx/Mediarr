import { t } from "../i18n/messages.js";
import { formatRelative } from "./format.js";

/**
 * Download Problems list helpers (OP073, OP074, OP076, OP077, OP079): ordering, filters and the
 * short lines a row shows without opening it.
 */
export interface ProblemLike {
  fingerprint: string;
  problemType: string;
  strikes: number;
  /** Optional for older servers. */
  strikeLimit?: number;
  blocked: boolean;
  firstSeenAt: string;
  lastSeenAt: string;
  quarantine: readonly unknown[];
  rehunt: { attempts: number; nextAttemptAt: string | null; exhausted: boolean } | null;
}

export type ProblemFilter = { kind: "all" } | { kind: "type"; type: string } | { kind: "blocked" } | { kind: "quarantined" };

/** OP079: whether a problem appeared after the previous visit. */
export function isNewSince(problem: Pick<ProblemLike, "firstSeenAt">, lastVisit: number | null): boolean {
  if (lastVisit == null) return false;
  const at = Date.parse(problem.firstSeenAt);
  return Number.isFinite(at) && at > lastVisit;
}

function matches(problem: ProblemLike, filter: ProblemFilter): boolean {
  if (filter.kind === "type") return problem.problemType === filter.type;
  if (filter.kind === "blocked") return problem.blocked;
  if (filter.kind === "quarantined") return problem.quarantine.length > 0;
  return true;
}

/** OP076 / OP077 / OP079: filtered, new ones first, then the most recent failure first. */
export function arrangeProblems<T extends ProblemLike>(problems: readonly T[], filter: ProblemFilter, lastVisit: number | null): T[] {
  return problems
    .filter((problem) => matches(problem, filter))
    .map((problem, index) => ({ problem, index, fresh: isNewSince(problem, lastVisit), at: Date.parse(problem.lastSeenAt) }))
    .sort((a, b) => {
      if (a.fresh !== b.fresh) return a.fresh ? -1 : 1;
      const byTime = (Number.isFinite(b.at) ? b.at : 0) - (Number.isFinite(a.at) ? a.at : 0);
      return byTime !== 0 ? byTime : a.index - b.index;
    })
    .map((entry) => entry.problem);
}

/** OP076: how many problems of each type, for the filter chips. */
export function problemTypeCounts(problems: readonly Pick<ProblemLike, "problemType">[]): Array<{ type: string; count: number }> {
  const counts = new Map<string, number>();
  for (const problem of problems) counts.set(problem.problemType, (counts.get(problem.problemType) ?? 0) + 1);
  return [...counts].map(([type, count]) => ({ type, count })).sort((a, b) => b.count - a.count || a.type.localeCompare(b.type));
}

/** OP073: "2 of 3: at 3 this release is blocked automatically". */
export function strikeText(problem: Pick<ProblemLike, "strikes" | "strikeLimit" | "blocked">): string {
  if (problem.strikeLimit == null || problem.blocked)
    return problem.strikes === 1 ? t("recoveryPage.strike", { strikes: problem.strikes }) : t("recoveryPage.strikes", { strikes: problem.strikes });
  return t("recoveryList.strikesOfLimit", { strikes: problem.strikes, limit: problem.strikeLimit });
}

/** OP074: the next automatic retry, in the row itself. */
export function nextAttemptText(rehunt: ProblemLike["rehunt"], now: number = Date.now()): string | null {
  if (!rehunt || rehunt.exhausted || !rehunt.nextAttemptAt) return null;
  return t("recoveryList.nextAttempt", { when: formatRelative(rehunt.nextAttemptAt, now) });
}

/** OP086: how long a payload has waited in quarantine; after 30 days it asks for a decision. */
export const QUARANTINE_OLD_DAYS = 30;
export function quarantineAge(
  quarantinedAt: string,
  now: number = Date.now()
): { days: number; old: boolean; text: string } | null {
  const at = Date.parse(quarantinedAt);
  if (!Number.isFinite(at)) return null;
  const days = Math.max(0, Math.floor((now - at) / 86_400_000));
  const old = days > QUARANTINE_OLD_DAYS;
  const base =
    days === 0
      ? t("recoveryList.quarantineToday")
      : t(days === 1 ? "recoveryList.quarantineDay" : "recoveryList.quarantineDays", { count: days });
  return { days, old, text: old ? `${base} · ${t("recoveryList.quarantineOld")}` : base };
}
