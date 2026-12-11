import { describe, expect, it } from "vitest";
import { secretPasteWarning } from "./secret-paste.js";

describe("pasted secret check (ST011)", () => {
  it("names spaces, line breaks and an unusual length", () => {
    expect(secretPasteWarning("abc123")).toBeNull();
    expect(secretPasteWarning(" abc123")).toMatch(/space/i);
    expect(secretPasteWarning("abc123 ")).toMatch(/space/i);
    expect(secretPasteWarning("abc\n123")).toMatch(/line break/i);
    expect(secretPasteWarning("x".repeat(600))).toMatch(/600/);
    expect(secretPasteWarning("")).toBeNull();
  });
});
