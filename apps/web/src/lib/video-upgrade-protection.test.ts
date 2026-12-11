import { describe, expect, it } from "vitest";
import { claimProtection, protectionBlocked, protectionReceipt, protectionSnapshot, settleProtection, type ProtectionIntent } from "./video-upgrade-protection.js";
const id = "00000000-0000-4000-8000-000000000001", other = "00000000-0000-4000-8000-000000000002", operationId = "00000000-0000-4000-8000-000000000003", revision = "a".repeat(64);
const snapshot = { kind: "movie" as const, id, protected: false, revision, updatedAt: null, activationState: "available" as const };
const intent: ProtectionIntent = { kind: "movie", id, protected: true, expectedRevision: revision };
const receipt = { operationId, reviewedRevision: revision, snapshot: { ...snapshot, protected: true, revision: "b".repeat(64), updatedAt: "2026-11-08T00:00:00.000Z" } };
describe("upgrade protection scoped evidence and operation ownership", () => {
  it("admits only exact current title snapshots and preserves unknown activation state", () => {
    expect(protectionSnapshot(snapshot, "movie", id)).toEqual(snapshot);
    expect(protectionSnapshot({ ...snapshot, activationState: "review_required" }, "movie", id)?.activationState).toBe("review_required");
    for (const bad of [{ ...snapshot, kind: "series" }, { ...snapshot, id: other }, { ...snapshot, protected: null }, { ...snapshot, revision: "broken" }, { ...snapshot, activationState: "safe" }, { ...snapshot, extra: 1 }]) expect(protectionSnapshot(bad, "movie", id)).toBeNull();
  });
  it("binds exact receipt operation, reviewed revision, parent and desired protection", () => {
    expect(protectionReceipt(receipt, intent, operationId)).toEqual(receipt.snapshot);
    for (const bad of [{ ...receipt, operationId: other }, { ...receipt, reviewedRevision: "c".repeat(64) }, { ...receipt, snapshot: { ...receipt.snapshot, id: other } }, { ...receipt, snapshot: { ...receipt.snapshot, kind: "series" } }, { ...receipt, snapshot: { ...receipt.snapshot, protected: false } }, { ...receipt, snapshot: { ...receipt.snapshot, updatedAt: "today" } }]) expect(protectionReceipt(bad, intent, operationId)).toBeNull();
  });
  it("accepts coherent no-op receipts without inventing a revision transition", () => {
    expect(protectionReceipt({ ...receipt, snapshot: { ...receipt.snapshot, revision } }, intent, operationId)?.revision).toBe(revision);
  });
  it("claims synchronously once and copies the immutable reviewed intent", () => {
    const input = { ...intent }, first = claimProtection(null, operationId, input)!;
    input.expectedRevision = "c".repeat(64);
    expect(first.expectedRevision).toBe(revision);
    expect(claimProtection(first, other, intent)).toBeNull();
    expect(protectionBlocked(first)).toBe(true);
    expect(claimProtection({ ...first, stage: "uncertain" }, other, intent)).toBeNull();
    expect(claimProtection({ ...first, stage: "reviewed" }, other, intent)).toBeNull();
  });
  it("never resurrects a purged flow or overwrites a newer operation on late acknowledgement", () => {
    const newer = claimProtection(null, other, intent)!;
    expect(settleProtection(undefined, operationId, "saved", receipt.snapshot)).toBeUndefined();
    expect(settleProtection(null, operationId, "saved", receipt.snapshot)).toBeNull();
    expect(settleProtection(newer, operationId, "saved", receipt.snapshot)).toBe(newer);
  });
  it("settles only its own token, keeping independent copies of acknowledged evidence", () => {
    const first = claimProtection(null, operationId, intent)!, acknowledged = { ...receipt.snapshot };
    const saved = settleProtection(first, operationId, "saved", acknowledged)!;
    acknowledged.revision = "c".repeat(64);
    expect(saved.snapshot?.revision).toBe(receipt.snapshot.revision);
    expect(protectionBlocked(saved)).toBe(false);
    expect(first.stage).toBe("preflight");
    expect(settleProtection(first, other, null)).toBe(first);
    expect(settleProtection(first, operationId, null)).toBeNull();
  });
});
