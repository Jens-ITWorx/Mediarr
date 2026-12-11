import { describe, expect, it } from "vitest";
import { englishCatalog } from "../i18n/messages.js";
import { statusLabel } from "./status-catalog.js";

describe("status catalog", () => {
  it("reads a wire token as a label, whatever its case", () => {
    expect(statusLabel("needs_review")).toBe(englishCatalog["status.needs_review"]);
    expect(statusLabel("NEEDS_REVIEW")).toBe(englishCatalog["status.needs_review"]);
    expect(statusLabel("READY")).toBe(englishCatalog["status.ready"]);
  });
  it("humanizes an unknown token instead of showing an identifier", () => {
    expect(statusLabel("some_new_state")).toBe("Some new state");
  });
  it("leaves translated labels and data alone", () => {
    expect(statusLabel("Hash-match")).toBe("Hash-match");
    expect(statusLabel("case-sensitive")).toBe("case-sensitive");
    expect(statusLabel("Wordt geïmporteerd")).toBe("Wordt geïmporteerd");
    expect(statusLabel("MP3")).toBe("MP3");
    expect(statusLabel("12")).toBe("12");
    expect(statusLabel("flac")).toBe("flac");
  });
  it("keeps every catalog status to a few short words", () => {
    const labels = Object.entries(englishCatalog).filter(([key]) => key.startsWith("status."));
    expect(labels.length).toBeGreaterThan(50);
    for (const [, label] of labels) expect(label.split(" ").length).toBeLessThanOrEqual(3);
  });
});
