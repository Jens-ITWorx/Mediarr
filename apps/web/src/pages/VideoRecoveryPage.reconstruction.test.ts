import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { withEnglishCatalog } from "../i18n/source-text.js";

// Catalog calls shown as their English templates (audit W13), so the visible text stays checked.
const source = withEnglishCatalog(readFileSync(new URL("./VideoRecoveryPage.tsx", import.meta.url), "utf8"));

describe("bounded first-run reconstruction reachability", () => {
  it("keeps the Movie preview/apply workflow with explicit profile and slot selection", () => {
    expect(source).toContain('"/recovery/video/reconstruct/preview"');
    expect(source).toContain('"/recovery/video/reconstruct/apply"');
    expect(source).toContain('"Reconstruct new Movie"');
    expect(source).toContain("Authoritative local NFO");
    expect(source).toContain("Preview reconstruction");
    expect(source).toContain("Apply reconstruction");
  });

  it("exposes the bounded Series episode workflow without filename identity inference", () => {
    expect(source).toContain('"/recovery/video/reconstruct-series/preview"');
    expect(source).toContain('"/recovery/video/reconstruct-series/apply"');
    expect(source).toContain('"Reconstruct Series episode"');
    expect(source).toContain("Authoritative Series + episode NFO evidence");
    expect(source).toContain("tvshow.nfo");
    expect(source).toContain("basename-matched episode NFO");
    expect(source).toContain("Other episodes may remain in the same season folder");
  });

  it("exposes bounded multi-season Series pack reconstruction with explicit candidate review", () => {
    expect(source).toContain('"/recovery/video/reconstruct-series-pack/preview"');
    expect(source).toContain('"/recovery/video/reconstruct-series-pack/apply"');
    expect(source).toContain("Reconstruct Series pack");
    expect(source).toContain("Same-show candidates · select 2–20");
    expect(source).toContain("packCandidateIds.length < 2");
    expect(source).toContain("one Series identity and an exact season/episode set");
    expect(source).toContain("This UI grouping is convenience only");
    expect(source).toContain("Broader cross-domain/multi-file reconstruction");
  });

  it("selects a representation profile for the exact candidate domain", () => {
    expect(source).toContain("`/representation-profiles?domain=${reconstructionDomain}`");
    expect(source).toContain('selectedCandidate.domain === "series"');
    expect(source).toContain('t("Series") : t("Movie")');
  });

  it("keeps reconstruction apply disabled while Observe is active and labels the residual boundary", () => {
    expect(source).toMatch(/reconstructionApply\.isPending \|\|[\s\S]{0,120}planOnly/);
    expect(source).toContain("Restore/Rebuild remains bounded and is not generic reconstruction");
    expect(source).toContain("multi-season Series pack");
    expect(source).toContain("filename-inferred identity");
  });
});
