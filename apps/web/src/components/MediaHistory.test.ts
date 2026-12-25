import { ApiRequestError } from "../lib/api.js";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { ActivityItem, ActivityListResponse } from "@mediarr/contracts";
import { MediaHistory, mediaHistoryHref, mediaHistoryQueryPath } from "./MediaHistory.js";

function item(overrides: Partial<ActivityItem> = {}): ActivityItem {
  return {
    id: "grab:1",
    type: "download",
    bucket: "HISTORY",
    domain: "movie",
    entityRef: "movie:abc",
    entityTitle: "Example Movie",
    canonicalIdentity: "abc",
    representation: null,
    phase: "COMPLETED",
    state: "imported",
    progress: {
      percent: 100,
      downloadedBytes: null,
      totalBytes: null,
      speedBytesPerSecond: null,
      uploadSpeedBytesPerSecond: null,
      etaSeconds: null,
      ratio: null,
      seeding: null,
      trackerState: null,
      labels: [],
      downloadPath: null,
      infoHash: null,
    },
    source: "Indexer",
    client: { id: "client-1", name: "Deluge", kind: "deluge" },
    jobRef: null,
    grabRef: "1",
    importRef: null,
    decisionRef: null,
    attentionRef: null,
    startedAt: "2026-10-05T07:00:00.000Z",
    updatedAt: "2026-10-05T07:05:00.000Z",
    completedAt: "2026-10-05T07:05:00.000Z",
    error: null,
    attention: false,
    provenance: ["grab"],
    lastEvent: null,
    cancellation: "ALREADY_TERMINAL",
    actions: [],
    ...overrides,
  };
}

function render(resourceRef: string, response?: ActivityListResponse, error?: Error, sentences = false, currentActor = "fixture-user"): string {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, retryOnMount: false } },
  });
  client.setQueryData(["session"], { user: { id: currentActor, role: "user" } });
  const key = ["media-history", resourceRef, "fixture-user", false, "user"];
  if (response) client.setQueryData(key, response);
  if (error) {
    client
      .getQueryCache()
      .build(client, { queryKey: key })
      .setState({ status: "error", error, fetchStatus: "idle" });
  }
  return renderToStaticMarkup(
    createElement(QueryClientProvider, { client }, createElement(MediaHistory, { resourceRef, sentences }))
  );
}

describe("MediaHistory", () => {
  it.each([
    new ApiRequestError({ code: "INTERNAL", message: "Unavailable", correlationId: "test" }, 503),
    new TypeError("Network unavailable"),
  ])("preserves previously loaded history when a background refresh fails (%s)", (error) => {
    const html = render("movie:abc", {
      items: [item({ source: "Known history fixture" })],
      page: { cursor: null, hasMore: false, limit: 8 },
    }, error);
    expect(html).toContain("Known history fixture");
    expect(html).toContain("Showing previously loaded history. It may be out of date.");
    expect(html).toContain('role="alert"');
    expect(html).toContain(">Retry</button>");
  });

  it("shows a first-load failure without implying that history is empty or cached", () => {
    const html = render("movie:abc", undefined, new TypeError("Network unavailable"));
    expect(html).toContain('role="alert"');
    expect(html).not.toContain("No completed or failed activity");
    expect(html).not.toContain("Showing previously loaded history");
  });

  it.each([401, 403, 404])("does not display cached rows after HTTP %i", (status) => {
    const html = render("movie:abc", {
      items: [item({ source: "Known history fixture" })],
      page: { cursor: null, hasMore: false, limit: 8 },
    }, new ApiRequestError({ code: "INTERNAL", message: "Refused", correlationId: "test" }, status));
    expect(html).not.toContain("Known history fixture");
    expect(html).not.toContain("Showing previously loaded history");
    expect(html).toContain('role="alert"');
  });

  it("does not reuse history cached by another account for the same resource", () => {
    const html = render("movie:abc", {
      items: [item({ source: "Known history fixture" })],
      page: { cursor: null, hasMore: false, limit: 8 },
    }, undefined, false, "other-account");
    expect(html).toContain("Loading recent history");
    expect(html).not.toContain("Known history fixture");
  });

  it("keeps the immutable replaced filename and its recorded outcome in both history presentations", () => {
    const response: ActivityListResponse = { page: { cursor: null, hasMore: false, limit: 8 }, items: [item({ origin: "upgrade",
      replacementHistory: { status: "recorded", entries: [{ historyId: "33333333-3333-4333-8333-333333333333", binding: {
        status: "recorded", oldFiles: [{ assetId: "11111111-1111-4111-8111-111111111111", fileName: "Previous.720p.mkv", quality: "WEBDL-720p", disposition: "recycled" }],
        newFile: { assetId: "22222222-2222-4222-8222-222222222222", fileName: "Imported.1080p.mkv", quality: "Bluray-1080p" },
      } }] } })] };
    for (const sentences of [false, true]) {
      const html = render("movie:abc", response, undefined, sentences);
      expect(html).toContain("Previous.720p.mkv"); expect(html).toContain("Imported.1080p.mkv");
      expect(html).toContain("Moved to recycle bin"); expect(html).not.toContain("Replacement details are unknown");
    }
  });
  it("builds an exact resource-filtered history query and global Activity handoff", () => {
    expect(mediaHistoryQueryPath("movie:abc")).toBe(
      "/activity/history?entity=movie%3Aabc&limit=8&order=desc"
    );
    expect(mediaHistoryHref("series:def")).toBe("/activity?tab=history&entity=series%3Adef");
  });

  it("shows a truthful empty state for a completed query", () => {
    const html = render("movie:abc", {
      items: [],
      page: { cursor: null, hasMore: false, limit: 8 },
    });
    expect(html).toContain("No completed or failed activity has been recorded");
    expect(html).toContain("View all history");
    expect(html).toMatch(/<h2[^>]*>History<\/h2>/);
  });

  it("keeps pending history distinct from a successful empty response", () => {
    const html = render("series:def");
    expect(html).toContain('role="status"');
    expect(html).toContain("Loading recent history");
    expect(html).not.toContain("No completed or failed activity has been recorded");
    expect(html).not.toContain("Retry");
  });

  it("offers retry for a failed read without reporting empty success", () => {
    const html = render("movie:abc", undefined, new Error("History unavailable"));
    expect(html).toContain("History unavailable");
    expect(html).toContain("Retry");
    expect(html).not.toContain("No completed or failed activity has been recorded");
    expect(html).not.toContain("Loading recent history");
  });

  it("renders bounded lifecycle evidence without raw JSON", () => {
    const html = render("movie:abc", {
      items: [item()],
      page: { cursor: null, hasMore: false, limit: 8 },
    });
    expect(html).toContain("Example Movie");
    expect(html).toContain("Completed");
    expect(html).toContain("Imported");
    expect(html).toContain("Indexer");
    expect(html).toContain("Deluge");
    expect(html).not.toContain('"entityRef"');
  });

  it("surfaces a projected failure explanation", () => {
    const html = render("movie:abc", {
      items: [
        item({
          phase: "FAILED",
          state: "failed",
          error: {
            code: "IMPORT_FAILED",
            whatHappened: "Import failed",
            why: "The target changed.",
            mediarrAction: "Stopped safely.",
            userActionRequired: true,
          },
        }),
      ],
      page: { cursor: null, hasMore: false, limit: 8 },
    });
    expect(html).toContain("Import failed");
    expect(html).toContain("The target changed.");
  });

  it("omits a null representation without guessing a slot or adding a placeholder", () => {
    const html = render("movie:abc", {
      items: [item({ representation: null })],
      page: { cursor: null, hasMore: false, limit: 8 },
    });
    expect(html).toContain("Imported \u00b7 Indexer \u00b7 Deluge</p>");
    expect(html).not.toContain(" \u00b7 null");
    expect(html).not.toContain(" \u00b7 default");
    expect(html).not.toContain(" \u00b7 HD");
    expect(html).not.toContain(" \u00b7 UHD");
  });

  it("renders the projected representation alongside source and client", () => {
    const html = render("movie:abc", {
      items: [item({ representation: "HD" })],
      page: { cursor: null, hasMore: false, limit: 8 },
    });
    expect(html).toContain("Imported \u00b7 HD \u00b7 Indexer \u00b7 Deluge</p>");
    expect(html).not.toContain('"representation"');
  });

  it("distinguishes mixed HD and UHD lifecycle rows for the same item", () => {
    const html = render("movie:abc", {
      items: [
        item({ id: "grab:hd", representation: "HD" }),
        item({ id: "grab:uhd", representation: "UHD", phase: "FAILED", state: "failed" }),
      ],
      page: { cursor: null, hasMore: false, limit: 8 },
    });
    expect(html.match(/<article\b/g)).toHaveLength(2);
    expect(html).toContain("Imported \u00b7 HD \u00b7 Indexer \u00b7 Deluge</p>");
    expect(html).toContain("Failed \u00b7 UHD \u00b7 Indexer \u00b7 Deluge</p>");
    expect(html).toContain("Completed");
    expect(html).toContain("Failed");
    expect(html).not.toContain('"entityRef"');
  });

  it("renders representation labels as escaped text rather than markup", () => {
    const representation = 'HD & UHD <script>alert("slot")</script>';
    const html = render("movie:abc", {
      items: [item({ representation })],
      page: { cursor: null, hasMore: false, limit: 8 },
    });
    expect(html).toContain("HD &amp; UHD &lt;script&gt;alert(&quot;slot&quot;)&lt;/script&gt;");
    expect(html).not.toContain(representation);
    expect(html).not.toContain("<script>");
    expect(html).not.toContain('"representation"');
  });
});
