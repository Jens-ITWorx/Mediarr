import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { HistoricalMigrationReportDetails, MigrationReportsSection } from "./MigrationPage.js";

const report = {
  id: "files-sonarr-1",
  sourceApp: "sonarr",
  sourceVersion: "4.0.19",
  mode: "files-preview",
  createdAt: "2026-09-14T00:00:00.000Z",
  result: null,
};

function client() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, retryOnMount: false } } });
}

function render(node: ReturnType<typeof createElement>, queryClient = client()) {
  return renderToStaticMarkup(createElement(QueryClientProvider, { client: queryClient }, node));
}

describe("migration report history", () => {
  it("does not present an unknown report list as empty", () => {
    const html = render(createElement(MigrationReportsSection));
    expect(html).toContain("Loading migration reports");
    expect(html).toContain('role="status"');
    expect(html).not.toContain("No migrations yet.");
  });

  it("makes every saved report discoverable with an accessible inspector control", () => {
    const queryClient = client();
    queryClient.setQueryData(["migration-reports"], { reports: [report] });

    const html = render(createElement(MigrationReportsSection), queryClient);
    expect(html).toContain("sonarr");
    expect(html).toContain("Inspect report");
    expect(html).toContain('aria-expanded="false"');
    expect(html).toContain('aria-controls="migration-report-files-sonarr-1"');
  });

  it("renders a historical file-reconcile finding instead of hiding it behind a prior session", () => {
    const queryClient = client();
    queryClient.setQueryData(["migration-report", report.id], {
      ...report,
      plan: {
        mode: "preview",
        domain: "series",
        counts: {
          donorItems: 438,
          donorItemsWithFiles: 434,
          donorFiles: 7_452,
          matchedIdentity: 434,
          verified: 7_448,
          sizeMismatch: 0,
          unverifiable: 0,
          missingOnDisk: 0,
          unmatchedItem: 4,
          unmatchedEpisode: 0,
          unmatchedTrack: 0,
          mediarrOnlyFiles: 0,
          markedMissing: 0,
        },
        changes: {
          assetsCreated: 0,
          assetsUpdated: 0,
          linksCreated: 0,
          representationsFilled: 0,
          markedMissing: 0,
        },
        unmountedRoots: [],
        findings: {
          unmatched: [
            {
              title: "Unmatched series",
              externalId: "tvdb:123",
              donorPath: "/Series/Unmatched series/file.mkv",
              reason: "Mediarr has no matching TVDB identity",
            },
          ],
          missingOnDisk: [],
          sizeMismatch: [],
          unverifiable: [],
        },
      },
      result: null,
    });

    const html = render(createElement(HistoricalMigrationReportDetails, { reportId: report.id }), queryClient);
    expect(html).toContain("Saved report details");
    expect(html).toContain("no Mediarr identity");
    expect(html).toContain("Unmatched series");
    expect(html).toContain("Mediarr has no matching TVDB identity");
    expect(html).not.toContain("Sonarr episode identity");
  });

  it("renders an earlier configuration plan through the same inspector", () => {
    const queryClient = client();
    queryClient.setQueryData(["migration-report", "config-radarr-1"], {
      id: "config-radarr-1",
      sourceApp: "radarr",
      mode: "preview",
      createdAt: "2026-09-14T00:00:00.000Z",
      plan: {
        source: { app: "radarr", version: "6.3", location: "http://radarr.example" },
        items: [{ kind: "movie", name: "Example", action: "create", provenance: "radarr" }],
        unsupported: [],
        conflicts: [],
      },
      result: null,
    });

    const html = render(
      createElement(HistoricalMigrationReportDetails, { reportId: "config-radarr-1" }),
      queryClient
    );
    expect(html).toContain("Plan");
    expect(html).toContain("Will import");
    expect(html).toContain("movie");
  });

  it.each([
    ["preview", 153],
    ["apply", 153],
    ["apply", 0],
  ] as const)("renders the Sonarr identity summary in a %s report with %d held", (mode, held) => {
    const queryClient = client();
    queryClient.setQueryData(["migration-report", report.id], {
      ...report,
      mode: `files-${mode}`,
      plan: {
        mode,
        domain: "series",
        counts: {
          donorItems: 1,
          donorFiles: 200,
          verified: 200,
          sizeMismatch: 0,
          missingOnDisk: 0,
          unverifiable: 0,
          unmatchedItem: 0,
          unmatchedEpisode: 0,
          unmatchedTrack: 0,
        },
        changes: {
          assetsCreated: 0,
          assetsUpdated: 0,
          linksCreated: 0,
          representationsFilled: 0,
          markedMissing: 0,
        },
        unmountedRoots: [],
        sonarrIdentity: { version: 1, retained: 200 - held, linked: 0, held },
        sonarrHeldReasons: held > 0 ? {
          "episode-identity-unverified": 26,
          "sonarr-retained-file-evidence-changed": 125,
          "sonarr-link-requires-review": 1,
          "new-hold-code": 1,
        } : {},
        findings: {
          unmatched: [],
          missingOnDisk: [],
          sizeMismatch: [],
          unverifiable: [],
          sonarrHeld: held > 0 ? [
            ...Array.from({ length: 50 }, (_, index) => ({
              donorPath: `/Series/Changed/episode-${index}.mkv`,
              reason: "sonarr-retained-file-evidence-changed",
            })),
            { donorPath: "/Series/Example/episode.mkv", reason: "episode-identity-unverified" },
          ] : [],
        },
      },
    });

    const html = render(createElement(HistoricalMigrationReportDetails, { reportId: report.id }), queryClient);
    expect(html).toContain(`${200 - held} retained`);
    expect(html).toContain("0 linked");
    expect(html).toContain(`${held} held`);
    if (held > 0) {
      expect(html).toContain('role="alert"');
      expect(html).toContain("Full takeover is blocked");
      expect(html).toMatch(/Episode identity could not be verified<\/dt><dd[^>]*>26<\/dd>/);
      expect(html).toMatch(/File differs from its recorded evidence<\/dt><dd[^>]*>125<\/dd>/);
      expect(html).toMatch(/Episode link needs review<\/dt><dd[^>]*>1<\/dd>/);
      expect(html).toMatch(/Other hold reason \(new-hold-code\)<\/dt><dd[^>]*>1<\/dd>/);
      expect(html).toContain("/Series/Example/episode.mkv");
      expect(html).not.toContain("/Series/Changed/episode-49.mkv");
    } else {
      expect(html).not.toContain("Full takeover is blocked");
      expect(html).not.toContain("Sample of held Sonarr files");
      expect(html).not.toContain("Held files by reason");
    }
  });

  it("explains a failed report query and exposes a retry action", async () => {
    const queryClient = client();
    await expect(
      queryClient.fetchQuery({
        queryKey: ["migration-report", "unavailable"],
        queryFn: async () => {
          throw new Error("history unavailable");
        },
      })
    ).rejects.toThrow("history unavailable");

    const html = render(
      createElement(HistoricalMigrationReportDetails, { reportId: "unavailable" }),
      queryClient
    );
    expect(html).toContain("Could not load this saved report.");
    expect(html).toContain("Retry report");
    expect(html).toContain('role="alert"');
  });
});
