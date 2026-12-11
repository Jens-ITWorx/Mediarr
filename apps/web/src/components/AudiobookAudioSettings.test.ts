import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { AudiobookAudioSettings } from "./AudiobookAudioSettings.js";
function render(failed = false, role = "admin") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(["session"], { user: { id: "actor", role }, features: { adult: false } }); qc.setQueryData(["operations-observe"], { observe: true });
  const key = ["audiobook-audio-policy", "actor", false, "admin"]; qc.setQueryData(key, { minimumBitrateKbps: 64, revision: "a".repeat(64) });
  if (failed) qc.getQueryCache().find({ queryKey: key })!.setState({ status: "error", error: new Error("refused") });
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(AudiobookAudioSettings, { editionId: "11111111-2222-4333-8444-555555555555", detailReady: true }))); } finally { qc.clear(); }
}
it("offers an explicit governed reanalysis and global floor, both fail-closed under Observe", () => {
  const html = render(); expect(html).toContain("at most 100 current eligible parts"); expect(html).toContain('value="64"'); expect(html).toContain('<fieldset disabled=""'); expect(html).toMatch(/<button[^>]*disabled[^>]*>Reanalyze audio/);
  expect(render(true)).not.toContain('value="64"'); expect(render(false, "user")).toBe("");
});
