import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { withEnglishCatalog } from "../i18n/source-text.js";

// Catalog calls shown as their English templates (audit W13), so the visible text stays checked.
const source = withEnglishCatalog(readFileSync(new URL("./VideoRecoveryPage.tsx", import.meta.url), "utf8"));

describe("Restore/Rebuild representation-gap readiness", () => {
  it("does not render the empty state while gap evidence exists or is truncated", () => {
    expect(source).toContain("categories.representationGaps.count === 0");
    expect(source).toContain("!categories.representationGaps.truncated");
  });

  it("renders the bounded gap count and the Workbench handoff", () => {
    expect(source).toContain("data.categories.representationGaps.count");
    expect(source).toContain("data.categories.representationGaps.truncated");
    expect(source).toContain("data.handoffs.representationGaps");
    expect(source).toContain("Review representation gaps");
  });
});
