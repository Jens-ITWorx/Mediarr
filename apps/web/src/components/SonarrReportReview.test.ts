import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { HistoricalMigrationReportDetails } from "../pages/MigrationPage.js";

const id = "69763569-67ff-4b54-a75a-669690ac91a4";
const path = "/Series/Reviewable/Example.mkv";
const missingPath = "/Series/Unassigned/Unknown.mkv";
function render(allowReview: boolean, source = "http://sonarr.local:8989", indexed = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  client.setQueryData(["migration-report", id], {
    id, sourceApp: "sonarr", mode: "files-apply", createdAt: "2026-12-03T22:00:00Z",
    plan: {
      source: { app: "sonarr", location: source }, domain: "series", mode: "apply",
      counts: { donorFiles: 2, verified: 2 },
      changes: { linksCreated: 0 },
      unmountedRoots: [],
      sonarrIdentity: { version: 1, retained: 0, linked: 0, held: 2 },
      sonarrHeldReasons: { "sonarr-link-requires-review": 1, "donor-episode-unassigned": 1 },
      ...(indexed ? { sonarrHoldIndexVersion: 1 } : {}),
      findings: { unmatched: [], missingOnDisk: [], sizeMismatch: [], unverifiable: [], sonarrHeld: [] },
    },
    result: null,
  });
  client.setQueryData(["sonarr-report-holds", id, "", 0], {
    findings: [{ donorPath: path, reason: "sonarr-link-requires-review" },
      { donorPath: missingPath, reason: "donor-episode-unassigned" }],
    nextAfter: null,
  });
  try {
    return renderToStaticMarkup(createElement(QueryClientProvider, { client },
      createElement(HistoricalMigrationReportDetails, { reportId: id, allowReview })));
  } finally { client.clear(); }
}

describe("Sonarr review inside the saved report", () => {
  it("uses the stored donor URL and exposes only eligible paths without an active Apply", () => {
    const html = render(true);
    expect(html).toContain("Source from this report: http://sonarr.local:8989");
    expect(html).toContain('aria-label="Review action for ' + path + '"');
    // A file Sonarr assigns nowhere can only be settled as it is or taken off its episode.
    const unassigned = html.split('aria-label="Review action for ' + missingPath + '"')[1]!.split("</select>")[0]!;
    expect([...unassigned.matchAll(/<option value="([^"]*)"/g)].map((option) => option[1])).toEqual(["", "accept", "detach"]);
    expect(html).toMatch(/<button[^>]*disabled[^>]*>[^<]*Preview provider review/);
    expect(html).not.toContain('type="password" name="radarr-key"');
  });
  it("keeps viewer, incompatible source and legacy-sample reports read-only", () => {
    for (const html of [render(false), render(true, "http://key:secret@sonarr.local:8989"), render(true, undefined, false)]) {
      expect(html).not.toContain("Choose a review action");
      expect(html).not.toContain("key:secret");
      expect(html).not.toContain('name="sonarr-report-api-key"');
    }
  });
});
