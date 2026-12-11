import { describe, expect, it } from "vitest";
import { claimManualVideo, manualVideoBlocked, manualVideoMutationFence, manualVideoGrabReceipt, sameManualVideoIntent, settleManualVideo, type ManualVideoIntent } from "./manual-video-acquire.js";
const attemptId = "00000000-0000-4000-8000-000000000001", snapshotId = "00000000-0000-4000-8000-000000000002", grabId = "00000000-0000-4000-8000-000000000003";
const intent: ManualVideoIntent = { actor: "actor", adult: false, role: "operator", resourceRef: "movie:title", representationTag: "4k", attemptId, snapshotId, configFingerprint: "1234567890abcdef", groupKey: "candidate", comparisonFingerprint: "a".repeat(64), legacyPack: false };
describe("manual video immutable intent and uncertainty fence", () => {
  it("claims synchronously before asynchronous confirmation and keeps a copied intent", () => {
    const input = { ...intent }, first = claimManualVideo(null, "one", input)!;
    input.representationTag = "other";
    expect(first.intent.representationTag).toBe("4k");
    expect(claimManualVideo(first, "two", intent)).toBeNull();
    expect(manualVideoBlocked(first)).toBe(true);
  });
  it("blocks every new intent while issued or unknown, including another slot or role", () => {
    const first = claimManualVideo(null, "one", intent)!;
    for (const stage of ["issued", "uncertain"] as const) expect(claimManualVideo({ ...first, stage }, "two", { ...intent, role: "admin", representationTag: "other" })).toBeNull();
  });
  it("distinguishes every current actor/privacy/evaluation/slot/candidate fact", () => {
    for (const change of [{ actor: "other" }, { adult: true }, { role: "admin" }, { resourceRef: "movie:other" }, { representationTag: "1080p" }, { attemptId: snapshotId }, { snapshotId: grabId }, { configFingerprint: "different" }, { groupKey: "other" }, { comparisonFingerprint: null }, { legacyPack: true }]) expect(sameManualVideoIntent(intent, { ...intent, ...change })).toBe(false);
  });
  it("does not resurrect removed state or clear a newer flow from a late response", () => {
    const next = claimManualVideo(null, "two", intent)!;
    expect(settleManualVideo(undefined, "one", "accepted", grabId)).toBeUndefined();
    expect(settleManualVideo(null, "one", "accepted", grabId)).toBeNull();
    expect(settleManualVideo(next, "one", "accepted", grabId)).toBe(next);
    expect(settleManualVideo(next, "one", null)).toBe(next);
  });
  it("known acceptance blocks reissuing the same exact intent but permits a new reviewed attempt", () => {
    const first = { ...claimManualVideo(null, "one", intent)!, stage: "accepted" as const, grabId };
    expect(claimManualVideo(first, "two", intent)).toBeNull();
    expect(claimManualVideo(first, "two", { ...intent, attemptId: snapshotId })).not.toBeNull();
  });
  it("preserves generic issued/unknown fences even when the separate query flow is absent", () => {
    expect(manualVideoMutationFence([{ status: "pending" }])).toBe(true);
    expect(manualVideoMutationFence([{ status: "error" }])).toBe(true);
    expect(manualVideoBlocked(null)).toBe(false);
    expect(manualVideoMutationFence([{ status: "success" }])).toBe(false);
    expect(manualVideoMutationFence([])).toBe(false);
  });
  it("accepts only the existing exact grabbed receipt, never merely a grab-shaped response", () => {
    const receipt = { status: "grabbed", attemptId, snapshotId, groupKey: intent.groupKey, grabId };
    expect(manualVideoGrabReceipt(receipt, intent)).toBe(grabId);
    for (const bad of [{ grabId }, { ...receipt, attemptId: snapshotId }, { ...receipt, groupKey: "other" }, { ...receipt, status: "failed" }, { ...receipt, snapshotId: null }, { ...receipt, grabId: "unknown" }]) expect(manualVideoGrabReceipt(bad, intent)).toBeNull();
    expect(settleManualVideo(claimManualVideo(null, "one", intent), "one", null)).toBeNull();
  });
});
