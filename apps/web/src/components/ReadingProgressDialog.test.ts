import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";
import { ReadingProgressFacts } from "./ReadingProgressDialog.js";
import { readReadingProgress } from "../lib/reading-progress.js";
const id = "11111111-2222-4333-8444-555555555555";
function value(state: "unknown" | "read") {
  return readReadingProgress(
    {
      integrationId: id,
      fileAssetId: id,
      source: state === "unknown" ? null : { domain: "book", identityId: id, parentId: id },
      connection: { kind: "komga", name: "Household" },
      reasonCode: state === "unknown" ? "binding-required" : null,
      progress: {
        state,
        pagesRead: null,
        pagesTotal: null,
        observedAt: "2026-11-16T10:00:00.000Z",
        providerUpdatedAt: null,
      },
    },
    { id, kind: "komga", name: "Household" },
    { domain: "book", identityId: id, parentId: id, fileAssetId: id, title: "Book" }
  )!;
}
it("renders unknown separately from unread and never invents a zero page count", () => {
  const html = renderToStaticMarkup(
    createElement(ReadingProgressFacts, { value: value("unknown") })
  );
  expect(html).toContain("Progress unknown");
  expect(html).toContain("no reviewed reading-server binding");
  expect(html).not.toContain("Progress: 0");
  expect(html).not.toContain(">Unread<");
});
it("describes the household/provider scope without document-page or retention authority", () => {
  const html = renderToStaticMarkup(createElement(ReadingProgressFacts, { value: value("read") }));
  expect(html).toContain("Shared configured household account");
  expect(html).toContain("not inspected document pages");
  expect(html).toContain("never authorizes retention or deletion");
  expect(html).toContain("did not report a complete position count");
});
