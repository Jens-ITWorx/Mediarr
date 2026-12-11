import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { HistoricalMigrationReportDetails } from "./MigrationPage.js";

const id = "c50e6a8c-2294-40ce-bc2d-37a631538d32";
function render(withEvidence: boolean) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["migration-report", id], {
    id, sourceApp: "prowlarr", mode: "indexers-preview", createdAt: "2026-12-03T22:00:00Z",
    plan: {
      counts: {
        prowlarr: 46, prowlarrEnabled: 42, prowlarrDisabledTemporarily: 0, mediarr: 44,
        matched: 44, withDifferences: 0, missingInMediarr: 2, extraInMediarr: 0,
      },
      matched: [
        { prowlarrId: 1, name: "Exact proxy feed", mediarrState: null, diffs: [],
          prowlarr: { enable: true, protocol: "torznab", privacy: null, status: null },
          ...(withEvidence ? { route: "proxy" } : {}) },
        { prowlarrId: 2, name: "Same-name feed", mediarrState: null, diffs: [],
          prowlarr: { enable: true, protocol: "torznab", privacy: null, status: null },
          ...(withEvidence ? { route: "unverified" } : {}) },
      ],
      missingInMediarr: [], extraInMediarr: [],
      ...(withEvidence ? { dependencies: { enabledProxy: 39, disabledProxy: 4, enabledOther: 1, enabledMissing: 2 } } : {}),
    }, result: null,
  });
  try {
    return renderToStaticMarkup(createElement(QueryClientProvider, { client },
      createElement(HistoricalMigrationReportDetails, { reportId: id })));
  } finally { client.clear(); }
}

describe("Prowlarr dependency evidence in a saved comparison", () => {
  it("reports all categories and labels a name match as unverified, including unchanged rows", () => {
    const html = render(true);
    expect(html).toMatch(/Enabled Mediarr feeds via Prowlarr<\/dt><dd[^>]*>39<\/dd>/);
    expect(html).toMatch(/Disabled Mediarr feeds via Prowlarr<\/dt><dd[^>]*>4<\/dd>/);
    expect(html).toMatch(/Enabled Mediarr feeds outside exact Prowlarr routes<\/dt><dd[^>]*>1<\/dd>/);
    expect(html).toMatch(/Enabled Prowlarr feeds without an enabled match using the same protocol in Mediarr<\/dt><dd[^>]*>2<\/dd>/);
    expect(html).toContain("Exact proxy feed");
    expect(html).toContain("Via Prowlarr");
    expect(html).toContain("Same-name feed");
    expect(html).toContain("Unverified route");
    expect(html).toContain("A name match or a different URL alone does not establish a working direct route.");
  });
  it("keeps historical comparisons usable without presenting absent dependency evidence as zero", () => {
    const html = render(false);
    expect(html).toContain("Saved report details");
    expect(html).toContain("Run a new comparison to check Prowlarr dependencies.");
    expect(html).not.toContain("Enabled Mediarr feeds via Prowlarr");
    expect(html).not.toContain("Via Prowlarr");
  });
});
