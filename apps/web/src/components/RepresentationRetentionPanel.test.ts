import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { RepresentationRetentionPanel } from "./RepresentationRetentionPanel.js";

function render(client: QueryClient): string {
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(RepresentationRetentionPanel))
  );
}

function profile() {
  return {
    id: "profile-managed",
    name: "UHD lifecycle",
    domain: "movie",
    slots: [
      {
        lifecycle: {
          retention: { mode: "managed", minimumAgeDays: 30, gracePeriodDays: 7 },
        },
      },
    ],
  };
}

function forecast() {
  return {
    profileId: "profile-managed",
    profileName: "UHD lifecycle",
    domain: "movie",
    generatedAt: "2026-09-14T00:00:00.000Z",
    slots: [
      {
        slot: "2160p",
        label: "UHD",
        lifecycle: {
          retention: { mode: "managed", minimumAgeDays: 30, gracePeriodDays: 7 },
        },
        retentionCandidates: [
          {
            fileAssetId: "asset-1",
            path: "/library/movies/Example.2160p.mkv",
            sizeBytes: 10_000,
            eligibleSince: "2026-09-01T00:00:00.000Z",
            itemLabel: "Example film (2025)",
            resourceRef: "movie:example",
            actionable: true,
            hold: null,
            graceUntil: "2026-09-08T00:00:00.000Z",
            reason: null,
          },
          {
            fileAssetId: "asset-2",
            path: "/library/movies/Protected.2160p.mkv",
            sizeBytes: 12_000,
            eligibleSince: "2026-09-01T00:00:00.000Z",
            itemLabel: "Protected film (2024)",
            resourceRef: "movie:protected",
            actionable: false,
            hold: {
              mode: "protect",
              until: null,
              reason: "Keep this cut",
              createdBy: "admin",
              updatedAt: "2026-09-14T00:00:00.000Z",
            },
            graceUntil: "2026-09-08T00:00:00.000Z",
            reason: "Keep this cut",
          },
        ],
      },
    ],
  };
}

function adminClient(): QueryClient {
  const client = new QueryClient();
  client.setQueryData(["session"], {
    user: { id: "admin", username: "administrator", role: "admin" },
  });
  client.setQueryData(["representation-retention-profiles"], { profiles: [profile()] });
  client.setQueryData(["representation-retention-forecast", "profile-managed"], forecast());
  return client;
}

describe("RepresentationRetentionPanel", () => {
  it("does not reveal cached review evidence to a non-administrator", () => {
    const client = adminClient();
    client.setQueryData(["session"], { user: { id: "viewer", username: "viewer", role: "user" } });

    const html = render(client);

    expect(html).toContain("Administrator access is required");
    expect(html).not.toContain("Example film");
    expect(html).not.toContain("Example.2160p.mkv");
  });

  it("renders actionable, protected and bounded-bulk controls with safety wording", () => {
    const html = render(adminClient());

    expect(html).toContain("UHD lifecycle");
    expect(html).toContain("Example film (2025)");
    expect(html).toContain("Protected film (2024)");
    expect(html).toContain("Review retirement");
    expect(html).toContain("Protect");
    expect(html).toContain("Clear hold");
    expect(html).toContain("Select actionable");
    expect(html).toContain("Prepare selected retirements");
    expect(html).toContain("Bulk is capped at 25");
    expect(html).toContain("checked again by the worker immediately before recycle");
    expect(html).not.toContain("Retire all");
  });
});
