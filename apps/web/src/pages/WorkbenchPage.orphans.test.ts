import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { withEnglishCatalog } from "../i18n/source-text.js";

// Catalog calls shown as their English templates (audit W13), so the visible text stays checked.
const source = withEnglishCatalog(readFileSync(new URL("./WorkbenchPage.tsx", import.meta.url), "utf8"));

describe("Workbench orphan remediation", () => {
  it("exposes bounded orphan review through the existing Workbench", () => {
    expect(source).toContain('"/workbench/orphans?limit=100"');
    expect(source).toContain('"/workbench/orphans/preview"');
    expect(source).toContain('"/workbench/orphans/apply"');
    expect(source).toContain('id="workbench-orphans"');
    expect(source).toContain('title={t("Orphan cleanup")}');
  });

  it("keeps preview read-only and apply explicitly reviewed", () => {
    expect(source.replace(/\s+/g, " ")).toContain(
      "Preview rechecks containment, inode/device identity and the complete"
    );
    expect(source).toContain("reviewed: true");
    expect(source).toContain("Confirm soft recycle");
    expect(source).toContain("recoverable recycle bin");
    expect(source).toContain("does not hard-delete the media");
  });

  it("keeps recycle disabled in Shadow Observe", () => {
    expect(source).toContain("Shadow Observe is active. Read-only review remains available");
    expect(source).toContain("disabled={observing || apply.isPending}");
    expect(source).toContain("Shadow Observe denies destructive effects.");
  });

  it("does not expose a hard-delete orphan operation", () => {
    expect(source).not.toContain("/workbench/orphans/delete");
    expect(source).not.toContain("hardDelete");
  });
});
