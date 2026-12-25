import { describe, expect, it } from "vitest";
import { failureText } from "./failure-text.js";

describe("failure text", () => {
  it("puts a recorded path hold in words, with the time it was checked", () => {
    const text = failureText("import_path_blocked: output_path_unavailable: 2026-12-13T23:59:50.372Z");
    expect(text).not.toContain("import_path_blocked");
    expect(text).not.toContain("output_path_unavailable");
    expect(text).not.toContain("T23:59");
    expect(failureText("import_path_blocked: source_unavailable")).not.toContain("_");
  });
  it("leaves a provider's own text and an unknown code alone", () => {
    expect(failureText("Client says: no space left")).toBe("Client says: no space left");
    expect(failureText("import_path_blocked: something_new")).toBe("import_path_blocked: something_new");
  });
});
