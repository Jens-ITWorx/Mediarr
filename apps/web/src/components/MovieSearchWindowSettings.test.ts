import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { MovieSearchWindowSettings } from "./MovieSearchWindowSettings.js";
function render(error = false, role = "admin") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(["session"], { user: { id: "actor", role }, features: { adult: false } }); qc.setQueryData(["operations-observe"], { observe: true });
  const key = ["movie-search-window", "actor", false, "admin"];
  qc.setQueryData(key, { daysBeforeDigitalRelease: 0, region: "BE", revision: "a".repeat(64), source: "global-movie-policy", scope: "additional-regional-digital-window" });
  if (error) qc.getQueryCache().find({ queryKey: key })!.setState({ status: "error", error: new Error("refused") });
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(MovieSearchWindowSettings))); } finally { qc.clear(); }
}
it("shows an explicit global disabled policy and never enables stale or non-admin configuration writes", () => {
  const html = render(); expect(html).toContain("all movies"); expect(html).toContain("disabled (0 days)"); expect(html).toContain('<fieldset disabled=""');
  expect(render(true)).not.toContain('value="BE"'); expect(render(false, "user")).toBe("");
});
