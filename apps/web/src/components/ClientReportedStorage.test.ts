import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { expect, it } from "vitest";
import { ClientReportedStorage } from "./ClientReportedStorage.js";
function render(error = false, role = "admin") {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  qc.setQueryData(["session"], { user: { id: "actor", role }, features: { adult: false } });
  qc.setQueryData(["operations-observe"], { observe: true });
  const value = { source: "client-api", scope: "configured-default-folders", state: "reported", reason: null, observedAt: new Date().toISOString(), folders: [{ role: "default-save", freeBytes: 0, totalBytes: null, approximate: true, state: "low" }], warning: { minFreeBytes: 20 * 1024 ** 3, enabled: true, revision: "2026-11-16T00:00:00.000Z" } };
  const key = ["client-reported-storage", "actor", false, "admin", "client"];
  qc.setQueryData(key, value);
  if (error) qc.getQueryCache().find({ queryKey: key })!.setState({ status: "error", error: new Error("refused") });
  try { return renderToStaticMarkup(createElement(QueryClientProvider, { client: qc }, createElement(ClientReportedStorage, { clientId: "client", reportedStorage: value }))); } finally { qc.clear(); }
}
it("shows native free-only capacity without an invented total or remote path, and blocks Observe writes", () => {
  const html = render();
  expect(html).toContain("Default save folder"); expect(html).toContain("total capacity unknown");
  expect(html).toContain("Below configured warning threshold"); expect(html).toContain("approximate, rounded by the client");
  expect(html).toContain('value="20"'); expect(html).toContain('<fieldset disabled=""');
  expect(html).not.toContain("Current client-reported storage unknown"); expect(html).not.toContain("/downloads");
});
it("never retains positive native capacity or editable settings after a read failure or role refusal", () => {
  expect(render(true)).toContain("Current client-reported storage unknown"); expect(render(true)).not.toContain("Default save folder");
  expect(render(true)).not.toContain('value="20"'); expect(render(false, "user")).toBe("");
});
