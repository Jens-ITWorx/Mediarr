import { t } from "../i18n/messages.js";

/** OP078: failures clustering on one indexer or download client (GET /recovery/failure-patterns). */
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

const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value >= 0;

/** Fail-closed; a flag the counts do not support is unreadable rather than trusted. */
export function parseFailurePatterns(value: unknown): { since: string; patterns: FailurePattern[] } {
  if (!isObject(value) || typeof value.since !== "string" || !Array.isArray(value.patterns))
    throw new Error(t("failurePatterns.invalid"));
  for (const pattern of value.patterns)
    if (
      !isObject(pattern) ||
      (pattern.source !== "indexer" && pattern.source !== "client") ||
      typeof pattern.id !== "string" ||
      !isCount(pattern.total) ||
      !isCount(pattern.failed) ||
      pattern.failed > pattern.total ||
      typeof pattern.flagged !== "boolean" ||
      (pattern.flagged && !(pattern.failed >= 3 && pattern.failed * 2 >= pattern.total))
    )
      throw new Error(t("failurePatterns.invalid"));
  return value as unknown as { since: string; patterns: FailurePattern[] };
}

export function patternText(pattern: FailurePattern): string {
  return t(pattern.source === "indexer" ? "failurePatterns.indexer" : "failurePatterns.client", {
    name: pattern.name ?? t("failurePatterns.removed"),
    failed: pattern.failed,
    total: pattern.total,
  });
}
