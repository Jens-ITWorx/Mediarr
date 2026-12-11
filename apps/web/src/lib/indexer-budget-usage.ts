import { indexerBudgetUsagePageSchema, type IndexerBudgetUsagePage } from "@mediarr/contracts";
import { t } from "../i18n/messages.js";

/** A missing counter or configured limit never means zero use or unlimited provider capacity. */
export function indexerBudgetLevel(used: number | null, limit: number | null): "unknown" | "normal" | "warning" | "exhausted" {
  if (used === null || limit === null || !Number.isSafeInteger(used) || used < 0 || !Number.isSafeInteger(limit) || limit <= 0) return "unknown";
  if (used >= limit) return "exhausted";
  return used / limit >= 0.8 ? "warning" : "normal";
}

/** Clamp only the visual meter, preserving the exact ledger count in the accompanying text. */
export function indexerBudgetMeter(used: number, limit: number): number {
  return Math.max(0, Math.min(used, limit));
}
export function readIndexerBudgetUsage(value: unknown, offset: number): IndexerBudgetUsagePage {
  const parsed = indexerBudgetUsagePageSchema.safeParse(value);
  if (!parsed.success || parsed.data.offset !== offset || parsed.data.limit !== 25 ||
      new Set(parsed.data.indexers.map(row => row.indexerId)).size !== parsed.data.indexers.length)
    throw new Error(t("indexerBudget.invalidEvidence"));
  return parsed.data;
}
