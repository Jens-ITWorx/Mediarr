import { applicationDisplayMessage } from "../i18n/application-message.js";
import { t } from "../i18n/messages.js";
export type AcquisitionSearchOutcome =
  | { status: "grabbed" }
  | { status: "no_match" }
  | { status: "deferred"; pendingUntil: string; grabbed?: true }
  | { status: "failed"; message: string; grabbed?: true; pendingUntil?: string };

const INCOMPLETE_RESULT = () => t("residual.automatic_search_returned_incomplete_result_evidence_a55f0b");

/** Retain sent/uncertain outcomes across component remounts in the actor-scoped mutation cache. */
export function hasAcquisitionRepeatFence(history: readonly { status: string; data?: unknown }[]): boolean {
  return history.some(entry => entry.status === "error" ||
    (entry.status === "success" && classifyAcquisitionResponse(entry.data).status !== "no_match"));
}
const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const hasIdentity = (value: unknown): value is string =>
  typeof value === "string" && value.trim().length > 0;

export interface AcquisitionSearchSlotEvidence {
  slot: string;
  outcome: AcquisitionSearchOutcome;
}

export function acquisitionSearchSlotEvidence(response: unknown): AcquisitionSearchSlotEvidence[] {
  if (!isRecord(response) || !Array.isArray(response.perSlot)) return [];
  const evidence: AcquisitionSearchSlotEvidence[] = [];
  for (const entry of response.perSlot) {
    if (
      !isRecord(entry) ||
      !hasIdentity(entry.slot) ||
      !isRecord(entry.result) ||
      typeof entry.result.grabbed !== "boolean"
    )
      continue;
    evidence.push({
      slot: entry.slot,
      outcome: classifyAcquisitionResponse({ grabbed: entry.result.grabbed, perSlot: [entry] }),
    });
  }
  return evidence;
}

export function classifyAcquisitionResponse(response: unknown): AcquisitionSearchOutcome {
  if (!isRecord(response) || !Array.isArray(response.perSlot) || response.perSlot.length === 0) {
    return { status: "failed", message: INCOMPLETE_RESULT() };
  }
  const failures: string[] = [];
  const pending: string[] = [];
  let grabbed = false;
  let reportedGrab = false;
  for (const entry of response.perSlot) {
    if (
      !isRecord(entry) ||
      !hasIdentity(entry.slot) ||
      !isRecord(entry.result) ||
      typeof entry.result.grabbed !== "boolean"
    ) {
      failures.push(INCOMPLETE_RESULT());
      continue;
    }
    const result = entry.result;
    reportedGrab ||= result.grabbed === true;
    if (result.grabbed === true) {
      if (
        !hasIdentity(result.attemptId) ||
        !hasIdentity(result.snapshotId) ||
        !hasIdentity(result.grabId)
      ) {
        failures.push(`${entry.slot}: ${INCOMPLETE_RESULT()}`);
      } else {
        grabbed = true;
        if (result.reason !== null)
          failures.push(
            `${entry.slot}: ${hasIdentity(result.reason) ? applicationDisplayMessage(result.reason, result.reasonMessage) : INCOMPLETE_RESULT()}`
          );
      }
    } else if (hasIdentity(result.reason) && result.reason !== "no acceptable candidate") {
      failures.push(`${entry.slot}: ${applicationDisplayMessage(result.reason, result.reasonMessage)}`);
    } else if (
      result.reason !== "no acceptable candidate" ||
      !hasIdentity(result.attemptId) ||
      !hasIdentity(result.snapshotId) ||
      result.grabId !== null
    ) {
      failures.push(`${entry.slot}: ${INCOMPLETE_RESULT()}`);
    } else if (result.pendingUntil !== undefined) {
      if (hasIdentity(result.pendingUntil) && Number.isFinite(Date.parse(result.pendingUntil))) {
        pending.push(result.pendingUntil);
      } else {
        failures.push(`${entry.slot}: ${INCOMPLETE_RESULT()}`);
      }
    }
  }
  if (response.grabbed !== reportedGrab) failures.push(INCOMPLETE_RESULT());
  pending.sort((left, right) => Date.parse(left) - Date.parse(right));
  const pendingUntil = pending[0];
  if (failures.length) {
    return {
      status: "failed",
      message: failures.join("; "),
      ...(grabbed ? { grabbed: true } : {}),
      ...(pendingUntil ? { pendingUntil } : {}),
    };
  }
  if (pendingUntil) {
    return { status: "deferred", pendingUntil, ...(grabbed ? { grabbed: true } : {}) };
  }
  return { status: grabbed ? "grabbed" : "no_match" };
}
