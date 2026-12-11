import { describe, expect, it } from "vitest";
import { formatPolicyRepresentationContext } from "./policy-inspector-context.js";

describe("formatPolicyRepresentationContext", () => {
  it("distinguishes the built-in HD and UHD slots", () => {
    expect(formatPolicyRepresentationContext({
      representationId: "rep-hd",
      representationSlotKey: "1080p",
      representationKind: "movie",
    })).toBe("HD · 1080p");
    expect(formatPolicyRepresentationContext({
      representationId: "rep-uhd",
      representationSlotKey: "2160p",
      representationKind: "movie",
    })).toBe("UHD · 2160p");
  });

  it("keeps custom canonical slot keys visible", () => {
    expect(formatPolicyRepresentationContext({
      representationId: "rep-flac",
      representationSlotKey: "flac",
      representationKind: "episode",
    })).toBe("Slot · flac");
  });

  it("does not guess a slot for an opaque policy-only representation scope", () => {
    expect(formatPolicyRepresentationContext({
      representationId: "policy-scope-only",
      representationSlotKey: null,
      representationKind: null,
    })).toBe("Representation scope");
    expect(formatPolicyRepresentationContext(undefined)).toBeNull();
  });
});
