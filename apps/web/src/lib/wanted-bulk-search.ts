import {
  classifyAcquisitionResponse,
  type AcquisitionSearchOutcome,
} from "./acquisition-search.js";
import { t } from "../i18n/messages.js";

export const MAX_BULK_SEARCH = 25;
export interface WantedSearchTarget {
  resourceRef: string;
  title: string;
}
export interface WantedBulkResult {
  requested: number;
  completed: number;
  grabbed: number;
  noMatch: number;
  deferred: number;
  failed: number;
  failures: (WantedSearchTarget & { message: string })[];
  outcomes: (WantedSearchTarget & { outcome: AcquisitionSearchOutcome })[];
  retryable: WantedSearchTarget[];
  remaining: WantedSearchTarget[];
}

function explicitlyUnsent(response: unknown): boolean {
  if (!response || typeof response !== "object") return false;
  const value = response as { grabbed?: unknown; perSlot?: unknown };
  return (
    value.grabbed === false &&
    Array.isArray(value.perSlot) &&
    value.perSlot.length > 0 &&
    value.perSlot.every((entry: unknown) => {
      if (
        !entry ||
        typeof entry !== "object" ||
        typeof (entry as { slot?: unknown }).slot !== "string" ||
        !(entry as { slot: string }).slot.trim()
      )
        return false;
      const result = (entry as { result?: unknown }).result;
      if (!result || typeof result !== "object") return false;
      const slot = result as Record<string, unknown>;
      return (
        slot.grabbed === false &&
        slot.grabId === null &&
        slot.pendingUntil === undefined &&
        typeof slot.reason === "string" &&
        slot.reason.trim().length > 0 &&
        (slot.reason !== "no acceptable candidate" ||
          (typeof slot.attemptId === "string" &&
            slot.attemptId.trim().length > 0 &&
            typeof slot.snapshotId === "string" &&
            slot.snapshotId.trim().length > 0 &&
            slot.grabId === null))
      );
    })
  );
}

/** Stop only unsent work: aborting an acquisition POST cannot undo a server-side dispatch. */
export async function runWantedBulkSearch(
  targets: readonly WantedSearchTarget[],
  send: (target: WantedSearchTarget) => Promise<unknown>,
  canContinue: () => boolean,
  onProgress?: (value: WantedBulkResult) => void
): Promise<WantedBulkResult> {
  const bounded = [
    ...new Map(targets.map((target) => [target.resourceRef, target])).values(),
  ].slice(0, MAX_BULK_SEARCH);
  const value: WantedBulkResult = {
    requested: bounded.length,
    completed: 0,
    grabbed: 0,
    noMatch: 0,
    deferred: 0,
    failed: 0,
    failures: [],
    outcomes: [],
    retryable: [],
    remaining: bounded,
  };
  for (const target of bounded) {
    if (!canContinue()) break;
    let outcome: AcquisitionSearchOutcome;
    let unsent = false;
    try {
      const response = await send(target);
      outcome = classifyAcquisitionResponse(response);
      unsent = explicitlyUnsent(response);
    } catch (error) {
      outcome = {
        status: "failed",
        message: error instanceof Error ? error.message : t("wanted.searchFailed"),
      };
    }
    value.completed++;
    value.outcomes.push({ ...target, outcome });
    const grabbed =
      outcome.status === "grabbed" || ("grabbed" in outcome && outcome.grabbed === true);
    const deferred = "pendingUntil" in outcome && Boolean(outcome.pendingUntil);
    if (grabbed) value.grabbed++;
    if (deferred) value.deferred++;
    if (outcome.status === "no_match") value.noMatch++;
    if (outcome.status === "failed") {
      value.failed++;
      value.failures.push({ ...target, message: outcome.message });
      // A retry of mixed sent/scheduled work could acquire the same release twice.
      if (unsent && !grabbed && !deferred) value.retryable.push(target);
    }
    value.remaining = bounded.slice(value.completed);
    onProgress?.({
      ...value,
      outcomes: [...value.outcomes],
      failures: [...value.failures],
      retryable: [...value.retryable],
    });
  }
  return value;
}
