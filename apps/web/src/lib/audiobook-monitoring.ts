import type { AudiobookMonitoringSnapshot } from "@mediarr/contracts/list-responses";
import { t } from "../i18n/messages.js";
import { ApiRequestError } from "./api.js";

/** Only a known conflict reason becomes operator guidance; never echo arbitrary server details. */
export function audiobookMonitoringRecoveryHint(error: unknown): string | null {
  return error instanceof ApiRequestError &&
    error.status === 409 &&
    error.apiError.code === "CONFLICT" &&
    error.apiError.details?.reason === "legacy-audiobook-import-pending"
    ? t("residual.recover_retained_legacy_audiobook_imports_before_cha_df211d")
    : null;
}

export type { AudiobookMonitoringSnapshot } from "@mediarr/contracts/list-responses";

export interface AudiobookMonitoringAccessInput {
  sessionReady: boolean;
  isAdmin: boolean;
  observeReady: boolean;
  observe: unknown;
  detailReady: boolean;
  monitoring: unknown;
}

export type AudiobookMonitoringAccess =
  | { allowed: true }
  | {
      allowed: false;
      reason:
        | "session-unknown"
        | "admin-required"
        | "observe-unknown"
        | "observe-active"
        | "detail-unknown"
        | "monitoring-unknown";
    };

export interface AudiobookMonitoringView extends AudiobookMonitoringSnapshot {
  suppressedBy: ("Work" | "Author")[];
}

export function isAudiobookMonitoringSnapshot(
  value: unknown
): value is AudiobookMonitoringSnapshot {
  if (typeof value !== "object" || value === null) return false;
  const snapshot = value as Record<string, unknown>;
  if (
    typeof snapshot.edition !== "boolean" ||
    typeof snapshot.work !== "boolean" ||
    typeof snapshot.author !== "boolean" ||
    typeof snapshot.effective !== "boolean"
  ) {
    return false;
  }
  return snapshot.effective === (snapshot.edition && snapshot.work && snapshot.author);
}

export function audiobookMonitoringAccess(
  input: AudiobookMonitoringAccessInput
): AudiobookMonitoringAccess {
  if (!input.sessionReady) return { allowed: false, reason: "session-unknown" };
  if (!input.isAdmin) return { allowed: false, reason: "admin-required" };
  if (!input.observeReady || typeof input.observe !== "boolean") {
    return { allowed: false, reason: "observe-unknown" };
  }
  if (input.observe) return { allowed: false, reason: "observe-active" };
  if (!input.detailReady) return { allowed: false, reason: "detail-unknown" };
  if (!isAudiobookMonitoringSnapshot(input.monitoring)) {
    return { allowed: false, reason: "monitoring-unknown" };
  }
  return { allowed: true };
}

export function audiobookMonitoringView(value: unknown): AudiobookMonitoringView | null {
  if (!isAudiobookMonitoringSnapshot(value)) return null;
  const suppressedBy: AudiobookMonitoringView["suppressedBy"] = [];
  if (value.edition && !value.effective) {
    if (!value.work) suppressedBy.push("Work");
    if (!value.author) suppressedBy.push("Author");
  }
  return { ...value, suppressedBy };
}

export function createAudiobookMonitoringChange(
  value: unknown,
  expectedMonitored: boolean,
  monitored: boolean
): { expectedMonitored: boolean; monitored: boolean } | null {
  if (
    !isAudiobookMonitoringSnapshot(value) ||
    value.edition !== expectedMonitored ||
    value.edition === monitored
  ) {
    return null;
  }
  return { expectedMonitored, monitored };
}
