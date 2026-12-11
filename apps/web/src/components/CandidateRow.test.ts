import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { CandidateRow, type Candidate } from "./CandidateRow.js";

const candidate: Candidate = {
  groupKey: "fixture",
  title: "Author Work AAC",
  indexers: ["Fixture"],
  sizeBytes: 1234,
  seeders: 20,
  protocol: "torrent",
  parsed: {
    quality: { source: "WEBDL", resolution: 1080 },
    videoCodec: null,
    audioCodecs: [],
    hdr: [],
    languages: [],
    releaseGroup: null,
    editions: [],
    proper: false,
    repack: false,
    real: false,
    version: null,
  },
  quality: "WEBDL-1080p",
  formatScore: 0,
  matchedFormats: [],
  rejections: [],
  pending: false,
  accepted: true,
  scoreTuple: [1, 0],
  provenance: [],
};
const render = (
  resourceRef: string,
  value = candidate,
  options: { audioReviewReady?: boolean; acquireDisabled?: boolean; acquiring?: boolean } = {}
) =>
  renderToStaticMarkup(
    createElement(CandidateRow, {
      candidate: value,
      resourceRef,
      expanded: false,
      onToggle() {},
      onCopy() {},
      onAcquire() {},
      acquiring: options.acquiring ?? false,
      acquireDisabled: options.acquireDisabled ?? false,
      audioReviewReady: options.audioReviewReady ?? false,
    })
  );
it("renders Audio evidence as codec claims instead of video quality or resolution", () => {
  const html = render("audiobook-edition:fixture", {
    ...candidate,
    evidence: {
      audioRendition: {
        stage: "claim",
        status: "matches",
        codecs: ["aac"],
        target: { version: 1, tier: "lossy", codec: "aac" },
      },
    },
  });
  expect(html).toContain("Audio claim");
  expect(html).toContain("AAC");
  expect(html).not.toContain("Quality ");
  expect(html).not.toContain("Res ");
  expect(html).not.toContain("WEBDL-1080p");
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Review only<\/button>/);
});
it("does not turn absent Audio evidence into a codec observation", () => {
  const html = render("audiobook-edition:fixture");
  expect(html).toContain("Audio claim");
  expect(html).toContain("Unknown");
  expect(html).not.toContain("WEBDL-1080p");
});

it("enables an accepted Audio candidate only with current review readiness", () => {
  const html = render("audiobook-edition:fixture", candidate, { audioReviewReady: true });
  expect(html).toMatch(/<button[^>]*>Acquire<\/button>/);
  expect(html).not.toMatch(/<button[^>]*disabled=""[^>]*>Acquire<\/button>/);
});

it.each([
  ["pending", { ...candidate, accepted: true, pending: true }],
  ["rejected", { ...candidate, accepted: false }],
])("keeps %s Audio candidates disabled even with review readiness", (_state, value) => {
  const html = render("audiobook-edition:fixture", value, { audioReviewReady: true });
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Acquire<\/button>/);
});

it.each([
  ["Observe", { acquireDisabled: true }],
  ["readonly", { acquireDisabled: true }],
  ["in-flight", { acquiring: true }],
])("keeps the %s gate disabled with a valid Audio receipt", (_gate, options) => {
  const html = render("audiobook-edition:fixture", candidate, {
    audioReviewReady: true,
    ...options,
  });
  expect(html).toMatch(/<button[^>]*disabled=""/);
});
it("preserves video quality and resolution for other resources", () => {
  const html = render("movie:fixture");
  expect(html).toContain("Quality ");
  expect(html).toContain("1080p");
  expect(html).not.toContain("Audio claim");
});

it.each([
  null,
  [],
  {
    stage: "observed",
    status: "matches",
    target: { version: 1, tier: "lossy", codec: "aac" },
    codecs: ["aac"],
  },
  {
    stage: "claim",
    status: "matches",
    target: { version: 1, tier: "lossy", codec: "aac" },
    codecs: ["unknown"],
  },
  {
    stage: "claim",
    status: { toString: null },
    target: { version: 1, tier: "lossy", codec: "aac" },
    codecs: ["aac"],
  },
])("keeps malformed or non-claim Audio evidence unknown %#", (audioRendition) => {
  const html = render("audiobook-edition:fixture", { ...candidate, evidence: { audioRendition } });
  expect(html).toContain("Unknown");
  expect(html).not.toContain("Matches target");
  expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Review only<\/button>/);
});

it("VI001: shows a video release as tokens with the raw name small underneath", () => {
  const html = render("movie:fixture", {
    ...candidate,
    title: "Film.2024.2160p.BluRay.x265-GRP",
    parsed: {
      ...candidate.parsed,
      quality: { source: "bluray", resolution: 2160 },
      videoCodec: "x265",
      releaseGroup: "GRP",
    },
  });
  expect(html).toContain('aria-label="Release details"');
  for (const token of [">2160p<", ">Blu-ray<", ">x265<", ">GRP<", ">CF +0<"])
    expect(html).toContain(token);
  expect(html).toMatch(/<h3 class="[^"]*select-all[^"]*text-meta[^"]*">Film\.2024\.2160p\.BluRay\.x265-GRP<\/h3>/);
});

it("labels book release language independently of video audio-language claims", () => {
  const html = render("book-work:fixture", {
    ...candidate,
    parsed: { ...candidate.parsed, languages: ["nl"] },
  });
  expect(html).toContain("Release language");
  expect(html).toContain('data-languages="NL"');
  expect(html).not.toContain("Audio languages");
});
