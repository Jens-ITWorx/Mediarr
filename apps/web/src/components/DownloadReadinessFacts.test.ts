import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { DownloadRow } from "@mediarr/contracts/list-responses";
import { expect, it } from "vitest";
import { DownloadReadinessFacts } from "./DownloadReadinessFacts.js";
it("shows planned-folder scope and cleared-category warning without implying import authority", () => {
  const row: Pick<DownloadRow, "status" | "plannedDestination" | "categoryDrift"> = { status: "downloading", plannedDestination: { state: "planned", scope: "title-folder", rootLabel: "Films", relativeFolder: "Dune (2021)", source: "current-canonical-policy", reason: null }, categoryDrift: { state: "changed", expected: "Films", reported: "", observedAt: new Date().toISOString(), reason: null } };
  const html = renderToStaticMarkup(createElement(DownloadReadinessFacts, { row }));
  expect(html).toContain("→ Films / Dune (2021)");
  expect(html).toContain("final import filenames are not yet proven");
  expect(html).toContain("Category changed: import may stop");
  expect(html).toContain("explicitly cleared");
  expect(html).not.toContain("<button");
  expect(html).not.toContain(".mkv");
  expect(renderToStaticMarkup(createElement(DownloadReadinessFacts, { row: { ...row, status: "imported" } }))).toBe("");
});
it("keeps unknown evidence explicit and renders nothing for older absent projections", () => {
  expect(renderToStaticMarkup(createElement(DownloadReadinessFacts, { row: { status: "downloading" } }))).toBe("");
  const html = renderToStaticMarkup(createElement(DownloadReadinessFacts, { row: { status: "sent", plannedDestination: { state: "unknown", scope: "title-folder", rootLabel: null, relativeFolder: null, source: null, reason: "multi-target" }, categoryDrift: { state: "unknown", expected: null, reported: null, observedAt: null, reason: "not-reported" } } }));
  expect(html).toContain("Planned title folder unknown");
  expect(html).toContain("labels are not category proof");
  expect(html).not.toContain("Category changed:");
});
