import { describe, expect, it } from "vitest";
import { fileOwnershipSeal } from "./file-ownership.js";

describe("VI029 fileOwnershipSeal", () => {
  it("keeps a managed seal with its check date and known co-owners", () => {
    expect(
      fileOwnershipSeal({ state: "managed", checkedAt: "2026-11-01T10:00:00.000Z", sharedWith: ["torrent", "torrent", "x"] })
    ).toEqual({ state: "managed", checkedAt: "2026-11-01T10:00:00.000Z", sharedWith: ["torrent"] });
  });
  it("keeps an external seal", () => {
    expect(fileOwnershipSeal({ state: "external", checkedAt: null }).state).toBe("external");
  });
  it("fails closed on missing, malformed or unknown states", () => {
    for (const value of [undefined, null, "managed", [], { state: "owned" }, { state: "unknown" }]) {
      expect(fileOwnershipSeal(value)).toEqual({ state: "unknown", checkedAt: null, sharedWith: [] });
    }
    expect(fileOwnershipSeal({ state: "managed", checkedAt: "not a date" }).checkedAt).toBeNull();
  });
});
