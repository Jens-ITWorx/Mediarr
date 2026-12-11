import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MusicPlaylistReview } from "./MusicPlaylists.js";
import type { MusicPlaylistPreview } from "../lib/music-playlists.js";
const id = "11111111-1111-4111-8111-111111111111";
const value: Omit<MusicPlaylistPreview, "previewToken"> = {
  status: "held",
  expiresAt: null,
  playlistId: id,
  title: "A <playlist>",
  rule: { template: "never-played", scope: { kind: "library" }, limit: 100, days: 30 },
  autoEnabled: false,
  action: "create",
  reasonCodes: ["play-count-coverage-incomplete"],
  selection: {
    trackCount: 1,
    matchedTracks: 1,
    unknownTracks: 2,
    capped: false,
    complete: false,
    totalSizeBytes: null,
    observedAtRange: { oldest: null, newest: null },
  },
  tracks: [{ trackId: id, albumId: id, editionId: id, title: "Track <1>" }],
  currentTrackCount: 0,
};
it("shows an unknown selection as held and escapes titles without paths, tokens or publication controls", () => {
  const html = renderToStaticMarkup(createElement(MusicPlaylistReview, { value }));
  expect(html).toContain("A &lt;playlist&gt;");
  expect(html).toContain("Track &lt;1&gt;");
  expect(html).toContain("nothing is published");
  expect(html).toContain("2 unknown");
  expect(html).not.toContain(id);
  expect(html).not.toContain("previewToken");
  expect(html).not.toContain("<button");
});
it("distinguishes replacement count and capped selection without promising storage savings", () => {
  const html = renderToStaticMarkup(
    createElement(MusicPlaylistReview, {
      value: {
        ...value,
        status: "ready",
        expiresAt: "2026-11-16T13:00:00Z",
        action: "replace",
        reasonCodes: [],
        currentTrackCount: 20,
        selection: {
          ...value.selection,
          unknownTracks: 0,
          complete: true,
          capped: true,
          matchedTracks: 200,
          totalSizeBytes: 1000,
        },
      },
    })
  );
  expect(html).toContain("20 tracks");
  expect(html).toContain("More matches exist");
  expect(html).toContain("frees no storage");
});
