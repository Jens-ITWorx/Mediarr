import { describe, expect, it } from "vitest";
import { attentionArrivalHash, flashTargetId } from "./flash-target.js";

describe("a notification opens its own row (SN087)", () => {
  it("accepts only an attention incident hash", () => {
    expect(attentionArrivalHash("#attention-0b5f0f8e-6a52-4c1b")).toBe("#attention-0b5f0f8e-6a52-4c1b");
    expect(attentionArrivalHash("#attention")).toBeNull();
    expect(attentionArrivalHash("#attention-<img>")).toBeNull();
    expect(attentionArrivalHash("#naming")).toBeNull();
    expect(attentionArrivalHash("")).toBeNull();
  });
});

describe("found setting lights up (SN053)", () => {
  it("reads a usable element id from the hash", () => {
    expect(flashTargetId("#download-clients")).toBe("download-clients");
    expect(flashTargetId("settings-group-library")).toBe("settings-group-library");
    expect(flashTargetId("#")).toBeNull();
    expect(flashTargetId("#1abc")).toBeNull();
    expect(flashTargetId("#a b")).toBeNull();
    expect(flashTargetId("#%E0%A4%A")).toBeNull();
  });
});