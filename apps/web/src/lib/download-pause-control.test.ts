import { describe, expect, it } from "vitest";
import { readDownloadPauseControl, readDownloadPauseReceipt, settleDownloadPauseFlow } from "./download-pause-control.js";
const id = "11111111-1111-4111-8111-111111111111", ref = "movie:fixture";
describe("download pause control evidence", () => {
  it("settles the exact operation after scope replacement without recreating a purge or overwriting a newer operation", () => {
    const pending = { operationId: "first", stage: "pending" as const }, uncertain = { operationId: "first", stage: "uncertain" as const };
    expect(settleDownloadPauseFlow(pending, "first", uncertain)).toEqual(uncertain);
    expect(settleDownloadPauseFlow(pending, "first", null)).toBeNull();
    expect(settleDownloadPauseFlow(undefined, "first", uncertain)).toBeUndefined();
    const newer = { operationId: "second", stage: "pending" as const };
    expect(settleDownloadPauseFlow(newer, "first", uncertain)).toBe(newer);
  });
  it("requires exact grab/resource review and complete action evidence", () => {
    const value = { grabId: id, resourceRef: ref, state: "downloading", action: "pause", snapshot: "a".repeat(64), reviewedAt: "2026-11-07T12:00:00Z", blockedReason: null };
    expect(readDownloadPauseControl(value, id, ref).action).toBe("pause");
    for (const patch of [{ resourceRef: "movie:foreign" }, { grabId: "22222222-2222-4222-8222-222222222222" }, { snapshot: null }, { state: "unknown-state" }, { state: "paused" }, { blockedReason: "unsupported" }])
      expect(() => readDownloadPauseControl({ ...value, ...patch }, id, ref)).toThrow();
  });
  it("distinguishes actual confirmation from uncertain or contradictory receipts", () => {
    const value = { grabId: id, action: "pause", outcome: "confirmed", state: "paused" };
    expect(readDownloadPauseReceipt(value, id, "pause").outcome).toBe("confirmed");
    expect(readDownloadPauseReceipt({ ...value, outcome: "unconfirmed", state: "unknown" }, id, "pause").outcome).toBe("unconfirmed");
    for (const patch of [{ state: "downloading" }, { action: "resume" }, { grabId: "22222222-2222-4222-8222-222222222222" }, { outcome: "queued" }])
      expect(() => readDownloadPauseReceipt({ ...value, ...patch }, id, "pause")).toThrow();
  });
});
