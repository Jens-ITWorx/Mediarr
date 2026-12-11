import { t } from "../i18n/messages.js";

export interface UnpackFailure {
  grabId: string;
  title: string;
  archiveCount: number;
  reason: string | null;
  failedAt: string;
  /** false = needs reconciliation (staging left behind, source changed): no simple retry */
  retryable: boolean;
}

/** OP107: the line under a failed unpack — why it failed and what can be done about it. */
export function unpackFailureText(item: Pick<UnpackFailure, "reason" | "retryable" | "archiveCount">): {
  reason: string;
  next: string;
} {
  const reason = item.reason?.trim() || t("unpackFailures.noReason");
  return {
    reason:
      item.archiveCount > 0
        ? t("unpackFailures.reasonWithArchives", { reason, count: item.archiveCount })
        : reason,
    next: t(item.retryable ? "unpackFailures.retryHint" : "unpackFailures.reviewHint"),
  };
}
