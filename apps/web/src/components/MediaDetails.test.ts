import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import { MediaFileDetails } from "./MediaFileDetails.js";
import { MediaSearchActions } from "./MediaSearchActions.js";

describe("Media file and search controls", () => {
  it("renders recorded technical evidence and preserves missing-file information", () => {
    const html = renderToStaticMarkup(
      createElement(MediaFileDetails, {
        files: [
          {
            path: "/films/movie.mkv",
            size_bytes: 4096,
            missing_since: "2026-09-01T10:00:00Z",
            media_info: JSON.stringify({
              container: "matroska",
              source: "donor:radarr",
              video: { codec: "hevc", width: 3840, height: 2160 },
              audio: [{ codec: "aac", channels: 6, language: "eng" }],
            }),
          },
        ],
      })
    );
    expect(html).toContain("Imported from Radarr");
    expect(html).toContain("hevc");
    expect(html).toContain("3840");
    expect(html).toContain("6 channels");
    expect(html).toContain("Missing since");
  });
  it("keeps unprobed and malformed legacy media information readable", () => {
    const html = renderToStaticMarkup(
      createElement(MediaFileDetails, {
        files: [{ path: "/films/movie.mkv", media_info: "broken" }],
      })
    );
    expect(html).toContain("not been recorded");
    expect(html).toContain("Not verified");
  });
  it.each([
    { role: "admin", observe: true },
    { role: "viewer", observe: false },
  ])("disables automatic acquisition for $role with Observe $observe", ({ role, observe }) => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(["session"], { user: { id: "u", username: "user", role } });
    client.setQueryData(["operations-observe"], { observe });
    const html = renderToStaticMarkup(
      createElement(
        QueryClientProvider,
        { client },
        createElement(MediaSearchActions, { resourceRef: "movie:fixture" })
      )
    );
    expect(html).toMatch(/<button[^>]*aria-label="Automatically search item"[^>]*disabled/);
    expect(html).toContain("Manual search");
    client.clear();
  });
});

describe("file bitrate provenance", () => {
  it.each([
    {
      info: { source: "donor:radarr", bitrate: 1024000 },
      expected: "Unavailable (legacy donor rate not verified)",
      numeric: false,
    },
    {
      info: { source: "donor:radarr", bitrate: 1024000, bitrateCompleteness: "incomplete" },
      expected: "Unavailable (incomplete donor rates)",
      numeric: false,
    },
    {
      info: { source: "donor:radarr", bitrate: 1024000, bitrateCompleteness: "complete" },
      // FS038: bitrates read in Mbps from 1 Mbps up
      expected: "1 Mbps (reported streams)",
      numeric: true,
    },
    {
      info: { analyzedAt: "2026-09-10T00:00:00Z", bitrate: 1024000 },
      expected: "1 Mbps",
      numeric: true,
    },
  ])("renders truthful bitrate evidence: $expected", ({ info, expected, numeric }) => {
    const html = renderToStaticMarkup(
      createElement(MediaFileDetails, {
        files: [{ path: "/films/movie.mkv", media_info: JSON.stringify(info) }],
      })
    );
    expect(html).toContain(expected);
    if (!numeric) expect(html).not.toContain("Mbps");
  });
});
