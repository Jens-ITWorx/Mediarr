import { describe, expect, it } from "vitest";
import type { AttentionIncident, AttentionPage } from "@mediarr/contracts";
import { attentionInternalHref, compareAttentionRows, parseAttentionSearch, readAttentionPage, readAttentionReceipt, sameAttentionReview, settleAttentionFlow } from "./attention-inbox.js";
import { failingNotificationChannels } from "./home-signals.js";
import { canReviewDelugeRejection } from "./attention-inbox.js";

it("offers the Deluge review only on a current, resolvable unknown dispatch", () => {
  const held: AttentionIncident = {
    ...incident(), kind: "download-reconciliation", source: "download-recovery",
    detail: "dispatch_unknown_unprovable_absence", actions: ["resolve"],
    nextSteps: [{ kind: "action", action: "resolve", label: "resolve" }],
  };
  expect(canReviewDelugeRejection(held)).toBe(true);
  expect(canReviewDelugeRejection({ ...held, state: "resolved" })).toBe(false);
  expect(canReviewDelugeRejection({ ...held, detail: "stalled" })).toBe(false);
  expect(canReviewDelugeRejection({ ...held, severity: "warning" })).toBe(false);
  expect(canReviewDelugeRejection({ ...held, nextSteps: [] })).toBe(false);
});
const id = "11111111-1111-4111-8111-111111111111", second = "22222222-2222-4222-8222-222222222222", operationId = "33333333-3333-4333-8333-333333333333";
const incident = (): AttentionIncident => ({ id, revision: "a".repeat(64), kind: "integration-unhealthy", severity: "critical", title: "Current incident", detail: null, source: "operations", occurrences: 1,
  first_seen_at: "2026-11-07T00:00:00.000Z", last_seen_at: "2026-11-07T00:00:00.000Z", state: "open", snoozed_until: null, resolved_at: null, actions: ["retest", "open:/operations"],
  nextSteps: [{ kind: "action", action: "retest", label: "recheck" }, { kind: "open", href: "/operations", label: "open_related" }], explanation: null });
const page = (): AttentionPage => ({ incidents: [incident()], counts: { critical: 600, warning: 0, info: 0, open: 600, snoozed: 2, resolved: 4 }, pagination: { offset: 0, limit: 1, total: 600, hasMore: true } });
describe("scoped attention evidence and explicit recovery", () => {
  it("persists only real state/severity/paging filters and safely defaults malformed URLs", () => {
    expect(parseAttentionSearch({ attentionState: "resolved", attentionSeverity: "warning", attentionOffset: "25" })).toEqual({ attentionState: "resolved", attentionSeverity: "warning", attentionOffset: 25 });
    expect(parseAttentionSearch({ attentionState: "all", attentionSeverity: "urgent", attentionOffset: "-1", action: "resolve" })).toEqual({});
    expect(parseAttentionSearch({ attentionOffset: 1_000_001 })).toEqual({});
  });
  it("uses exact scoped counts rather than the loaded page and binds filters and paging", () => {
    expect(readAttentionPage(page(), "open", undefined, 0, 1).counts.open).toBe(600);
    expect(() => readAttentionPage(page(), "resolved", undefined, 0, 1)).toThrow();
    expect(() => readAttentionPage(page(), "open", "warning", 0, 1)).toThrow();
    expect(() => readAttentionPage(page(), "open", undefined, 25, 1)).toThrow();
    expect(() => readAttentionPage({ ...page(), counts: { ...page().counts, open: 1 } }, "open", undefined, 0, 1)).toThrow();
  });
  it("requires explicit notification-failure evidence separate from the top-three array", () => {
    expect(() => readAttentionPage(page(), "open", undefined, 0, 1, true)).toThrow();
    expect(readAttentionPage({ ...page(), notificationFailures: [] }, "open", undefined, 0, 1, true).notificationFailures).toEqual([]);
    expect(() => readAttentionPage({ ...page(), notificationFailures: [incident()] }, "open", undefined, 0, 1, true)).toThrow();
  });
  it("keeps priority ordering and resolved-time history honest", () => {
    const olderWarning = { ...incident(), id: second, severity: "warning" as const, first_seen_at: "2020-01-01T00:00:00.000Z" };
    expect(compareAttentionRows(incident(), olderWarning, "open")).toBeLessThan(0);
    expect(() => readAttentionPage({ ...page(), incidents: [olderWarning, incident()], counts: { ...page().counts, warning: 1, open: 601 }, pagination: { ...page().pagination, limit: 2, total: 601 } }, "open", undefined, 0, 2)).toThrow();
    const resolved = { ...incident(), state: "resolved" as const, actions: [], nextSteps: [], resolved_at: "2026-11-07T12:00:00.000Z" };
    expect(compareAttentionRows(resolved, { ...resolved, id: second, resolved_at: "2026-11-07T11:00:00.000Z" }, "resolved")).toBeLessThan(0);
    expect(() => readAttentionPage({ ...page(), incidents: [{ ...resolved, resolved_at: null }], pagination: { ...page().pagination, total: 1, hasMore: false } }, "resolved", undefined, 0, 1)).toThrow();
  });
  it("never exposes protocol-relative, backslash, control or external open links", () => {
    expect(attentionInternalHref("/operations?attentionState=open#attention")).toBe("/operations?attentionState=open#attention");
    for (const href of ["//outside.invalid", "/\\outside.invalid", "https://outside.invalid", "/\noutside.invalid", "javascript:alert(1)"]) expect(attentionInternalHref(href)).toBeNull();
    expect(failingNotificationChannels([{ ...incident(), kind: "notification_delivery_failing", actions: ["open:/\\outside.invalid"] }])[0]?.href).toBe("/integrations");
  });
  it("requires advertised rechecks and current revision; manual status updates stay explicit", () => {
    expect(sameAttentionReview(incident(), incident(), "retest")).toBe(true);
    expect(sameAttentionReview({ ...incident(), actions: [] }, incident(), "retest")).toBe(false);
    expect(sameAttentionReview({ ...incident(), revision: "b".repeat(64) }, incident(), "resolve")).toBe(false);
    expect(sameAttentionReview({ ...incident(), actions: [], nextSteps: [] }, incident(), "resolve")).toBe(true);
    expect(sameAttentionReview({ ...incident(), state: "resolved", resolved_at: "2026-11-07T12:00:00.000Z" }, incident(), "resolve")).toBe(false);
  });
  it("binds receipts to exact action/incident/operation and keeps queued separate from resolved", () => {
    const receipt = { incidentId: id, operationId, action: "retest", outcome: "queued", jobId: "actual-job" };
    expect(readAttentionReceipt(receipt, id, "retest", operationId).outcome).toBe("queued");
    for (const value of [{ ...receipt, incidentId: second }, { ...receipt, operationId: second }, { ...receipt, outcome: "resolved" }, { ...receipt, jobId: null }]) expect(() => readAttentionReceipt(value, id, "retest", operationId)).toThrow();
  });
  it("settles only existing operations across unmount and scope changes without recreating purges", () => {
    expect(settleAttentionFlow({ operationId, stage: "pending" }, operationId, { operationId, stage: "uncertain" })).toEqual({ operationId, stage: "uncertain" });
    expect(settleAttentionFlow(undefined, operationId, { operationId, stage: "uncertain" })).toBeUndefined();
    expect(settleAttentionFlow({ operationId: second, stage: "pending" }, operationId, null)).toEqual({ operationId: second, stage: "pending" });
  });
});
