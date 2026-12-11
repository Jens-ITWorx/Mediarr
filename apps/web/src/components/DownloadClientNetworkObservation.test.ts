import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { DownloadClientNetworkObservation } from "./DownloadClientNetworkObservation.js";
function render(error = false, role = "admin", observe = false) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(["session"], { user: { id: "actor", role }, features: { adult: false } });
  qc.setQueryData(["operations-observe"], { observe });
  const key = ["client-network-observation", "actor", false, "admin", "client"];
  qc.setQueryData(key, { config: { enabled: false, endpoint: "https://probe.example", expectedProcessName: "client", expectedCidrs: ["8.8.8.0/24"], allowHttp: false }, clientBinding: "a".repeat(64), tokenPresent: true, observation: { checkedAt: new Date().toISOString(), status: "disabled", reason: "disabled", scope: "client-network-namespace", ipv4: null, ipv6: null, ipv6Disabled: false } });
  if (error) qc.getQueryCache().find({ queryKey: key })!.setState({ status: "error", error: new Error("refused") });
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(DownloadClientNetworkObservation, { clientId: "client" }))); } finally { qc.clear(); }
}
it("starts disabled, explains namespace ownership and retains credentials without rendering them", () => {
  const html = render();
  expect(html).toContain("Observation disabled");
  expect(html).toContain("does not prove VPN safety");
  expect(html).toContain("scripts/client-network-probe.mjs");
  expect(html).toContain('type="password"');
  expect(html).toContain('value="https://probe.example"');
  expect(html).toMatch(/<button[^>]*disabled[^>]*>Observe saved configuration now/);
  expect(render(false, "admin", true)).toContain('<fieldset disabled=""');
});
it("hides cached configuration after read failure and has no ordinary-user surface", () => {
  expect(render(true)).not.toContain("https://probe.example");
  expect(render(true)).not.toContain("Observation disabled");
  expect(render(false, "user")).toBe("");
});
