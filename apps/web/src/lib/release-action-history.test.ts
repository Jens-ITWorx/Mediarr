import { describe, expect, it } from "vitest";
import { releaseActionText, triedBefore } from "./release-action-history.js";

describe("release action history (OP121)", () => {
  it("names what happened and who did it", () => {
    const text = releaseActionText({ action: "forgiven", occurredAt: "2026-11-10T10:00:00Z", actor: "jens" });
    expect(text).toContain("jens");
  });
  it("says honestly when the person is unknown", () => {
    const known = releaseActionText({ action: "blocked", occurredAt: "x", actor: "jens" });
    const unknown = releaseActionText({ action: "blocked", occurredAt: "x", actor: null });
    expect(unknown).not.toContain("jens");
    expect(unknown).not.toBe(known);
  });
  it("tells whether a step was already tried", () => {
    const entries = [{ action: "forgiven", occurredAt: "x", actor: null }];
    expect(triedBefore(entries, "forgiven")).toBe(true);
    expect(triedBefore(entries, "blocked")).toBe(false);
  });
});
