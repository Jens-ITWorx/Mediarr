import { ApiRequestError } from "./api.js";

/**
 * OM123 — bulk actions in the table views of books, comics and podcasts. Each selected item runs
 * through its own existing, guarded per-item route (compare-and-set where the route has one), one
 * at a time. One failing item never blocks the rest; once the server refuses because Observe or
 * deny-all blocks library changes, the remaining items are not attempted and are counted as such.
 */
export interface TableBulkOutcome {
  requested: number;
  succeeded: number;
  failed: number;
  /** items that were not attempted because Observe/deny-all refused the batch */
  blocked: number;
  /** the batch stopped on an Observe/deny-all refusal */
  observeBlocked: boolean;
}

/** True when the server refused because the runtime mode blocks library changes. */
export function isEffectDenied(error: unknown): boolean {
  return error instanceof ApiRequestError && String(error.apiError.code) === "EFFECT_DENIED";
}

export async function runTableBulk<T>(
  items: readonly T[],
  apply: (item: T) => Promise<unknown>,
  options: {
    canContinue?: () => boolean;
    onProgress?: (done: number, total: number) => void;
  } = {}
): Promise<TableBulkOutcome> {
  const outcome: TableBulkOutcome = {
    requested: items.length,
    succeeded: 0,
    failed: 0,
    blocked: 0,
    observeBlocked: false,
  };
  for (let index = 0; index < items.length; index += 1) {
    if (outcome.observeBlocked || (options.canContinue && !options.canContinue())) {
      outcome.blocked += 1;
      continue;
    }
    try {
      await apply(items[index]!);
      outcome.succeeded += 1;
    } catch (error) {
      if (isEffectDenied(error)) {
        outcome.observeBlocked = true;
        outcome.blocked += 1;
      } else outcome.failed += 1;
    }
    options.onProgress?.(index + 1, items.length);
  }
  return outcome;
}

/** Only the items whose follow state actually changes; the rest are already as asked. */
export function itemsToChange<T extends { monitored: boolean }>(items: readonly T[], monitored: boolean): T[] {
  return items.filter((item) => item.monitored !== monitored);
}

/** Selection helpers for a table: all visible selected, some, or none. */
export function selectionState(visibleIds: readonly string[], selected: ReadonlySet<string>): "all" | "some" | "none" {
  const count = visibleIds.filter((id) => selected.has(id)).length;
  if (count === 0) return "none";
  return count === visibleIds.length ? "all" : "some";
}
