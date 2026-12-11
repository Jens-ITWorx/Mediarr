import { describe, expect, it } from "vitest";
import { applyVersionPurposes } from "./version-purpose.js";

const slots = [
  { key: "default", label: "Default", rootFolderId: "r1", required: true },
  { key: "2160p", label: "UHD", rootFolderId: "r2", required: false },
];

describe("FS065 version purposes", () => {
  it("renames only labels and keeps every other slot field", () => {
    const result = applyVersionPurposes(slots, { default: "  TV   woonkamer ", "2160p": "UHD" });
    expect(result).toEqual({
      kind: "changed",
      slots: [
        { key: "default", label: "TV woonkamer", rootFolderId: "r1", required: true },
        slots[1],
      ],
    });
  });

  it("reports no change and refuses blank, overlong or duplicate names", () => {
    expect(applyVersionPurposes(slots, { default: "Default" })).toEqual({ kind: "unchanged" });
    expect(applyVersionPurposes(slots, { default: " " })).toEqual({ kind: "invalid", key: "default" });
    expect(applyVersionPurposes(slots, { default: "x".repeat(65) })).toEqual({ kind: "invalid", key: "default" });
    expect(applyVersionPurposes(slots, { default: "uhd" })).toEqual({ kind: "invalid", key: "2160p" });
  });
});
