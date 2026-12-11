import { describe, expect, it } from "vitest";
import { modeChangeReceipt, offerActive, undoOutcome, UNDO_WINDOW_MS } from "./undo-at-action.js";

describe("undo at the action (OP120)", () => {
  it("offers undo only for a real recorded change, and only for a short while", () => {
    const receipt = modeChangeReceipt({ change: { changed: true, changeId: "c1", version: 3 } }, "Mode set to Safe", 1000);
    expect(receipt).toEqual({ kind: "config-change", id: "c1", label: "Mode set to Safe", at: 1000 });
    expect(modeChangeReceipt({ change: { changed: false } }, "x", 0)).toBeNull();
    expect(modeChangeReceipt({ semantics: {} }, "x", 0)).toBeNull();
    expect(offerActive(receipt, 1000 + UNDO_WINDOW_MS - 1)).toBe(true);
    expect(offerActive(receipt, 1000 + UNDO_WINDOW_MS)).toBe(false);
  });

  it("reads the result for exactly this action, and treats anything unclear as not undone", () => {
    const receipt = { kind: "config-change" as const, id: "c1", label: "", at: 0 };
    expect(undoOutcome({ results: [{ kind: "config-change", id: "c1", ok: true, message: "ok" }] }, receipt).ok).toBe(true);
    const refused = undoOutcome({ results: [{ kind: "config-change", id: "c1", ok: false, message: "newer change exists" }] }, receipt);
    expect(refused.ok).toBe(false);
    expect(refused.message).toContain("newer change exists");
    expect(undoOutcome({ results: [{ kind: "config-change", id: "other", ok: true }] }, receipt).ok).toBe(false);
    expect(undoOutcome(null, receipt).ok).toBe(false);
  });
});
