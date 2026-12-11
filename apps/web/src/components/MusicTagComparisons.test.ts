import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { MusicBrainzTagFacts, MusicTagComparisonMarker } from "./MusicTagComparisons.js";
it("marks proven differences only and leaves unloaded or incomplete tracks unconfirmed", () => {
  expect(renderToStaticMarkup(createElement(MusicTagComparisonMarker, { value: undefined }))).toBe("");
  const unknown = renderToStaticMarkup(createElement(MusicTagComparisonMarker, { value: { trackId: "track", status: "unknown", differentFields: [], filesInspected: 1, filesTotal: 2, incomplete: true } }));
  expect(unknown).toContain("comparison unknown"); expect(unknown).not.toContain("tags match");
  expect(renderToStaticMarkup(createElement(MusicTagComparisonMarker, { value: { trackId: "track", status: "different", differentFields: ["title"], filesInspected: 1, filesTotal: 1, incomplete: false } }))).toContain("MusicBrainz tag differences");
});
it("shows per-file current/expected tags and explicit writer/profile limits, never an apply action", () => {
  const html = renderToStaticMarkup(createElement(MusicBrainzTagFacts, { value: {
    status: "recorded", reason: null, releaseMbid: "11111111-2222-4333-8444-555555555555", recordingMbid: "22222222-2222-4333-8444-555555555555",
    fields: [
      { field: "title", current: "<old>", expected: "Expected", status: "different", managed: true, writable: true },
      { field: "trackNumber", current: "1", expected: "1", status: "match", managed: true, writable: true },
      { field: "albumArtist", current: null, expected: "Various Artists", status: "different", managed: false, writable: false },
    ],
  } }));
  expect(html).toContain("&lt;old&gt;"); expect(html).toContain("Various Artists"); expect(html).toContain("Not supported by the pinned writer");
  expect(html).toContain("retains the original"); expect(html).not.toContain("<button");
  expect(renderToStaticMarkup(createElement(MusicBrainzTagFacts, { value: null }))).toContain("No tag match or rewrite eligibility can be confirmed");
});
