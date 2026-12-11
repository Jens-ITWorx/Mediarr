import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DownloadAdoptionPanel } from "./DownloadAdoptionPanel.js";

describe("download adoption readiness", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("shows readiness blockers while preserving the explicit mapping workflow", () => {
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, retryOnMount: false } },
    });
    client.setQueryData(["download-adoption-readiness"], {
      assessedAt: "2026-09-20T10:00:00.000Z",
      clientLimit: 100,
      truncated: false,
      jobLimit: 100,
      jobsTruncated: false,
      jobs: [
        {
          observationId: "ready-job",
          clientId: "client",
          readiness: "ready",
          observedAt: "2026-09-20T09:59:00.000Z",
          blockerCodes: [],
          refreshGuidance: "Open the explicit mapping workflow.",
        },
        {
          observationId: "blocked-job",
          clientId: "client",
          readiness: "blocked",
          observedAt: "2026-09-20T09:58:00.000Z",
          blockerCodes: ["missing-content-path"],
          refreshGuidance: "Refresh the download client observations.",
        },
      ],
      totals: {
        clients: 1,
        observedJobs: 2,
        mediarrOwnedJobs: 1,
        readyForMappingJobs: 0,
        blockedJobs: 1,
        blockedClients: 1,
      },
      clients: [
        {
          clientId: "client",
          kind: "qbittorrent",
          enabled: true,
          healthState: "healthy",
          observedJobs: 2,
          mediarrOwnedJobs: 1,
          readyForMappingJobs: 0,
          blockedJobs: 1,
          blockers: [
            {
              code: "missing-content-path",
              count: 1,
              message: "The download client did not report a content path",
            },
          ],
        },
      ],
      notice: "Read-only readiness evidence.",
    });
    client.setQueryData(["download-adoption-choices", "", ""], {
      observations: [],
      targets: [],
      limitPerDomain: 100,
      notice: "Choose the exact movie or single episode.",
    });

    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, { client }, createElement(DownloadAdoptionPanel))
    );
    expect(html).toContain("Download adoption readiness");
    expect(html).toContain("The download client did not report a content path");
    expect(html).toContain("Adopt an existing download");
    expect(html).toContain("Find choices");
    expect(html).toContain("Open mapping workflow");
    expect(html.match(/Open mapping workflow/g)).toHaveLength(1);
  });

  it("hydrates a direct handoff before selecting the choices query", () => {
    const handoffKey = "a".repeat(64);
    vi.stubGlobal("window", {
      location: {
        search: `?adoptionObservation=${handoffKey}`,
        href: `http://mediarr.test/migration?adoptionObservation=${handoffKey}`,
      },
      history: { replaceState: vi.fn() },
    });
    const client = new QueryClient({
      defaultOptions: { queries: { retry: false, retryOnMount: false } },
    });
    const choices = (title: string) => ({
      observations: [
        {
          observationId: title,
          clientId: "client",
          externalId: title,
          title,
          clientName: "fixture",
          state: "downloading",
          ownership: "donor",
          contentPath: "/downloads/example",
          observedAt: "2026-09-20T09:59:00.000Z",
        },
      ],
      targets: [],
      limitPerDomain: 100,
      notice: "Choose the exact movie or single episode.",
    });
    client.setQueryData(["download-adoption-choices", "", ""], choices("broad-result"));
    client.setQueryData(
      ["download-adoption-choices", "", handoffKey],
      choices("exact-handoff-result")
    );

    const html = renderToStaticMarkup(
      createElement(QueryClientProvider, { client }, createElement(DownloadAdoptionPanel))
    );
    expect(html).toContain("exact-handoff-result");
    expect(html).not.toContain("broad-result");
  });
});
