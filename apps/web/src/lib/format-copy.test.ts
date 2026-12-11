import { describe, expect, it } from "vitest";
import { duplicateFormat } from "./format-copy.js";

describe("duplicate a custom format (ST029)", () => {
  it("copies conditions deeply with a new id, a copy name and no upstream link", () => {
    const original = {
      id: "f1",
      name: "x265",
      trashId: "trash-1",
      updatedAt: "2026-01-01T00:00:00.000Z",
      mediaDomains: ["movie"],
      spec: { conditions: [{ kind: "title", value: "x265" }] },
    };
    const copy = duplicateFormat(original, "f2", new Date("2026-11-06T00:00:00.000Z"));
    expect(copy).toMatchObject({ id: "f2", name: "x265 (copy)", trashId: null, mediaDomains: ["movie"] });
    expect(copy.updatedAt).toBe("2026-11-06T00:00:00.000Z");
    expect(copy.spec).toEqual(original.spec);
    expect(copy.spec).not.toBe(original.spec);
  });
});
