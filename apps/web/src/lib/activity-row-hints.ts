import type { ActivityItem } from "@mediarr/contracts";
import { t } from "../i18n/messages.js";
import { formatDateTime } from "./format.js";

/** OP025: a finished download waiting this long for its import becomes a warning. */
export const IMPORT_WAIT_WARNING_MS = 2 * 60 * 60 * 1000;

export interface ActivityRowHint {
  text: string;
  tone: "meta" | "warning";
  /** OP025: open the Import workbench */
  workbench?: boolean;
  /** OP026: run one observation pass at the download clients */
  checkClient?: boolean;
}

/** "3 h", "25 min", "2 d": a compact waiting time. */
export function compactDuration(ms: number): string {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  if (minutes < 60) return t("activityHints.minutes", { value: minutes });
  const hours = Math.round(minutes / 60);
  if (hours < 48) return t("activityHints.hours", { value: hours });
  return t("activityHints.days", { value: Math.round(hours / 24) });
}

/**
 * OP003 / OP025 / OP026 — the one line under an Activity row's title that says where it stands
 * without opening it: why it is stuck, how long a finished download has waited for its import, or
 * what an uncertain dispatch means. Null when the row has nothing to add.
 */
export function activityRowHint(item: ActivityItem, now: number = Date.now()): ActivityRowHint | null {
  if (item.state === "dispatch_unknown" || item.state === "reconciliation_required") {
    return {
      text:
        item.state === "dispatch_unknown"
          ? t("activityHints.dispatchUnknown")
          : t("activityHints.reconciliationRequired"),
      tone: "warning",
      checkClient: true,
    };
  }
  if (item.state === "completed" && item.grabRef && item.completedAt) {
    const waited = now - new Date(item.completedAt).getTime();
    if (Number.isFinite(waited) && waited >= 0) {
      const late = waited >= IMPORT_WAIT_WARNING_MS;
      return {
        text: late
          ? t("activityHints.importLate", { duration: compactDuration(waited) })
          : t("activityHints.importWaiting", { duration: compactDuration(waited) }),
        tone: late ? "warning" : "meta",
        ...(late ? { workbench: true } : {}),
      };
    }
  }
  if (item.error && item.phase !== "COMPLETED" && item.phase !== "CANCELLED") {
    return {
      text: t("activityHints.since", {
        what: item.error.whatHappened,
        time: formatDateTime(item.updatedAt),
      }),
      tone: "meta",
    };
  }
  return null;
}
