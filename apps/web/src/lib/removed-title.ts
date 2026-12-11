import type { MessageKey } from "../i18n/messages.js";

/**
 * SN062: a detail address whose title is gone explains itself from Mediarr's deletion record.
 * The parser fails closed; no record means the page says it cannot tell, never a guessed reason.
 */
export interface RemovedTitle {
  title: string;
  year: number | null;
  reason: string;
  at: string;
  by: string | null;
  blocksReacquire: boolean;
}

export function parseRemovedTitle(value: unknown): { removed: RemovedTitle | null } | null {
  if (!value || typeof value !== "object") return null;
  const removed = (value as { removed?: unknown }).removed;
  if (removed === null) return { removed: null };
  if (!removed || typeof removed !== "object") return null;
  const r = removed as Record<string, unknown>;
  if (typeof r.title !== "string" || typeof r.reason !== "string" || typeof r.at !== "string") return null;
  if (typeof r.blocksReacquire !== "boolean") return null;
  return {
    removed: {
      title: r.title,
      year: typeof r.year === "number" ? r.year : null,
      reason: r.reason,
      at: r.at,
      by: typeof r.by === "string" && r.by.length > 0 ? r.by : null,
      blocksReacquire: r.blocksReacquire,
    },
  };
}

const KNOWN_REASONS = new Set([
  "never_acquired",
  "acquisition_failed",
  "manually_deleted",
  "externally_deleted_unknown",
  "storage_offline",
  "representation_retired",
  "moved_unknown",
  "operator_deleted",
  "retention_pruned",
  "duplicate_removed",
  "replaced",
  "policy_removed",
]);

/** The i18n key that names a removal reason; an unknown reason reads as "other". */
export function removedReasonKey(reason: string): MessageKey {
  return `removedTitle.reason.${KNOWN_REASONS.has(reason) ? reason : "other"}` as MessageKey;
}

/** Only public library kinds are looked up; the address id must be a uuid. */
export function removedTitleRef(kind: string, id: string): string | null {
  return /^[0-9a-f-]{36}$/i.test(id) ? `${kind}:${id.toLowerCase()}` : null;
}
