import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import type { VideoReplacementBinding } from "@mediarr/contracts";
import { ActivityReplacementFacts, RecordedReplacementFacts } from "./RecordedReplacementFacts.js";
const oldId = "11111111-1111-4111-8111-111111111111", newId = "22222222-2222-4222-8222-222222222222";
const binding: VideoReplacementBinding = { status: "recorded", oldFiles: [{ assetId: oldId, fileName: "Original.720p.mkv", quality: "WEBDL-720p", disposition: "recycled" }],
  newFile: { assetId: newId, fileName: "Imported.1080p.mkv", quality: "Bluray-1080p" } };
it("renders captured names and recycle disposition as text without an asset link or current-file claim", () => {
  const html = renderToStaticMarkup(createElement(RecordedReplacementFacts, { binding }));
  expect(html).toContain("Original.720p.mkv"); expect(html).toContain("Imported.1080p.mkv");
  expect(html).toContain("Moved to recycle bin"); expect(html).toContain("recorded at import");
  expect(html).not.toContain("href="); expect(html).not.toContain(oldId); expect(html).not.toContain(newId);
});
it("does not turn missing or malformed path evidence into a replacement or a fabricated recycle outcome", () => {
  const unknown = renderToStaticMarkup(createElement(RecordedReplacementFacts));
  expect(unknown).toContain("Replacement details are unknown"); expect(unknown).not.toContain("Moved to recycle bin");
  const invalid = { ...binding, newFile: { assetId: newId, fileName: "/private/current-file.mkv", quality: null } } as VideoReplacementBinding;
  const html = renderToStaticMarkup(createElement(RecordedReplacementFacts, { binding: invalid }));
  expect(html).toContain("Replacement details are unknown"); expect(html).not.toContain("private/current-file");
});
it("keeps retained and unknown dispositions distinct and escapes literal filename markup", () => {
  const retained = { ...binding, oldFiles: [{ assetId: oldId, fileName: "<script>.mkv", quality: null, disposition: "retained" as const }] } as VideoReplacementBinding;
  const html = renderToStaticMarkup(createElement(RecordedReplacementFacts, { binding: retained }));
  expect(html).toContain("&lt;script&gt;.mkv"); expect(html).not.toContain("<script>");
  expect(html).toContain("Previous file retained"); expect(html).toContain("Quality not recorded"); expect(html).not.toContain("Moved to recycle bin");
});
it("shows recorded manual replacements and upgrade unknowns while leaving first imports alone", () => {
  expect(renderToStaticMarkup(createElement(ActivityReplacementFacts, { item: { phase: "COMPLETED", origin: "manual", replacementHistory: { status: "unknown" } } }))).toBe("");
  expect(renderToStaticMarkup(createElement(ActivityReplacementFacts, { item: { phase: "COMPLETED", origin: "upgrade" } }))).toContain("Replacement details are unknown");
  expect(renderToStaticMarkup(createElement(ActivityReplacementFacts, { item: { phase: "COMPLETED", origin: "manual", replacementHistory: { status: "recorded", entries: [{ historyId: oldId, binding }] } } }))).toContain("Original.720p.mkv");
});
