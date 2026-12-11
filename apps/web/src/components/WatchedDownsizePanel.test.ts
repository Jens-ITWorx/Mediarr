import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { DownsizeFileReview, WatchedDownsizePanel } from "./WatchedDownsizePanel.js";
import type { DownsizePreview } from "../lib/watched-downsize.js";
const id = "11111111-2222-4333-8444-555555555555";
it("keeps proposal configuration admin-only and requires an explicit profile before any file or retirement action", () => {
  function render(role: string) { const qc = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } }); qc.setQueryData(["session"], { user: { id: "actor", role }, features: { adult: false } }); try { return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(WatchedDownsizePanel))); } finally { qc.clear(); } }
  expect(render("user")).toBe(""); const html = render("admin"); expect(html).toContain("never transcodes"); expect(html).not.toContain(">Request reviewed original recycling</button>");
});
it("separates both measured files from immediate disk yield and household watch presentation", () => {
  const sourceFile = { fileAssetId: id, fileName: "<Original>.mkv", bytes: 1000, width: 3840, height: 2160, analyzedAt: "2026-11-16T12:00:00Z", importQualityClaim: "Remux-2160p" };
  const view: DownsizePreview = { profileId: id, sourceRepresentationId: id, sourceFileAssetId: id, resourceRef: `movie:${id}`, title: "Movie", targetSlotKey: "hd", watchScope: "current-recorded-media-server-file", immediateFreedBytes: 0, purgeYieldBytes: null, requiresConfirmation: true, sourceBytes: 1000, sourceFile, revision: "a".repeat(64), state: "ready-to-review-retirement", targetFile: { ...sourceFile, fileAssetId: "22222222-2222-4333-8444-555555555555", fileName: "Replacement.mkv", bytes: 400, width: 1920, height: 1080, importQualityClaim: "WEBDL-1080p" }, targetBytes: 400, copySizeReductionBytes: 600, search: null };
  const html = renderToStaticMarkup(createElement(DownsizeFileReview, { view })); expect(html).toContain("&lt;Original&gt;.mkv"); expect(html).toContain("Replacement.mkv"); expect(html).toContain("Recycling frees 0 bytes immediately"); expect(html).toContain("not currently freed disk space"); expect(html).toContain("Imported household history is not sufficient");
  const missing: DownsizePreview = { ...view, state: "needs-target", targetFile: null, targetBytes: null, copySizeReductionBytes: null, search: { resourceRef: view.resourceRef, representationSlotKey: "hd", representationTag: "hd" } };
  expect(renderToStaticMarkup(createElement(DownsizeFileReview, { view: missing }))).toContain("Keep the original");
});
