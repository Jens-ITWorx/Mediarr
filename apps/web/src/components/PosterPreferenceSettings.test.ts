import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { PosterPreferenceSettings } from "./PosterPreferenceSettings.js";
function render(failed = false, role = "admin") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(["session"], { user: { id: "actor", role }, features: { adult: false } }); qc.setQueryData(["operations-observe"], { observe: true });
  const key = ["poster-preference", "actor", false, "admin"];
  qc.setQueryData(key, { preferDutch: false, revision: "a".repeat(64), source: "global-poster-policy", language: "nl", fallback: "existing-artwork", manualSelectionFirst: true });
  if (failed) qc.getQueryCache().find({ queryKey: key })!.setState({ status: "error", error: new Error("refused") });
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(PosterPreferenceSettings))); } finally { qc.clear(); }
}
it("explains manual precedence and normal metadata fallback without issuing image URLs or enabling Observe writes", () => {
  const html = render(); expect(html).toContain("manual or locked poster always wins"); expect(html).toContain("Saving does not contact a provider"); expect(html).toContain("existing artwork selection (default)"); expect(html).toContain('<fieldset disabled=""'); expect(html).not.toContain("<img");
  expect(render(true)).not.toContain("existing artwork selection (default)"); expect(render(false, "user")).toBe("");
});
