import { attentionActionReceiptSchema, attentionPageSchema, safeAttentionOpenHref, type AttentionIncident, type AttentionPage } from "@mediarr/contracts";
import { t } from "../i18n/messages.js";
export type AttentionState = "open" | "snoozed" | "resolved";
export type AttentionSeverity = "critical" | "warning" | "info";
export type AttentionSearch = { attentionState?: AttentionState | undefined; attentionSeverity?: AttentionSeverity | undefined; attentionOffset?: number | undefined };
export type AttentionFlow = { operationId: string; stage: "pending" | "uncertain" } | null;
const states: readonly string[] = ["open", "snoozed", "resolved"], severities: readonly string[] = ["critical", "warning", "info"];
export function parseAttentionSearch(raw: Record<string, unknown>): AttentionSearch {
  const offset = typeof raw.attentionOffset === "number" ? raw.attentionOffset : typeof raw.attentionOffset === "string" && /^\d+$/.test(raw.attentionOffset) ? Number(raw.attentionOffset) : 0;
  return { ...(typeof raw.attentionState === "string" && states.includes(raw.attentionState) ? { attentionState: raw.attentionState as AttentionState } : {}),
    ...(typeof raw.attentionSeverity === "string" && severities.includes(raw.attentionSeverity) ? { attentionSeverity: raw.attentionSeverity as AttentionSeverity } : {}),
    ...(Number.isInteger(offset) && offset > 0 && offset <= 1_000_000 ? { attentionOffset: offset } : {}) };
}
export function attentionParams(state: AttentionState, severity: AttentionSeverity | undefined, offset: number, limit: number) {
  const params = new URLSearchParams({ state, offset: String(offset), limit: String(limit) }); if (severity) params.set("severity", severity); return params;
}
export function readAttentionPage(value: unknown, state: AttentionState, severity: AttentionSeverity | undefined, offset: number, limit: number, includeNotificationFailures = false): AttentionPage {
  const parsed = attentionPageSchema.safeParse(value);
  if (!parsed.success || parsed.data.pagination.offset !== offset || parsed.data.pagination.limit !== limit ||
    parsed.data.incidents.some(incident => incident.state !== state || (severity !== undefined && incident.severity !== severity)) ||
    new Set(parsed.data.incidents.map(incident => incident.id)).size !== parsed.data.incidents.length || parsed.data.pagination.total > parsed.data.counts[state] ||
    (severity === undefined && parsed.data.pagination.total !== parsed.data.counts[state]) ||
    (state === "open" && severity !== undefined && parsed.data.pagination.total !== parsed.data.counts[severity]) ||
    (includeNotificationFailures && parsed.data.notificationFailures === undefined) ||
    (parsed.data.notificationFailures !== undefined && (parsed.data.notificationFailures.length > parsed.data.counts.open || new Set(parsed.data.notificationFailures.map(incident => incident.id)).size !== parsed.data.notificationFailures.length)) ||
    parsed.data.notificationFailures?.some(incident => incident.kind !== "notification_delivery_failing" || incident.state !== "open") ||
    parsed.data.incidents.some(incident => incident.nextSteps.some(step => step.kind === "action" && (incident.state === "resolved" || (step.action === "retest" && !incident.actions.includes("retest"))))) ||
    parsed.data.incidents.some((incident, index, incidents) => index > 0 && compareAttentionRows(incidents[index - 1]!, incident, state) > 0)) throw new Error(t("attentionFlow.invalidEvidence"));
  return parsed.data;
}
export function compareAttentionRows(a: AttentionIncident, b: AttentionIncident, state: AttentionState): number {
  if (state === "resolved") return Date.parse(b.resolved_at!) - Date.parse(a.resolved_at!) || a.id.localeCompare(b.id);
  const priority = { critical: 0, warning: 1, info: 2 };
  return priority[a.severity] - priority[b.severity] || Date.parse(a.first_seen_at) - Date.parse(b.first_seen_at) || a.id.localeCompare(b.id);
}
/** Native URL parsing also treats backslashes as slashes. Reject them before exposing any href. */
export function attentionInternalHref(value: string): string | null {
  return safeAttentionOpenHref(value);
}
export function readAttentionReceipt(value: unknown, incidentId: string, action: "retest" | "resolve" | "snooze", operationId: string) {
  const parsed = attentionActionReceiptSchema.safeParse(value);
  if (!parsed.success || parsed.data.incidentId !== incidentId || parsed.data.action !== action || parsed.data.operationId !== operationId) throw new Error(t("attentionFlow.invalidEvidence"));
  return parsed.data;
}
export function settleAttentionFlow(previous: AttentionFlow | undefined, operationId: string, next: AttentionFlow): AttentionFlow | undefined {
  return previous?.operationId === operationId ? next : previous;
}
export function sameAttentionReview(current: AttentionIncident | undefined, reviewed: AttentionIncident, action: "retest" | "resolve" | "snooze") {
  return current?.id === reviewed.id && current.revision === reviewed.revision && current.state !== "resolved" &&
    (action !== "retest" || (current.actions.includes("retest") && current.nextSteps.some(step => step.kind === "action" && step.action === "retest")));
}

/** Only the server can prove the terminal client outcome. This is eligibility to ask it. */
export function canReviewDelugeRejection(incident: AttentionIncident) {
  return incident.state !== "resolved" && incident.kind === "download-reconciliation" &&
    incident.severity === "critical" && incident.source === "download-recovery" &&
    incident.detail === "dispatch_unknown_unprovable_absence" &&
    incident.actions.includes("resolve") &&
    incident.nextSteps.some(step => step.kind === "action" && step.action === "resolve");
}
