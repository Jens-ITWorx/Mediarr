import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { CompletionMonitorSettings } from "./CompletionMonitorSettings.js";
function render(error = false, role = "admin") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(["session"], { user: { id: "actor", role }, features: { adult: false } });
  qc.setQueryData(["operations-observe"], { observe: true });
  const key = ["completion-monitor", "actor", false, "admin"];
  qc.setQueryData(key, { revision: null, enabled: false, targets: [{ id: "11111111-2222-4333-8444-555555555555", scheduleName: "nightly", endpointPresent: true }], schedules: [{ name: "nightly", jobType: "library.integrity", enabled: true, everyMs: 86400000 }, { name: "frequent", jobType: "rss.sync", enabled: true, everyMs: 900000 }], schedulesIncomplete: false });
  if (error) qc.getQueryCache().find({ queryKey: key })!.setState({ status: "error", error: new Error("refused") });
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(CompletionMonitorSettings))); } finally { qc.clear(); }
}
it("shows saved-disabled state and explicit owner setup without exposing URLs or short schedules", () => {
  const html = render();
  expect(html).toContain("completion monitoring disabled");
  expect(html).toContain("Configure and arm the external monitor yourself");
  expect(html).toContain("Failed tasks, manual runs and historical completions do not send recovery pings");
  expect(html).toContain('type="password"');
  expect(html).toContain('<fieldset disabled=""');
  expect(html).not.toContain('value="frequent"');
  expect(html).not.toContain("https://");
});
it("hides refused cached configuration and does not render for ordinary users", () => {
  expect(render(true)).not.toContain("completion monitoring disabled");
  expect(render(true)).not.toContain('value="nightly"');
  expect(render(false, "user")).toBe("");
});
